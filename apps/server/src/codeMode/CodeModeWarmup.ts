import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * Starts the script runtime's install when an agent session with code mode starts. The runner is
 * built only beside the MCP server, above provider sessions, so it registers its `warm` here.
 */
export class CodeModeWarmup extends Context.Service<
  CodeModeWarmup,
  {
    readonly register: (warm: Effect.Effect<void>) => Effect.Effect<void>;
    /** Runs the registered `warm`; nothing before the runner exists. Never fails. */
    readonly warm: Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeWarmup") {}

export const layer = Layer.sync(CodeModeWarmup, () => {
  let registered: Effect.Effect<void> | undefined;
  return CodeModeWarmup.of({
    register: Effect.fn("CodeModeWarmup.register")((warm: Effect.Effect<void>) =>
      Effect.sync(() => {
        registered = warm;
      }),
    ),
    warm: Effect.suspend(() => registered ?? Effect.void).pipe(
      Effect.catchCause((cause) => Effect.logWarning("code mode warmup failed", { cause })),
      Effect.withSpan("CodeModeWarmup.warm"),
    ),
  });
});
