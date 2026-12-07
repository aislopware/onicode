/**
 * Preload functions for ops whose script signature is not one input object, keyed by the path they
 * replace. Each is a JS expression `(call) => value`, evaluated inside the preload, where
 * `call(op, input, options)` sends one gate call.
 */
// Every other op takes one input object, so `{ execId, ... }` in place of the id works too.
const ref = (execId: string) =>
  `(typeof ${execId} === "object" && ${execId} !== null ? ${execId} : { execId: ${execId} })`;

// `{ signal }` is call options, as on every other op: taken out of the options, or after them.
const withOptions = (op: string) =>
  `(call) => (execId, options, callOptions) => { const { signal, ...input } = options ?? {}; return call("${op}", { ...input, ...${ref("execId")} }, callOptions ?? { signal }); }`;

export const CODE_MODE_OP_SHIMS: Readonly<Record<string, string>> = {
  "oni.exec.status": `(call) => (execId, callOptions) => call("oni.exec.status", ${ref("execId")}, callOptions)`,
  "oni.exec.wait": withOptions("oni.exec.wait"),
  "oni.exec.stop": `(call) => (execId, callOptions) => call("oni.exec.stop", ${ref("execId")}, callOptions)`,
  "oni.exec.calls": withOptions("oni.exec.calls"),
  "oni.exec.callResult": `(call) => (execId, seq, callOptions) => call("oni.exec.callResult", { seq, ...${ref("execId")} }, callOptions)`,
};
