import { valueCodecSource } from "./ValueCodec.ts";

export const CAPTURE_MODULE = "oni:capture";
export const CAPTURE_BIND_GLOBAL = "__oniCaptureBind";
export const CAPTURE_WAS_GLOBAL = "__oniCaptureWas";

/**
 * The `oni:capture` module: it takes the host's two callbacks off `globalThis` when it evaluates,
 * so the script cannot reach them, and reads an overwritten value only when the read cannot throw
 * (a binding in its temporal dead zone is skipped).
 */
export const CAPTURE_MODULE_SOURCE = `const hostBind = globalThis.${CAPTURE_BIND_GLOBAL};
const hostWas = globalThis.${CAPTURE_WAS_GLOBAL};
delete globalThis.${CAPTURE_BIND_GLOBAL};
delete globalThis.${CAPTURE_WAS_GLOBAL};
export function bind(name, thunk) { hostBind(name, thunk); }
export function was(name, thunk, line, column) {
  let value;
  try { value = thunk(); } catch { return; }
  hostWas(name, value, line, column);
}
`;

/**
 * One exec's VM session as source text, run with `eval: true` so bundles, asar archives and single
 * executables need no module file. It may use only `(require, workerData, port, now)`, globals and
 * `quickjs-wasi` (by absolute path); the message shapes are `SessionMessage` and `HostMessage`.
 */
export const codeModeVmSessionSource = String.raw`
"use strict";
${valueCodecSource}
const { QuickJS, Intrinsics, EvalFlags } = require(workerData.quickjsEntry);
const state = workerData.state;
const CAPTURE_MODULE = ${JSON.stringify(CAPTURE_MODULE)};
const CAPTURE_MODULE_SOURCE = ${JSON.stringify(CAPTURE_MODULE_SOURCE)};
const CAPTURE_MS = 2000;
let codec;
const bound = new Map();
// Name → the first and the latest value an assignment replaced: a loop keeps two, not one per pass.
const history = new Map();
let historyBytes = 0;
let historyOrder = 0;
// Each kept value is a row and a blob file: it costs this much on top of its text.
const CAPTURE_ENTRY_BYTES = 4096;
let captureDeadline;
let captured = false;
const stopBits = new Int32Array(workerData.stop);
const limits = workerData.limits;
const SOURCE_CAP = 2 * 1024 * 1024;
const COMPILER_HEAP = 64 * 1024 * 1024;
const pending = new Set();
let vm;
let fns;
let sleepAt = null;
let mainSettled = false;
let done = false;
let cpuMs = 0;
let enteredAt = -1;
let ticks = 0;
let interruptReason;
let seq = 0;
const intlCache = new Map();

const isOom = (error) => /out of memory/i.test(String(error && error.message !== undefined ? error.message : error));

/** Encodes a value the script held; true when it was kept. */
const keepFinal = (values, notPersisted, name, handle, budget) => {
  const room = Math.min(state.capture.finalMaxBytes, budget.left - CAPTURE_ENTRY_BYTES);
  if (room <= 0) {
    notPersisted[name] = "too_large";
    return;
  }
  const out = codec.encode(handle, room, captureDeadline);
  if (!out.ok) {
    notPersisted[name] = out.reason;
    return;
  }
  budget.left -= out.text.length + CAPTURE_ENTRY_BYTES;
  values.push({ name, kind: "final", type: out.type, preview: out.preview, text: out.text });
};

/**
 * Spec §2.4 capture: each bound thunk (a dead-zone read throws and is skipped), then each hydrated
 * global the script did not shadow, read by descriptor so a getter never runs. Runs once, before
 * the outcome, with the interrupt handler on the capture deadline alone.
 */
const captureState = () => {
  if (state === undefined || captured || vm === undefined || codec === undefined) return;
  captured = true;
  captureDeadline = performance.now() + CAPTURE_MS;
  const values = [...history.values()]
    .flatMap((kept) => (kept.last === undefined ? [kept.first] : [kept.first, kept.last]))
    .sort((a, b) => a.order - b.order)
    .map(({ order, ...entry }) => entry);
  const notPersisted = {};
  const budget = { left: state.capture.totalMaxBytes };
  let stuck;
  for (const [name, thunk] of bound) {
    if (stuck !== undefined) {
      notPersisted[name] = stuck;
      continue;
    }
    let handle;
    try {
      handle = vm.callFunction(thunk, vm.undefined);
    } catch (error) {
      if (isOom(error)) stuck = notPersisted[name] = "oom";
      else if (performance.now() > captureDeadline) stuck = notPersisted[name] = "interrupted";
      continue;
    }
    try {
      keepFinal(values, notPersisted, name, handle, budget);
    } catch (error) {
      stuck = notPersisted[name] = isOom(error) ? "oom" : "interrupted";
    } finally {
      handle.dispose();
    }
  }
  for (const entry of state.hydrated) {
    const name = entry.name;
    if (bound.has(name)) continue;
    if (stuck !== undefined) {
      notPersisted[name] = stuck;
      continue;
    }
    let descriptor;
    try {
      descriptor = vm.global.getOwnPropertyDescriptor(name);
    } catch (error) {
      stuck = notPersisted[name] = isOom(error) ? "oom" : "interrupted";
      continue;
    }
    if (descriptor === undefined) continue;
    try {
      if (descriptor.value === undefined) notPersisted[name] = "getter";
      else keepFinal(values, notPersisted, name, descriptor.value, budget);
    } catch (error) {
      stuck = notPersisted[name] = isOom(error) ? "oom" : "interrupted";
    } finally {
      for (const key of ["value", "get", "set"]) if (descriptor[key] !== undefined) descriptor[key].dispose();
    }
  }
  captureDeadline = undefined;
  port.postMessage({ _tag: "capture", values, notPersisted });
};

const finish = (message) => {
  if (done) return;
  done = true;
  try {
    captureState();
  } catch {}
  port.postMessage(Object.assign({ _tag: "done" }, message));
  try {
    if (vm !== undefined) vm.dispose();
  } catch {}
  vm = undefined;
  port.close();
};

const interruptHandler = () => {
  if ((++ticks & 63) !== 0) return false;
  if (captureDeadline !== undefined) return performance.now() > captureDeadline;
  if (Atomics.load(stopBits, 0) !== 0) {
    interruptReason = "stopped";
    return true;
  }
  if (enteredAt >= 0 && cpuMs + (performance.now() - enteredAt) > limits.cpuMs) {
    interruptReason = "cpu_limit";
    return true;
  }
  return false;
};

const enter = (fn) => {
  const outer = enteredAt < 0;
  if (outer) enteredAt = performance.now();
  try {
    return fn();
  } finally {
    if (outer) {
      cpuMs += performance.now() - enteredAt;
      enteredAt = -1;
    }
  }
};

const position = (stack) => {
  const match = /script\.js:(\d+)(?::(\d+))?/.exec(typeof stack === "string" ? stack : "");
  if (match === null) return {};
  const line = Number(match[1]) - (workerData.lineOffset || 0);
  if (!(line >= 1)) return {};
  return match[2] === undefined ? { line } : { line, column: Number(match[2]) };
};

const thrown = (name, message, stack) => {
  if (/out of memory/i.test(message) && (name === "InternalError" || name === "RangeError")) {
    return { kind: "memory_limit" };
  }
  return Object.assign({ kind: "threw", name, message }, position(stack));
};

const fail = (error) => {
  if (interruptReason !== undefined) return finish({ ok: false, error: { kind: interruptReason } });
  const name = error && typeof error.name === "string" ? error.name : "Error";
  const message = String(error && error.message !== undefined ? error.message : error);
  finish({ ok: false, error: thrown(name, message, error && error.stack) });
};

const complete = () => {
  let body;
  try {
    body = JSON.parse(enter(() => vm.callFunction(fns.finalize, vm.undefined)).consume((h) => h.toString()));
  } catch (error) {
    return fail(error);
  }
  if (body.ok) return finish({ ok: true, json: body.json, logs: body.logs });
  const e = body.error;
  if (e.kind === "threw") {
    return finish({ ok: false, logs: body.logs, error: thrown(e.name, e.message, e.stack) });
  }
  finish({ ok: false, logs: body.logs, error: e });
};

const pump = () => {
  if (done) return;
  try {
    enter(() => vm.executePendingJobs());
  } catch (error) {
    return fail(error);
  }
  if (interruptReason !== undefined) return finish({ ok: false, error: { kind: interruptReason } });
  if (pending.size > 0) return;
  if (mainSettled) return complete();
  if (sleepAt === null) finish({ ok: false, error: { kind: "deadlock" } });
};

const intlCall = (kind, locales, options, method, args) => {
  const key = kind + "\u0000" + locales + "\u0000" + options;
  let formatter = intlCache.get(key);
  if (formatter === undefined) {
    const Ctor = Intl[kind];
    if (typeof Ctor !== "function") throw "Intl." + kind + " is not supported.";
    const l = JSON.parse(locales);
    const o = JSON.parse(options);
    formatter = new Ctor(l === null ? undefined : l, o === null ? undefined : o);
    if (intlCache.size >= 64) intlCache.delete(intlCache.keys().next().value);
    intlCache.set(key, formatter);
  }
  const value =
    method === "resolvedOptions" ? formatter.resolvedOptions() : formatter[method](...JSON.parse(args));
  return JSON.stringify(value === undefined ? null : value);
};

const compileScript = (compiler, source) => {
  if (source.length > SOURCE_CAP) {
    finish({ ok: false, error: { kind: "compile", message: "The script is larger than 2 MiB." } });
    return undefined;
  }
  try {
    return compiler.compile(source, "script.js", EvalFlags.STRICT);
  } catch (error) {
    let detail = { message: String(error && error.message !== undefined ? error.message : error) };
    try {
      compiler.evalCode(source, "script.js", EvalFlags.STRICT | EvalFlags.COMPILE_ONLY).dispose();
    } catch (exception) {
      detail = Object.assign(
        { message: String(exception && exception.message !== undefined ? exception.message : exception) },
        position(exception && exception.stack),
      );
    }
    finish({ ok: false, error: Object.assign({ kind: "compile" }, detail) });
    return undefined;
  }
};

// The runtime VM has no eval, so its loader cannot compile a module from source: every module is
// compiled here and run as bytecode into the VM's module cache before the script links against it.
const compileModules = (compiler) => {
  if (workerData.source.length > SOURCE_CAP) {
    finish({ ok: false, error: { kind: "compile", message: "The script is larger than 2 MiB." } });
    return undefined;
  }
  const modules = [];
  for (const entry of [{ name: CAPTURE_MODULE, source: CAPTURE_MODULE_SOURCE }, ...state.modules]) {
    try {
      modules.push(compiler.compile(entry.source, entry.name, EvalFlags.TYPE_MODULE));
    } catch (error) {
      const message = String(error && error.message !== undefined ? error.message : error);
      finish({ ok: false, error: { kind: "compile", message: entry.name + ": " + message } });
      return undefined;
    }
  }
  try {
    modules.push(compiler.compile(workerData.source, "script.js", EvalFlags.TYPE_MODULE));
  } catch (error) {
    let detail = { message: String(error && error.message !== undefined ? error.message : error) };
    try {
      compiler.evalCode(workerData.source, "script.js", EvalFlags.TYPE_MODULE | EvalFlags.COMPILE_ONLY).dispose();
    } catch (exception) {
      detail = Object.assign(
        { message: String(exception && exception.message !== undefined ? exception.message : exception) },
        position(exception && exception.stack),
      );
    }
    finish({ ok: false, error: Object.assign({ kind: "compile" }, detail) });
    return undefined;
  }
  return modules;
};

const moduleSources = () => {
  const sources = new Map([[CAPTURE_MODULE, CAPTURE_MODULE_SOURCE]]);
  for (const entry of state.modules) sources.set(entry.name, entry.source);
  return sources;
};

/** Runs module bytecode; its namespace, or a throw with the module's rejection. */
const evaluateModule = async (bytecode) => {
  const promise = enter(() => vm.evalBytecode(bytecode));
  enter(() => vm.executePendingJobs());
  if (promise.promiseState === 0) {
    promise.dispose();
    throw new Error("A module's top-level await is not supported.");
  }
  const result = await vm.resolvePromise(promise);
  promise.dispose();
  if ("value" in result) return result.value;
  const reason = result.error.consume((h) => vm.dump(h));
  if (reason instanceof Error) throw reason;
  const error = new Error(String(reason && reason.message !== undefined ? reason.message : reason));
  if (reason && typeof reason.name === "string") error.name = reason.name;
  if (reason && typeof reason.stack === "string") error.stack = reason.stack;
  throw error;
};

const start = async () => {
  const sources = state === undefined ? undefined : moduleSources();
  const compiler = await QuickJS.create({
    wasm: workerData.wasmModule,
    memoryLimit: COMPILER_HEAP,
    maxStackSize: limits.stackBytes,
    ...(sources === undefined
      ? {}
      : {
          moduleLoader: {
            load: (name) => {
              const source = sources.get(name);
              if (source === undefined) throw new Error("Cannot find module '" + name + "'.");
              return source;
            },
          },
        }),
  });
  let bytecode;
  let compiled;
  let intrinsics;
  try {
    if (state === undefined) bytecode = compileScript(compiler, workerData.source);
    else compiled = compileModules(compiler);
    if (bytecode !== undefined || compiled !== undefined) {
      intrinsics = compiler.compile(VALUE_CODEC_INTRINSICS, "intrinsics.js", 0);
    }
  } finally {
    compiler.dispose();
  }
  if (intrinsics === undefined || done) return;
  vm = await QuickJS.create({
    wasm: workerData.wasmModule,
    extensions: workerData.extensions,
    intrinsics: Intrinsics.ALL & ~Intrinsics.EVAL & ~Intrinsics.WEAK_REF,
    memoryLimit: limits.heapBytes,
    maxStackSize: limits.stackBytes,
    interruptHandler,
    wasi: (memory) => ({
      clock_time_get(clockId, _precision, resultPtr) {
        if (clockId !== 0 && clockId !== 1) return 52;
        new DataView(memory.buffer).setBigUint64(resultPtr, BigInt(Math.floor(now())) * 1000000n, true);
        return 0;
      },
    }),
  });
  // An interrupt during create already finished the session, before the VM existed.
  if (done) {
    vm.dispose();
    vm = undefined;
    return;
  }
  const host = {
    __gate: (opH, argsH) => {
      if (Atomics.load(stopBits, 0) !== 0) {
        interruptReason = "stopped";
        return vm.newNumber(-1);
      }
      const id = ++seq;
      pending.add(id);
      port.postMessage({
        _tag: "gate",
        seq: id,
        op: opH.toString(),
        args: argsH.toString(),
        allocated: vm.getAllocatedSize(),
      });
      return vm.newNumber(id);
    },
    __sleep: (atH) => {
      const at = atH.isNull || atH.isUndefined ? null : atH.toNumber();
      if (at !== sleepAt) {
        sleepAt = at;
        port.postMessage({ _tag: "sleep", wakeAt: at });
      }
      return vm.undefined;
    },
    __intl: (kindH, localesH, optionsH, methodH, argsH) =>
      vm.newString(
        intlCall(kindH.toString(), localesH.toString(), optionsH.toString(), methodH.toString(), argsH.toString()),
      ),
    __register: (settleH, tickH, startH, finalizeH) => {
      fns = { settle: settleH.dup(), tick: tickH.dup(), start: startH.dup(), finalize: finalizeH.dup() };
      return vm.undefined;
    },
    __report: () => {
      mainSettled = true;
      return vm.undefined;
    },
  };
  // Every exec can be handed a saved value (oni.vars.get); only state mode captures.
  codec = makeValueCodec(vm, captureValueCodecIntrinsics(vm, vm.evalBytecode(intrinsics)));
  if (state !== undefined) {
    host[${JSON.stringify(CAPTURE_BIND_GLOBAL)}] = (nameH, thunkH) => {
      const name = nameH.toString();
      const previous = bound.get(name);
      if (previous !== undefined) previous.dispose();
      bound.set(name, thunkH.dup());
      return vm.undefined;
    };
    host[${JSON.stringify(CAPTURE_WAS_GLOBAL)}] = (nameH, valueH, lineH, columnH) => {
      const name = nameH.toString();
      const kept = history.get(name);
      const replaced = kept === undefined ? 0 : kept.last === undefined ? 0 : kept.last.text.length + CAPTURE_ENTRY_BYTES;
      const left = state.capture.historyMaxBytes - historyBytes + replaced - CAPTURE_ENTRY_BYTES;
      if (left <= 0) return vm.undefined;
      const out = codec.encode(valueH, left);
      if (out.ok) {
        historyBytes += out.text.length + CAPTURE_ENTRY_BYTES - replaced;
        const entry = {
          order: historyOrder++,
          name,
          kind: "overwritten",
          line: lineH.toNumber(),
          col: columnH.toNumber(),
          type: out.type,
          preview: out.preview,
          text: out.text,
        };
        if (kept === undefined) history.set(name, { first: entry, last: undefined });
        else kept.last = entry;
      }
      return vm.undefined;
    };
  }
  for (const name of Object.keys(host)) {
    const fn = vm.newFunction(name, host[name]);
    vm.setProp(vm.global, name, fn);
    fn.dispose();
  }
  try {
    enter(() => vm.evalBytecode(workerData.prelude).dispose());
    let main;
    if (state === undefined) {
      enter(() => vm.evalBytecode(bytecode).dispose());
      main = vm.global.getProp("__oniMain");
    } else {
      for (const entry of state.hydrated) {
        const value = codec.decode(entry.text);
        vm.defineProp(vm.global, entry.name, value, { writable: true, enumerable: true, configurable: true });
        value.dispose();
      }
      let namespace;
      for (const code of compiled) {
        if (namespace !== undefined) namespace.dispose();
        namespace = await evaluateModule(code);
        if (done) return;
      }
      main = namespace.getProp("default");
      namespace.dispose();
    }
    enter(() => vm.callFunction(fns.start, vm.undefined, main).dispose());
    main.dispose();
  } catch (error) {
    return fail(error);
  }
  pump();
};

port.on("message", (message) => {
  if (done) return;
  if (message._tag === "interrupt") {
    interruptReason = interruptReason || "stopped";
    return finish({ ok: false, error: { kind: "stopped" } });
  }
  if (vm === undefined || fns === undefined) return;
  try {
    if (message._tag === "reply") {
      if (!pending.delete(message.seq)) return;
      const decoded = message.ok && message.codec !== undefined && codec !== undefined;
      const payload = decoded
        ? enter(() => codec.decode(message.codec))
        : message.bytes !== undefined
          ? vm.newArrayBuffer(message.bytes)
          : vm.newString(message.ok ? message.json : message.error);
      const id = vm.newNumber(message.seq);
      enter(() =>
        vm
          .callFunction(fns.settle, vm.undefined, id, message.ok ? vm.true : vm.false, payload, decoded ? vm.true : vm.false)
          .dispose(),
      );
      id.dispose();
      payload.dispose();
    } else if (message._tag === "tick") {
      if (message.wakeAt === sleepAt) sleepAt = null;
      const nowH = vm.newNumber(message.now);
      const wakeH = message.wakeAt === null ? vm.null : vm.newNumber(message.wakeAt);
      enter(() => vm.callFunction(fns.tick, vm.undefined, nowH, wakeH).dispose());
      nowH.dispose();
    }
  } catch (error) {
    return fail(error);
  }
  pump();
});

start().catch((error) => {
  if (done) return;
  if (interruptReason !== undefined) return finish({ ok: false, error: { kind: interruptReason } });
  finish({ ok: false, error: { kind: "crashed", message: String(error && error.message !== undefined ? error.message : error) } });
});
`;

export const codeModeWorkerSource = `"use strict";
const { workerData, parentPort } = require("node:worker_threads");
(function (require, workerData, port, now) {
${codeModeVmSessionSource}
})(require, workerData, parentPort, () => Date.now());
`;
