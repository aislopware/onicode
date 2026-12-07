/**
 * Preload functions for ops whose script signature is not one input object, keyed by the path they
 * replace. Each is a JS expression `(call) => value`, evaluated inside the preload, where
 * `call(op, input)` sends one gate call.
 */
// Every other op takes one input object, so `{ execId, ... }` in place of the id works too.
const ref = (execId: string) =>
  `(typeof ${execId} === "object" && ${execId} !== null ? ${execId} : { execId: ${execId} })`;

export const CODE_MODE_OP_SHIMS: Readonly<Record<string, string>> = {
  "oni.exec.status": `(call) => (execId) => call("oni.exec.status", ${ref("execId")})`,
  "oni.exec.wait": `(call) => (execId, options) => call("oni.exec.wait", { ...(options ?? {}), ...${ref("execId")} })`,
  "oni.exec.stop": `(call) => (execId) => call("oni.exec.stop", ${ref("execId")})`,
  "oni.exec.calls": `(call) => (execId, options) => call("oni.exec.calls", { ...(options ?? {}), ...${ref("execId")} })`,
  "oni.exec.callResult": `(call) => (execId, seq) => call("oni.exec.callResult", { seq, ...${ref("execId")} })`,
};
