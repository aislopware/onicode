import * as Context from "effect/Context";

/**
 * How `pull_request_create` treats a push whose hooks nobody approved. `ask` asks the person, as
 * a direct call does. `refuse` runs only hooks whose digest was approved for the push's cwd before
 * the call, and otherwise fails: code mode's inner calls cannot ask, and must never push with
 * hooks off.
 */
export class PushHooksPolicy extends Context.Reference<
  | { readonly _tag: "ask" }
  | { readonly _tag: "refuse"; readonly approvedDigests: Readonly<Record<string, string>> }
>("onicode/mcp/PushHooksPolicy", { defaultValue: () => ({ _tag: "ask" }) }) {}
