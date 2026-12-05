/**
 * Prelude functions for ops whose script signature is not one input object, keyed by the path they
 * replace. Each is a JS expression `(call) => value`, evaluated inside the prelude, where `call(op,
 * input)` sends one gate call. A shim replacing a node (`oni.fetch`) hides that node's op leaves.
 */
export const CODE_MODE_OP_SHIMS: Readonly<Record<string, string>> = {
  "oni.exec.status": `(call) => (execId) => call("oni.exec.status", { execId })`,
  "oni.exec.wait": `(call) => (execId, options) => call("oni.exec.wait", { ...(options ?? {}), execId })`,
  "oni.exec.stop": `(call) => (execId) => call("oni.exec.stop", { execId })`,
};
