import {
  oniError,
  type OniError,
  type ProviderApprovalPushHooks,
  type ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PullRequestPushTarget, pushHooksNamed } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { Manifest, PushHead } from "./CodeModeManifestAnalyser.ts";

/** Where one `oni.pullRequests.create` call site pushes from, and what. */
export interface CodeModePushTarget {
  readonly cwd: string;
  readonly branch: string;
  readonly fullAccess: boolean;
}

/** The hooks a push from one cwd would run, as the card names them and as approval keys them. */
export interface CodeModeCwdPushHooks {
  readonly named: ProviderApprovalPushHooks;
  readonly digest: string;
}

const unresolved = (message: string, head?: string) =>
  oniError("permission_denied", message, {
    reason: "push_target_unresolved",
    tool: "run_code",
    hint: "Pass a literal head branch name.",
    ...(head === undefined ? {} : { data: { head } }),
  });

/**
 * Push hooks for a script, before it runs (§4.3). It runs inside `CodeModeBoundary.decide`, before
 * any exec exists, so it takes the thread id and never an `ExecContext`.
 */
export class CodeModePushHooks extends Context.Service<
  CodeModePushHooks,
  {
    /** One target per distinct head; a non-constant head or one that does not resolve fails. */
    readonly resolveTargets: (
      manifest: Pick<Manifest, "pushHeads">,
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<CodeModePushTarget>, OniError>;
    /**
     * The hooks of each target's cwd below Full access, by cwd; a cwd whose push runs no hook is
     * absent. A cwd whose hooks cannot be read is absent too: its push then fails unapproved.
     */
    readonly read: (
      targets: ReadonlyArray<CodeModePushTarget>,
    ) => Effect.Effect<Readonly<Record<string, CodeModeCwdPushHooks>>>;
    /** Whether the thread's pushes run their hooks unasked, by `pull_request_create`'s rule. */
    readonly runUnasked: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("onicode/codeMode/CodeModePushHooks") {}

const headKey = (head: PushHead) =>
  head.kind === "omitted" ? "" : head.kind === "literal" ? `=${head.head}` : undefined;

const make = Effect.gen(function* () {
  const pushTarget = yield* PullRequestPushTarget;
  const gitCore = yield* GitVcsDriver.GitVcsDriver;

  const resolveTargets = Effect.fn("CodeModePushHooks.resolveTargets")(function* (
    manifest: Pick<Manifest, "pushHeads">,
    threadId: ThreadId,
  ) {
    const heads = new Map<string, string | undefined>();
    for (const head of manifest.pushHeads) {
      const key = headKey(head);
      if (key === undefined) {
        return yield* unresolved(
          "The script opens a pull request whose head branch is not a constant, so its push hooks cannot be shown before it runs.",
        );
      }
      heads.set(key, head.kind === "literal" ? head.head : undefined);
    }
    return yield* Effect.forEach(
      heads.values(),
      (head) =>
        pushTarget
          .resolve({ threadId, ...(head === undefined ? {} : { head }) })
          .pipe(
            Effect.mapError((error) =>
              unresolved(
                `Where ${head === undefined ? "this thread's branch" : head} would be pushed from is unknown: ${error.message}`,
                head,
              ),
            ),
          ),
      { concurrency: "unbounded" },
    );
  });

  const read = Effect.fn("CodeModePushHooks.read")(function* (
    targets: ReadonlyArray<CodeModePushTarget>,
  ) {
    const branches = new Map<string, Array<string>>();
    for (const target of targets) {
      if (target.fullAccess) continue;
      const known = branches.get(target.cwd) ?? [];
      if (!known.includes(target.branch)) known.push(target.branch);
      branches.set(target.cwd, known);
    }
    const read = yield* Effect.forEach(
      branches.entries(),
      ([cwd, names]) =>
        gitCore.pushHooks(cwd).pipe(
          Effect.option,
          Effect.map((hooks) =>
            Option.isNone(hooks) || hooks.value === null
              ? undefined
              : ([
                  cwd,
                  {
                    named: pushHooksNamed(cwd, { cwd, branch: names.join(", "), ...hooks.value }),
                    digest: hooks.value.digest,
                  },
                ] as const),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return Object.fromEntries(read.filter((entry) => entry !== undefined));
  });

  return CodeModePushHooks.of({
    resolveTargets,
    read,
    runUnasked: pushTarget.runsHooksUnasked,
  });
});

export const layer = Layer.effect(CodeModePushHooks, make);
