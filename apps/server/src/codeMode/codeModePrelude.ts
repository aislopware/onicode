import { UI_SHARED_PRELUDE } from "./ui/uiShared.ts";
import { CODE_MODE_OP_SHIMS } from "./codeModeOpShims.ts";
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

const INTL_CLASSES: ReadonlyArray<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> =
  [
    ["NumberFormat", ["formatToParts", "formatRange"], ["format"]],
    ["DateTimeFormat", ["formatToParts", "formatRange"], ["format"]],
    ["Collator", [], ["compare"]],
    ["PluralRules", ["select", "selectRange"], []],
    ["RelativeTimeFormat", ["format", "formatToParts"], []],
    ["ListFormat", ["format", "formatToParts"], []],
    ["DisplayNames", ["of"], []],
  ];

/**
 * The exec VM's prelude (design §3, R12): strict, the host functions captured and deleted, `JSON`
 * captured, `Array`/`Promise` and handle prototypes frozen, roots non-writable and
 * non-configurable. Everything else stays inside the IIFE, out of the script's reach.
 */
export const makeCodeModePrelude = (input: {
  readonly opNames: ReadonlyArray<string>;
  readonly surfaces: ReadonlyArray<UiSurfaceSpec>;
}) => {
  // A surface's root is its handle class instance, built by its own prelude.
  const surfaceRoots = new Set<string>(input.surfaces.map((surface) => surface.root));
  const trees = rootTrees(
    input.opNames.filter((name) => !surfaceRoots.has(name.slice(0, name.indexOf(".")))),
  );
  const surfacePrelude =
    input.surfaces.length === 0
      ? ""
      : [UI_SHARED_PRELUDE, ...input.surfaces.map(uiSurfacePrelude)].join("\n");
  return `(function () {
"use strict";
const g = globalThis;
const gate = g.__gate, hostSleep = g.__sleep, intl = g.__intl, register = g.__register, report = g.__report;
delete g.__gate; delete g.__sleep; delete g.__intl; delete g.__register; delete g.__report;
const stringify = JSON.stringify, parse = JSON.parse;
const freeze = Object.freeze, defineProperty = Object.defineProperty, dateNow = Date.now;
const PromiseC = Promise, MapC = Map, ErrorC = Error, TypeErrorC = TypeError, Uint8ArrayC = Uint8Array;
const promiseThen = Promise.prototype.then;
const DateC = Date;

class OniError extends ErrorC {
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

const logs = [];
let logBytes = 0, logTruncated = false;
const LOG_CAP = 16384;
const show = (v) => {
  if (typeof v === "string") return v;
  try { const s = stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); }
};
const log = (level) => (...args) => {
  if (logTruncated) return;
  const line = (level === "" ? "" : level + ": ") + args.map(show).join(" ");
  logBytes += line.length + 1;
  if (logBytes > LOG_CAP) { logTruncated = true; logs.push("[console output truncated]"); return; }
  logs.push(line);
};
const consoleObject = freeze({ log: log(""), info: log(""), debug: log("debug"), warn: log("warn"), error: log("error") });

let mainDone;
const describe = (e) => {
  if (e instanceof OniError) {
    const error = { code: e.code, message: e.message };
    if (e.reason !== undefined) error.reason = e.reason;
    if (e.tool !== undefined) error.tool = e.tool;
    if (e.hint !== undefined) error.hint = e.hint;
    if (e.data !== undefined) error.data = e.data;
    return { kind: "oni", error };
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
  return { kind: "threw", name, message, stack };
};
const settleMain = (outcome) => {
  if (mainDone !== undefined) return;
  mainDone = outcome;
  report();
};

const heap = [];
const timers = new MapC();
let timerSeq = 0, posted = null;
const less = (a, b) => a.due < b.due || (a.due === b.due && a.seq < b.seq);
const swap = (i, j) => { const t = heap[i]; heap[i] = heap[j]; heap[j] = t; };
const push = (t) => {
  heap.push(t);
  let i = heap.length - 1;
  while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; swap(i, p); i = p; }
};
const pop = () => {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) break;
      swap(i, m);
      i = m;
    }
  }
  return top;
};
const syncSleep = () => {
  while (heap.length > 0 && heap[0].cancelled) pop();
  const at = heap.length > 0 ? heap[0].due : null;
  if (at !== posted) { posted = at; hostSleep(at); }
};
const addTimer = (fn, ms, args, repeat) => {
  if (typeof fn !== "function") throw new TypeErrorC("The callback must be a function.");
  const delay = Math.max(repeat ? 1 : 0, Number(ms) || 0);
  const t = { id: ++timerSeq, seq: timerSeq, due: dateNow() + delay, fn, args, cancelled: false, interval: repeat ? delay : undefined };
  timers.set(t.id, t);
  push(t);
  syncSleep();
  return t.id;
};
const clearTimer = (id) => {
  const t = timers.get(id);
  if (t === undefined) return;
  timers.delete(id);
  t.cancelled = true;
  syncSleep();
};
const tick = (now, wakeAt) => {
  if (wakeAt === posted) posted = null;
  for (;;) {
    while (heap.length > 0 && heap[0].cancelled) pop();
    if (heap.length === 0 || heap[0].due > now) break;
    const t = pop();
    if (t.interval !== undefined) { t.due = now + t.interval; t.seq = ++timerSeq; push(t); }
    else timers.delete(t.id);
    try { t.fn(...t.args); } catch (e) { settleMain({ ok: false, error: e }); }
  }
  syncSleep();
};

const calls = new MapC();
const call = (op, input) => {
  let json;
  try { json = input === undefined ? "{}" : stringify(input); }
  catch (e) {
    return PromiseC.reject(new OniError({ code: "invalid_arguments", reason: "decode_failed", tool: op,
      message: "The arguments to " + op + " are not JSON: " + String(e && e.message) }));
  }
  const id = gate(op, json === undefined ? "{}" : json);
  return new PromiseC((resolve, reject) => { calls.set(id, { resolve, reject }); });
};
const settle = (id, ok, payload, decoded) => {
  const c = calls.get(id);
  if (c === undefined) return;
  calls.delete(id);
  if (!ok) c.reject(new OniError(parse(payload)));
  else if (decoded === true) c.resolve(payload);
  else if (typeof payload === "string") c.resolve(parse(payload));
  else c.resolve(new Uint8ArrayC(payload));
};

const images = [];
const image = (ref) => {
  const p = call("image", ref);
  const entry = { error: undefined, observed: false };
  images.push(entry);
  promiseThen.call(p, undefined, (e) => { entry.error = e; });
  const q = promiseThen.call(p, () => undefined);
  defineProperty(q, "then", { value: function (a, b) { entry.observed = true; return promiseThen.call(this, a, b); } });
  return q;
};

const start = (main) => {
  promiseThen.call(promiseThen.call(PromiseC.resolve(), () => main()),
    (value) => settleMain({ ok: true, value }),
    (error) => settleMain({ ok: false, error }));
};
const finalize = () => {
  let outcome = mainDone;
  if (outcome.ok) {
    const failed = images.find((entry) => entry.error !== undefined && !entry.observed);
    if (failed !== undefined) outcome = { ok: false, error: failed.error };
  }
  let body;
  if (outcome.ok) {
    try {
      const v = outcome.value;
      body = { ok: true, json: v === undefined ? undefined : stringify(v) };
    } catch (e) {
      body = { ok: false, error: { kind: "threw", name: "TypeError", message: "The script's result is not JSON: " + String(e && e.message), stack: "" } };
    }
  } else {
    body = { ok: false, error: describe(outcome.error) };
  }
  body.logs = logs.join("\\n");
  return stringify(body);
};
register(settle, tick, start, finalize);

class AbortSignalC {
  constructor() { this.aborted = false; this.reason = undefined; this.onabort = null; this._listeners = []; }
  addEventListener(type, fn) { if (type === "abort" && typeof fn === "function") this._listeners.push(fn); }
  removeEventListener(type, fn) { this._listeners = this._listeners.filter((x) => x !== fn); }
  throwIfAborted() { if (this.aborted) throw this.reason; }
  _abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason === undefined ? new DOMExceptionC("This operation was aborted", "AbortError") : reason;
    const event = { type: "abort", target: this };
    if (typeof this.onabort === "function") this.onabort(event);
    for (const fn of this._listeners.splice(0)) fn.call(this, event);
  }
  static abort(reason) { const s = new AbortSignalC(); s._abort(reason); return s; }
  static timeout(ms) { const s = new AbortSignalC(); addTimer(() => s._abort(new DOMExceptionC("The operation timed out.", "TimeoutError")), ms, [], false); return s; }
  static any(signals) {
    const s = new AbortSignalC();
    for (const x of signals) { if (x.aborted) { s._abort(x.reason); break; } x.addEventListener("abort", () => s._abort(x.reason)); }
    return s;
  }
}
class AbortControllerC { constructor() { this.signal = new AbortSignalC(); } abort(reason) { this.signal._abort(reason); } }
const DOMExceptionC = typeof g.DOMException === "function" ? g.DOMException : class DOMException extends ErrorC {
  constructor(message = "", name = "Error") { super(message); this.name = name; }
};

const toHost = (v) => (v instanceof DateC ? v.getTime() : v);
const intlClass = (kind, methods, bound) => {
  const C = class {
    #locales; #options;
    constructor(locales, options) {
      this.#locales = stringify(locales === undefined ? null : locales);
      this.#options = stringify(options === undefined ? null : options);
    }
    resolvedOptions() { return parse(intl(kind, this.#locales, this.#options, "resolvedOptions", "[]")); }
    _call(method, args) { return parse(intl(kind, this.#locales, this.#options, method, stringify(args.map(toHost)))); }
  };
  for (const m of methods) defineProperty(C.prototype, m, { value: function (...args) { return this._call(m, args); } });
  for (const m of bound) defineProperty(C.prototype, m, { get() { return (...args) => this._call(m, args); } });
  defineProperty(C, "name", { value: kind });
  return freeze(C);
};
const IntlObject = {};
for (const [kind, methods, bound] of ${JSON.stringify(INTL_CLASSES)}) IntlObject[kind] = intlClass(kind, methods, bound);

const leaf = (name) => {
  const segment = name.slice(name.lastIndexOf(".") + 1);
  const fn = (input) => call(name, input);
  defineProperty(fn, "name", { value: segment });
  return freeze(fn);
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
    out[key] = shim !== undefined ? freeze(shim(call)) : typeof node[key] === "string" ? leaf(node[key]) : tree(node[key], at);
  }
  return freeze(out);
};
const fixed = (key, value) => defineProperty(g, key, { value, writable: false, configurable: false, enumerable: false });
const roots = ${JSON.stringify(trees)};
for (const root of Object.keys(roots)) fixed(root, tree(roots[root], root));
// mcp.<server>.<tool>: the user's servers differ per thread, so names resolve on access and the gate
// admits only the manifest's. "then" stays undefined so awaiting a namespace never calls a tool.
const ProxyC = Proxy;
const lazyNamespace = (make) => {
  const made = new MapC();
  return new ProxyC(freeze({}), {
    get: (_target, key) => {
      if (typeof key !== "string" || key === "then") return undefined;
      let value = made.get(key);
      if (value === undefined) { value = make(key); made.set(key, value); }
      return value;
    },
  });
};
const mcpServer = (server) => {
  const base = "mcp." + server + ".";
  const read = (uri) => call(base + "$resources.read", { uri });
  defineProperty(read, "name", { value: "read" });
  const resources = freeze({ list: leaf(base + "$resources.list"), read: freeze(read) });
  return lazyNamespace((tool) => (tool === "$resources" ? resources : leaf(base + tool)));
};
fixed("mcp", lazyNamespace(mcpServer));
fixed("image", image);
fixed("OniError", OniError);
fixed("console", consoleObject);
g.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, args, false);
g.setInterval = (fn, ms, ...args) => addTimer(fn, ms, args, true);
g.clearTimeout = clearTimer;
g.clearInterval = clearTimer;
g.AbortController = AbortControllerC;
g.AbortSignal = AbortSignalC;
if (typeof g.DOMException !== "function") g.DOMException = DOMExceptionC;
g.Intl = freeze(IntlObject);
${surfacePrelude}
freeze(OniError.prototype);
freeze(Array.prototype); freeze(Array);
freeze(Promise.prototype); freeze(Promise);
})();
`;
};
