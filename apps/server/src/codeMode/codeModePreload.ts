import { CODE_MODE_OP_SHIMS } from "./codeModeOpShims.ts";
import { UI_SHARED_PRELUDE } from "./ui/uiShared.ts";
import { type UiSurfaceSpec, uiSurfacePrelude } from "./UiSurfaceSpec.ts";

/** A tree of op names under each root, leaves calling the gate with their full name. */
const rootTrees = (opNames: ReadonlyArray<string>) => {
  type Tree = { [segment: string]: Tree | string };
  const roots: Record<string, Tree> = {};
  for (const name of opNames) {
    const segments = name.split(".");
    const root = segments[0];
    if (root === undefined || segments.length < 2) continue;
    let node = (roots[root] ??= {});
    for (const [index, segment] of segments.slice(1).entries()) {
      if (index === segments.length - 2) {
        node[segment] = name;
      } else {
        const next = node[segment];
        node = typeof next === "object" ? next : (node[segment] = {});
      }
    }
  }
  return roots;
};

/**
 * What one message from the script may carry: its arguments to a call, or its return value as JSON.
 * The host parses each on its only thread, so this matches the cap on replies to the script.
 */
const SCRIPT_MESSAGE_MAX_CHARS = 12 * 1024 * 1024;

/** Names the file of the thread's listed MCP tools for a script's process; the preload unsets it. */
export const MCP_TOOLS_ENV = "ONICODE_MCP_TOOLS";

/** What the surface section closes over, passed in as its function's parameters, in this order. */
export const UI_SURFACE_SECTION_PARAMS = ["call", "addTimer", "dateNow", "OniError"] as const;

/**
 * The body of `function (call, addTimer, dateNow, OniError)` that runs the surfaces' preludes
 * (`UiSurfaceSpec`, `ui/uiShared`) and returns the globals they define, `expect` and each root.
 * `addTimer(fn, ms, args)` schedules one callback; `dateNow()` reads the clock `expect.poll` uses.
 */
export const uiSurfaceSection = (surfaces: ReadonlyArray<UiSurfaceSpec>) =>
  [
    `"use strict";`,
    "const globals = {};",
    "const fixed = (key, value) => { globals[key] = value; };",
    "const freeze = Object.freeze, defineProperty = Object.defineProperty, stringify = JSON.stringify;",
    "const PromiseC = Promise, MapC = Map, TypeErrorC = TypeError;",
    "const promiseThen = Promise.prototype.then;",
    ...(surfaces.length === 0 ? [] : [UI_SHARED_PRELUDE, ...surfaces.map(uiSurfacePrelude)]),
    "return globals;",
  ].join("\n");

/**
 * The Bun preload every exec starts with (spec-v2 §8). It defines `oni` and the other op roots,
 * the surfaces, `mcp`, `image` and `OniError` as plain globals and as the module `onicode`, talks
 * to the host over Node JSON IPC, and reports the script's end with one `done` message. Nothing is
 * frozen or hidden: the script is trusted as a shell command is.
 */
export const makeCodeModePreload = (input: {
  readonly opNames: ReadonlyArray<string>;
  readonly surfaces: ReadonlyArray<UiSurfaceSpec>;
}) => {
  // A surface's root is its handle class instance, built by its own prelude.
  const surfaceRoots = new Set<string>(input.surfaces.map((surface) => surface.root));
  const trees = rootTrees(
    input.opNames.filter((name) => !surfaceRoots.has(name.slice(0, name.indexOf(".")))),
  );
  return `// Onicode code mode runtime: generated, one per build.
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

const PRELOAD = import.meta.path;
const promiseThen = Promise.prototype.then;

class OniError extends Error {
  constructor(o) {
    const fields = o !== null && typeof o === "object" ? o : { message: String(o) };
    super(fields.message === undefined ? "" : String(fields.message));
    this.name = "OniError";
    this.code = fields.code === undefined ? "internal" : fields.code;
    if (fields.reason !== undefined) this.reason = fields.reason;
    if (fields.tool !== undefined) this.tool = fields.tool;
    if (fields.hint !== undefined) this.hint = fields.hint;
    if (fields.data !== undefined) this.data = fields.data;
  }
}

const isScriptFrame = (line) => !line.includes(PRELOAD);
const scriptStack = (header, site) =>
  [header, ...String(site.stack ?? "").split("\\n").filter((line) => /^\\s+at /.test(line) && isScriptFrame(line))].join("\\n");

// The IPC channel keeps the process alive only while a call waits on the host, so a script waiting
// on nothing else reaches beforeExit and reports a deadlock instead of running into its deadline.
const channel = process.channel;
let seq = 0, pending = 0, finished = false;
const waiting = new Map();
const exitProcess = process.exit.bind(process);
const hold = () => { if (pending++ === 0) channel?.ref(); };
const release = () => { if (--pending === 0) channel?.unref(); };
const send = (message, done) => {
  if (typeof process.send !== "function") throw new OniError({ code: "internal", message: "No Onicode host is connected." });
  process.send(message, done);
};

const MESSAGE_MAX = ${SCRIPT_MESSAGE_MAX_CHARS};
const call = (op, input, options) => {
  let args;
  try { args = input === undefined ? "{}" : (JSON.stringify(input) ?? "{}"); }
  catch (e) {
    return Promise.reject(new OniError({ code: "invalid_arguments", reason: "decode_failed", tool: op,
      message: "The arguments to " + op + " are not JSON: " + String(e && e.message) }));
  }
  if (args.length > MESSAGE_MAX) {
    return Promise.reject(new OniError({ code: "result_too_large", tool: op,
      message: "The arguments to " + op + " are " + args.length + " characters of JSON, more than the " + MESSAGE_MAX + " Onicode takes. Pass a file path instead." }));
  }
  const signal = options !== null && typeof options === "object" ? options.signal : undefined;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const site = new Error();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (!waiting.delete(id)) return;
      release();
      send({ t: "cancel", seq: id });
      reject(signal.reason);
    };
    waiting.set(id, { resolve, reject, site, signal, abort });
    hold();
    signal?.addEventListener("abort", abort, { once: true });
    send({ t: "call", seq: id, op, args });
  });
};

process.on("message", (message) => {
  if (message === null || typeof message !== "object") return;
  if (message.t === "stop") { exitProcess(143); return; }
  if (message.t !== "reply") return;
  const waiter = waiting.get(message.seq);
  if (waiter === undefined) return;
  waiting.delete(message.seq);
  release();
  waiter.signal?.removeEventListener("abort", waiter.abort);
  if (!message.ok) {
    const error = new OniError(message.error);
    error.stack = scriptStack("OniError: " + error.message, waiter.site);
    waiter.reject(error);
  } else if (typeof message.b64 === "string") {
    const bytes = Buffer.from(message.b64, "base64");
    waiter.resolve(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } else {
    waiter.resolve(message.value);
  }
});
channel?.unref();

// image(): a failed image nobody awaited fails the script, as an unhandled call would.
const images = [];
const imageInput = (ref) => {
  if (typeof ref === "string") return { path: resolvePath(ref) };
  const view = ref instanceof ArrayBuffer ? new Uint8Array(ref) : ref;
  if (ArrayBuffer.isView(view)) return { base64: Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64") };
  return ref;
};
const image = (ref) => {
  const p = call("image", imageInput(ref));
  const entry = { promise: p, error: undefined, observed: false };
  images.push(entry);
  promiseThen.call(p, undefined, (e) => { entry.error = e; });
  const q = promiseThen.call(p, () => undefined);
  promiseThen.call(q, undefined, () => undefined);
  Object.defineProperty(q, "then", { value: function (a, b) { entry.observed = true; return promiseThen.call(this, a, b); } });
  return q;
};

const describe = (e) => {
  if (e instanceof OniError) {
    const error = { code: e.code, message: e.message };
    if (e.reason !== undefined) error.reason = e.reason;
    if (e.tool !== undefined) error.tool = e.tool;
    if (e.hint !== undefined) error.hint = e.hint;
    if (e.data !== undefined) {
      try { error.data = JSON.parse(JSON.stringify(e.data) ?? "null"); }
      catch { error.data = String(e.data); }
    }
    return { kind: "oni", error, stack: String(e.stack ?? "").split("\\n").filter(isScriptFrame).join("\\n") };
  }
  let name = typeof e, message = "", stack = "";
  try {
    if (e !== null && typeof e === "object") {
      name = typeof e.name === "string" ? e.name : "Error";
      message = "message" in e ? String(e.message) : String(e);
      stack = typeof e.stack === "string" ? e.stack : "";
    } else {
      message = String(e);
    }
  } catch { message = "The script threw a value that cannot be printed."; }
  return { kind: "threw", name, message, stack: stack.split("\\n").filter(isScriptFrame).join("\\n") };
};

const finish = (done) => {
  if (finished) return;
  finished = true;
  channel?.ref();
  // process.exit drops stdout writes still queued past the pipe buffer: let the loop drain, and
  // exit only when handles the script left open would keep Bun alive, telling the host first.
  const exitLater = () => {
    channel?.unref();
    setTimeout(() => {
      setTimeout(() => exitProcess(), 500).unref();
      try { send({ t: "cut" }, () => exitProcess()); } catch { exitProcess(); }
    }, 500).unref();
  };
  try { send({ t: "done", ...done }, exitLater); }
  catch (e) {
    try {
      send({ t: "done", ok: false, error: { kind: "threw", name: "TypeError", stack: "",
        message: "The script's outcome could not be sent: " + String(e && e.message) } }, exitLater);
    } catch { exitProcess(1); }
  }
};
const settle = async (outcome) => {
  if (images.length > 0) await Promise.allSettled(images.map((entry) => entry.promise));
  if (!outcome.ok) return finish({ ok: false, error: describe(outcome.error) });
  const failed = images.find((entry) => entry.error !== undefined && !entry.observed);
  if (failed !== undefined) return finish({ ok: false, error: describe(failed.error) });
  let json;
  try { json = outcome.value === undefined ? undefined : JSON.stringify(outcome.value); }
  catch (e) {
    return finish({ ok: false, error: { kind: "threw", name: "TypeError",
      message: "The script's result is not JSON: " + String(e && e.message), stack: "" } });
  }
  if (json !== undefined && json.length > MESSAGE_MAX) {
    return finish({ ok: false, error: { kind: "oni", stack: "", error: { code: "result_too_large", tool: "run_code",
      message: "The script returned " + json.length + " characters of JSON, more than the " + MESSAGE_MAX + " Onicode reads. Write it to a file and return the path, or return less." } } });
  }
  finish(json === undefined ? { ok: true } : { ok: true, json });
};
const main = (fn) => {
  promiseThen.call(promiseThen.call(Promise.resolve(), fn),
    (value) => settle({ ok: true, value }),
    (error) => settle({ ok: false, error }));
};
// The script's own process.exit tells the host first, so its code reads as the script's choice,
// not a crash. Bun delivers a message sent on the way out unless the channel is backed up.
process.exit = function exit(code) {
  if (!finished) {
    try { send({ t: "exit" }); } catch {}
  }
  return exitProcess(code);
};
process.on("uncaughtException", (error) => finish({ ok: false, error: describe(error) }));
process.on("unhandledRejection", (error) => finish({ ok: false, error: describe(error) }));
process.on("beforeExit", () => finish({ ok: false, error: { kind: "oni", stack: "", error: {
  code: "unavailable", reason: "deadlock", tool: "run_code",
  message: "The script is waiting on a promise that nothing will settle: no call or timer is pending." } } }));

const leaf = (name) => {
  const segment = name.slice(name.lastIndexOf(".") + 1);
  return { [segment]: (input, options) => call(name, input, options) }[segment];
};
const shims = {
${Object.entries(CODE_MODE_OP_SHIMS)
  .map(([path, source]) => `  ${JSON.stringify(path)}: ${source},`)
  .join("\n")}
};
const tree = (node, path) => {
  const out = {};
  for (const key of Object.keys(node)) {
    const at = path + "." + key;
    const shim = shims[at];
    out[key] = shim !== undefined ? shim(call) : typeof node[key] === "string" ? leaf(node[key]) : tree(node[key], at);
  }
  return out;
};
// mcp.<server>.<tool>: the user's servers differ per thread, so names resolve on access, and
// Object.keys lists the tools the host last listed. "then" stays undefined so awaiting a namespace
// never calls a tool.
const mcpToolsFile = process.env[${JSON.stringify(MCP_TOOLS_ENV)}];
delete process.env[${JSON.stringify(MCP_TOOLS_ENV)}];
let mcpListed;
const listedTools = () => {
  if (mcpListed === undefined) {
    try { mcpListed = JSON.parse(readFileSync(mcpToolsFile, "utf8")); } catch { mcpListed = null; }
    if (mcpListed === null || typeof mcpListed !== "object" || Array.isArray(mcpListed)) mcpListed = {};
  }
  return mcpListed;
};
const lazyNamespace = (make, names) => {
  const made = new Map();
  const get = (key) => {
    let value = made.get(key);
    if (value === undefined) { value = make(key); made.set(key, value); }
    return value;
  };
  const keys = () => [...new Set(names().filter((key) => typeof key === "string" && key !== "then"))];
  return new Proxy({}, {
    get: (_target, key) => (typeof key !== "string" || key === "then" ? undefined : get(key)),
    ownKeys: () => keys(),
    getOwnPropertyDescriptor: (_target, key) =>
      typeof key === "string" && keys().includes(key)
        ? { value: get(key), writable: false, enumerable: true, configurable: true }
        : undefined,
  });
};
const mcpServer = (server) => {
  const base = "mcp." + server + ".";
  const resources = { list: leaf(base + "$resources.list"), read: { read: (uri) => call(base + "$resources.read", { uri }) }.read };
  const tools = () => {
    const listed = listedTools();
    return Object.hasOwn(listed, server) && Array.isArray(listed[server]) ? listed[server] : [];
  };
  return lazyNamespace((tool) => (tool === "$resources" ? resources : leaf(base + tool)), tools);
};

const api = {};
const roots = ${JSON.stringify(trees)};
for (const root of Object.keys(roots)) api[root] = tree(roots[root], root);
api.mcp = lazyNamespace(mcpServer, () => Object.keys(listedTools()));
api.image = image;
api.OniError = OniError;
Object.assign(api, (function (${UI_SURFACE_SECTION_PARAMS.join(", ")}) {
${uiSurfaceSection(input.surfaces)}
})(call, (fn, ms, args) => setTimeout(fn, ms, ...args), Date.now, OniError));

for (const key of Object.keys(api)) globalThis[key] = api[key];
Object.defineProperty(globalThis, "__oni", { value: { main }, enumerable: false });
Bun.plugin({
  name: "onicode",
  setup(build) {
    build.module("onicode", () => ({ exports: { ...api, default: api }, loader: "object" }));
  },
});
// Signal startup before user code runs so spawn latency excludes script execution time.
try { send({ t: "ready" }); } catch {}
`;
};
