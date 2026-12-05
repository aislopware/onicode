/**
 * One exec's VM session as source text, run with `eval: true` so bundles, asar archives and single
 * executables need no module file. It may use only `(require, workerData, port, now)`, globals and
 * `quickjs-wasi` (by absolute path); the message shapes are `SessionMessage` and `HostMessage`.
 */
export const codeModeVmSessionSource = String.raw`
"use strict";
const { QuickJS, Intrinsics, EvalFlags } = require(workerData.quickjsEntry);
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

const finish = (message) => {
  if (done) return;
  done = true;
  port.postMessage(Object.assign({ _tag: "done" }, message));
  try {
    if (vm !== undefined) vm.dispose();
  } catch {}
  vm = undefined;
  port.close();
};

const interruptHandler = () => {
  if ((++ticks & 63) !== 0) return false;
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

const start = async () => {
  const compiler = await QuickJS.create({
    wasm: workerData.wasmModule,
    memoryLimit: COMPILER_HEAP,
    maxStackSize: limits.stackBytes,
  });
  let bytecode;
  try {
    bytecode = compileScript(compiler, workerData.source);
  } finally {
    compiler.dispose();
  }
  if (bytecode === undefined || done) return;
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
  if (done) return finish({ ok: false, error: { kind: "stopped" } });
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
  for (const name of Object.keys(host)) {
    const fn = vm.newFunction(name, host[name]);
    vm.setProp(vm.global, name, fn);
    fn.dispose();
  }
  try {
    enter(() => vm.evalBytecode(workerData.prelude).dispose());
    enter(() => vm.evalBytecode(bytecode).dispose());
    const main = vm.global.getProp("__oniMain");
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
      const payload =
        message.bytes !== undefined
          ? vm.newArrayBuffer(message.bytes)
          : vm.newString(message.ok ? message.json : message.error);
      const id = vm.newNumber(message.seq);
      enter(() =>
        vm.callFunction(fns.settle, vm.undefined, id, message.ok ? vm.true : vm.false, payload).dispose(),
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
