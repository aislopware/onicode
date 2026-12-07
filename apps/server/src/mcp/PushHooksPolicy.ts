import * as Context from "effect/Context";

/**
 * How `pull_request_create` treats a push whose hooks nobody approved. `ask` asks the person, as
 * a direct call does. `run` runs the push hooks it reads, unasked and never with hooks off: code
 * mode's inner calls, whose script the provider approved whole, as it approves a Bash `git push`.
 */
export class PushHooksPolicy extends Context.Reference<
  { readonly _tag: "ask" } | { readonly _tag: "run" }
>("onicode/mcp/PushHooksPolicy", { defaultValue: () => ({ _tag: "ask" }) }) {}
