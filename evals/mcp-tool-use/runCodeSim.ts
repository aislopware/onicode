// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - A plain Promise sandbox the eval's tool answers drive.
/**
 * run_code for cases that do not mock it: the script runs in a Node VM whose `oni`, `device`,
 * `browser`, `computer` and `mcp` roots send each op to the host, which answers it from the eval's
 * world. The result has the shape of Onicode's run_code envelope, so the agent reads it as it
 * would in Onicode.
 */
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";

export interface ScriptError {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
  readonly tool?: string;
}

/** An op's outcome: a value, an OniError, or a TypeError as the VM throws for a missing op. */
export type OpOutcome =
  | { readonly value: unknown }
  | { readonly error: ScriptError }
  | { readonly typeError: string };

export interface RunCodeHost {
  readonly op: (op: string, input: unknown) => Promise<OpOutcome>;
  /** Onicode's pre-run type-check; a script it rejects never runs. */
  readonly typeCheck?: (code: string) => Promise<ScriptError | undefined>;
}

const MAX_OPS = 64;
let execs = 0;

const resultText = (value: unknown, logs: string) => {
  const body =
    value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : (JSON.stringify(value, null, 2) ?? String(value));
  if (logs.length === 0) return body;
  return body.length === 0 ? `Console:\n${logs}` : `${body}\n\nConsole:\n${logs}`;
};

const PRELUDE = `
class OniError extends Error {
  constructor(fields) { super(fields.message); Object.assign(this, fields); this.name = "OniError"; }
}
globalThis.OniError = OniError;
const __logs = [];
const __print = (...values) => __logs.push(values.map((v) => typeof v === "string" ? v : JSON.stringify(v)).join(" "));
globalThis.console = { log: __print, info: __print, debug: __print, warn: __print, error: __print };
globalThis.__images = [];
globalThis.image = (ref) => { __images.push(ref ?? null); return Promise.resolve(); };
const __call = (path, input) => new Promise((resolve, reject) =>
  __bridge(path, JSON.stringify(input ?? {}), (json) => {
    const out = JSON.parse(json);
    if ("value" in out) resolve(out.value);
    else if ("typeError" in out) reject(new TypeError(out.typeError));
    else reject(new OniError(out.error));
  }));
const __node = (path) => new Proxy(function () {}, {
  get: (_target, key) => typeof key !== "string" || key === "then" ? undefined : __node(path + "." + key),
  apply: (_target, _self, args) => __call(path, args[0]),
});
for (const root of ["oni", "device", "browser", "computer", "mcp"]) globalThis[root] = __node(root);
globalThis.__finish = () => JSON.stringify({ logs: __logs.join("\\n"), images: __images });
`;

const compileError = (message: string) => ({
  ok: false,
  error: { code: "invalid_arguments", reason: "compile_error", tool: "run_code", message },
});

const vmError = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /timed out/.test(message)
    ? {
        ok: false,
        error: {
          code: "unavailable",
          reason: "cpu_limit",
          tool: "run_code",
          message: "The script used too much CPU.",
        },
      }
    : compileError(message);
};

/** Runs one run_code input; returns the envelope text Onicode would send back. */
export const executeRunCode = async (input: unknown, host: RunCodeHost): Promise<string> => {
  const execId = `exec-eval-${++execs}`;
  const fields =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const source = typeof fields.code === "string" ? fields.code : "";
  let code: string;
  try {
    // Scripts may `return` at top level, so strip them as a function body.
    code = NodeModule.stripTypeScriptTypes(`(async () => {\n${source}\n})`, { mode: "strip" });
  } catch (cause) {
    return JSON.stringify({ execId, ...compileError(String((cause as Error).message ?? cause)) });
  }
  const rejected = await host.typeCheck?.(source);
  if (rejected !== undefined) return JSON.stringify({ ok: false, execId, error: rejected });
  const pending: Array<{ path: string; json: string; resolve: (json: string) => void }> = [];
  const context = NodeVM.createContext(
    {
      __bridge: (path: string, json: string, resolve: (json: string) => void) =>
        pending.push({ path, json, resolve }),
    },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (text: string) => NodeVM.runInContext(text, context, { timeout: 1_000 }) as unknown;
  run(PRELUDE);
  try {
    run(`globalThis.__done = false;
${code}().then(
  (value) => { globalThis.__outcome = { ok: true, value }; globalThis.__done = true; },
  (error) => { globalThis.__outcome = { ok: false, error: error instanceof OniError
    ? { code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}), ...(error.tool ? { tool: error.tool } : {}) }
    : { code: "internal", reason: "script_threw", tool: "run_code", message: String(error && error.message || error) } }; globalThis.__done = true; });`);
  } catch (cause) {
    return JSON.stringify({ execId, ...vmError(cause) });
  }
  for (let count = 0; context.__done !== true; count++) {
    const job = pending.shift();
    if (job === undefined) {
      run("void 0");
      if (context.__done === true || pending.length > 0) continue;
      return JSON.stringify({
        ok: false,
        execId,
        error: {
          code: "unavailable",
          reason: "script_stalled",
          tool: "run_code",
          message: "The script stopped without finishing.",
        },
      });
    }
    if (count === MAX_OPS) {
      return JSON.stringify({
        ok: false,
        execId,
        error: {
          code: "call_limit",
          tool: "run_code",
          message: `The script made more than ${MAX_OPS} calls.`,
        },
      });
    }
    const outcome = await host.op(job.path, JSON.parse(job.json));
    context.__reply = job.resolve;
    context.__json = JSON.stringify(outcome);
    try {
      run("__reply(__json); delete globalThis.__reply; delete globalThis.__json;");
    } catch (cause) {
      return JSON.stringify({ execId, ...vmError(cause) });
    }
  }
  const outcome = context.__outcome as
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: ScriptError };
  const { logs, images } = JSON.parse(String(run("__finish()"))) as {
    readonly logs: string;
    readonly images: ReadonlyArray<unknown>;
  };
  const text = outcome.ok ? resultText(outcome.value, logs) : "";
  const envelope = {
    ok: outcome.ok,
    execId,
    ...(outcome.ok ? (text === "" ? {} : { text }) : { error: outcome.error }),
    ...(images.length > 0 ? { images } : {}),
  };
  if (fields.background === true) return JSON.stringify({ ok: true, execId, status: "running" });
  return JSON.stringify(envelope);
};
