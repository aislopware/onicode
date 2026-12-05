// @effect-diagnostics nodeBuiltinImport:off - exec ids are random UUIDs.
import * as NodeCrypto from "node:crypto";

import { ExecId, oniError, type ProviderInstanceId, type RunCodeInput } from "@onicode/contracts";
import { CodeModeGrants, type RunCodeGrant } from "@onicode/provider-core/server/CodeModeGrants";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { McpSchema } from "effect/ai";

import * as McpClientInput from "../mcp/McpClientInput.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { pushHooksQuestion } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import { ClaudeRuleCache } from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { claudeRuntimeQueryPolicyForRuntimePolicy } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import {
  CODE_MODE_WRITES_ENABLED,
  CodeModeBoundary,
  expandManifest,
  expansionDigest,
  scriptPushHooks,
} from "./CodeModeBoundary.ts";
import type { CodeModeProvider, ExecContext } from "./CodeModeContext.ts";
import { canonicalJson, runCodeInputDigest, runCodeSha256 } from "./codeModeHash.ts";
import { CodeModeInterpreter } from "./CodeModeInterpreter.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";
import { CodeModePushHooks } from "./CodeModePushHooks.ts";
import { buildRunCodeResult, type ExecResult } from "./codeModeResult.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { CodeModeTypeCheck } from "./CodeModeTypeCheck.ts";
import { CodeModeWithdrawals } from "./CodeModeWithdrawals.ts";
import { CodeModeWorkers } from "./CodeModeWorkers.ts";
import { HubExecControl } from "./HubExecControl.ts";

/** Design §3: queueing and the pre-VM questions count against this, the VM gets at most 60 min of it. */
const HARD_END_MS = 64 * 60 * 1000;

export interface CallMeta {
  /** Claude's `_meta["claudecode/toolUseId"]` from the `tools/call` request itself. */
  readonly toolUseId?: string | undefined;
}

const codeModeProviderOf = (driverKind: string): CodeModeProvider | undefined =>
  driverKind === "claudeAgent"
    ? "claude"
    : driverKind === "antigravity"
      ? "antigravity"
      : undefined;

export class CodeModeService extends Context.Service<
  CodeModeService,
  {
    readonly run: (
      input: RunCodeInput,
      scope: McpThreadInvocationScope,
      meta: CallMeta,
    ) => Effect.Effect<McpSchema.CallToolResult>;
  }
>()("onicode/codeMode/CodeModeService") {}

interface Entry {
  readonly provider: CodeModeProvider;
  readonly providerInstanceId: ProviderInstanceId;
  readonly ctx: Omit<ExecContext, "manifest" | "admitted" | "grant">;
  readonly policy: ExecContext["policy"];
  readonly version: string | undefined;
}

const make = Effect.gen(function* () {
  const projection = yield* ProjectionStoreV2;
  const registry = yield* ProviderInstanceRegistry;
  const runtimePolicy = yield* RuntimePolicyV2;
  const grants = yield* CodeModeGrants;
  const boundary = yield* CodeModeBoundary;
  const analyser = yield* CodeModeManifestAnalyser.CodeModeManifestAnalyser;
  const pushHooks = yield* CodeModePushHooks;
  const rules = yield* ClaudeRuleCache;
  const sessions = yield* McpProviderSessions;
  const withdrawals = yield* CodeModeWithdrawals;
  const typeCheck = yield* CodeModeTypeCheck;
  const hub = yield* HubExecControl;
  const workers = yield* CodeModeWorkers;
  const interpreter = yield* CodeModeInterpreter;
  const resultServices = yield* Effect.context<
    CodeModeMedia.CodeModeMedia | CodeModeSpills.CodeModeSpills
  >();
  const media = yield* CodeModeMedia.CodeModeMedia;

  const off = (message: string) =>
    oniError("unavailable", message, { reason: "code_mode_off", tool: "run_code" });
  const pushHooksUnapproved = (message: string) =>
    oniError("permission_denied", message, { reason: "push_hooks_unapproved", tool: "run_code" });

  /** §3.8 step 0: the thread, its run, the provider and the policy its turn resolved. */
  const resolveEntry = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    execId: ExecId,
  ) {
    const thread = scope.thread;
    if (!scope.capabilities.has("code-mode")) {
      return yield* off("Code mode is off for this session. Turn it on in Labs.");
    }
    const instance = yield* registry.getInstance(thread.providerInstanceId);
    const provider = instance === undefined ? undefined : codeModeProviderOf(instance.driverKind);
    if (instance === undefined || provider === undefined) {
      return yield* off("This provider does not run code mode.");
    }
    const stopped = oniError("unavailable", "The thread has no running turn.", {
      reason: "stopped",
      tool: "run_code",
    });
    const shell = yield* projection
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.activeRunId === null) return yield* stopped;
    const appThread = yield* projection
      .getThread(thread.threadId)
      .pipe(Effect.mapError(() => stopped));
    const policy = yield* runtimePolicy
      .resolve({ thread: appThread, modelSelection: appThread.modelSelection })
      .pipe(
        Effect.mapError((error) =>
          oniError("unavailable", "The thread's runtime policy could not be resolved.", {
            tool: "run_code",
            data: { message: error.message },
          }),
        ),
      );
    const snapshot = yield* instance.snapshot.getSnapshot;
    return {
      provider,
      providerInstanceId: thread.providerInstanceId,
      policy,
      version: snapshot.version ?? undefined,
      ctx: {
        execId,
        threadId: thread.threadId,
        runId: shell.activeRunId,
        provider,
        cwd: policy.cwd ?? "",
        extraRoots: policy.workspace?.extraRoots ?? [],
        policy,
        scope,
      },
    } satisfies Entry;
  });

  /** §3.8 step 3 without a grant: the boundary decides here, and only `Allow` in live agy auto runs. */
  const decideWithoutGrant = Effect.fnUntraced(function* (entry: Entry, input: RunCodeInput) {
    const threadId = entry.ctx.threadId;
    const liveMode =
      entry.provider === "antigravity"
        ? ((yield* sessions.liveSessionMode(threadId)) ?? "default")
        : claudeRuntimeQueryPolicyForRuntimePolicy(entry.policy).permissionMode;
    const decision = yield* boundary.decide({
      threadId,
      provider: entry.provider,
      input,
      policy: entry.policy,
      liveMode,
      rules: entry.provider === "claude" ? rules.get(threadId) : "none",
      writesEnabled: CODE_MODE_WRITES_ENABLED,
      fullAccess: entry.policy.runtimeMode === "full-access",
    });
    const approvalRequired = (data?: Record<string, unknown>) =>
      oniError("permission_denied", "The script needs approval before it runs.", {
        reason: "approval_required",
        tool: "run_code",
        ...(data === undefined ? {} : { data }),
      });
    switch (decision._tag) {
      case "Reject":
        return yield* decision.error ?? oniError("invalid_arguments", "The script was rejected.");
      case "Deny": {
        const denied = decision.entries.find((row) => row.disposition === "deny");
        return yield* oniError("permission_denied", "A call in the script is not allowed here.", {
          tool: denied?.op ?? "run_code",
        });
      }
      case "Allow":
        if (entry.provider === "antigravity" && liveMode === "auto") {
          yield* Effect.logWarning("agy stopped escalating run_code", { threadId });
          return decision;
        }
        return yield* approvalRequired();
      case "Ask": {
        if (entry.provider === "claude") return yield* approvalRequired();
        if (yield* grants.takeClaim({ threadId, codeSha256: decision.codeSha256 })) {
          return yield* approvalRequired();
        }
        if (liveMode === "auto") {
          // agy shows hooks only on its own card, and skipped it: never asked here.
          if (decision.pushHooksByCwd !== undefined) {
            return yield* pushHooksUnapproved(
              "The script pushes with this repository's hooks, which nobody approved.",
            );
          }
          return yield* approvalRequired({ unclaimed: true });
        }
        const version = entry.version ?? "unknown";
        yield* withdrawals.withdraw({
          driver: "antigravity",
          version,
          reason: "run_code arrived without a claimed request",
        });
        return yield* oniError(
          "unavailable",
          `Code mode is off for Antigravity ${version}: Onicode no longer recognises its approval requests. Turn code mode off and on in Labs to try again.`,
          { reason: "code_mode_withdrawn", tool: "run_code" },
        );
      }
    }
  });

  /**
   * §3.8 step 6, before the VM: hooks the grant has no digest for are asked about through the
   * thread's client (Claude); agy shows them only on its card. The grant is only peeked, so a
   * sessionless client's reply call still finds it.
   */
  const approvePushHooks = Effect.fnUntraced(function* (
    entry: Entry,
    grant: RunCodeGrant,
    manifest: Manifest,
    hardEndAt: number,
  ) {
    const hooks = yield* scriptPushHooks(pushHooks, {
      manifest,
      threadId: entry.ctx.threadId,
      fullAccess: entry.policy.runtimeMode === "full-access",
      policy: entry.policy,
    });
    const missing = Object.entries(hooks).filter(
      ([cwd, cwdHooks]) => grant.approvedPushDigests[cwd] !== cwdHooks.digest,
    );
    if (missing.length === 0) return grant.approvedPushDigests;
    const refuse = (message: string) =>
      grants
        .remove({ threadId: entry.ctx.threadId, grantId: grant.grantId })
        .pipe(Effect.andThen(pushHooksUnapproved(message)));
    if (entry.provider === "antigravity") {
      return yield* refuse("The script's push hooks changed after they were approved.");
    }
    const digests = Object.fromEntries(missing.map(([cwd, cwdHooks]) => [cwd, cwdHooks.digest]));
    const remaining = hardEndAt - (yield* Clock.currentTimeMillis);
    const answer = yield* McpClientInput.askApproval({
      key: "code-mode-push-hooks",
      state: canonicalJson(digests),
      message: [
        "Run this script's pushes with these hooks?",
        ...missing.map(
          ([cwd, cwdHooks]) =>
            `- ${cwd}: ${pushHooksQuestion(cwdHooks.named, { ...cwdHooks.named, cwd, digest: cwdHooks.digest })}`,
        ),
      ].join("\n"),
      pushHooksByCwd: Object.fromEntries(missing.map(([cwd, cwdHooks]) => [cwd, cwdHooks.named])),
    }).pipe(
      Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
      Effect.map(Option.getOrElse(() => "unconfirmed" as const)),
    );
    switch (answer) {
      case "accepted": {
        const approved = { ...grant.approvedPushDigests, ...digests };
        yield* grants.setPushDigests(grant.grantId, approved);
        return approved;
      }
      case "asked":
        // Never read: the question is this call's answer.
        return yield* oniError("permission_denied", "Waiting for approval.", {
          reason: "approval_required",
          tool: "run_code",
        });
      default:
        return yield* refuse(
          answer === "declined"
            ? "The person declined to run this repository's push hooks. The script did not run."
            : "Onicode has no approval from the person for this repository's push hooks. The script did not run.",
        );
    }
  });

  /** §3.8 step 4 with a grant: the script must expand to what the user approved. */
  const expandGranted = Effect.fnUntraced(function* (
    entry: Entry,
    input: RunCodeInput,
    grant: RunCodeGrant,
  ) {
    const manifest = yield* analyser.analyse(input.code);
    const ops = yield* expandManifest(manifest, entry.ctx.threadId);
    if (expansionDigest(ops) !== grant.manifestDigest) {
      return yield* oniError("internal", "The script no longer matches what was approved.", {
        reason: "manifest_mismatch",
        tool: "run_code",
      });
    }
    return { manifest, ops };
  });

  const execute = Effect.fnUntraced(function* (
    input: RunCodeInput,
    scope: McpThreadInvocationScope,
    meta: CallMeta,
    execId: ExecId,
  ) {
    const arrivedAt = yield* Clock.currentTimeMillis;
    const hardEndAt = arrivedAt + HARD_END_MS;
    const entry = yield* resolveEntry(scope, execId);
    const key = {
      threadId: entry.ctx.threadId,
      toolUseId: meta.toolUseId,
      codeSha256: runCodeSha256(input),
      inputDigest: runCodeInputDigest(input),
    };
    const grant = yield* grants.peek(key);
    const expanded =
      grant === undefined
        ? yield* decideWithoutGrant(entry, input).pipe(
            Effect.flatMap((decision) =>
              decision.manifest === undefined
                ? Effect.fail(
                    oniError("internal", "The script has no manifest.", { tool: "run_code" }),
                  )
                : Effect.succeed({
                    manifest: decision.manifest,
                    ops: decision.entries,
                  }),
            ),
          )
        : yield* expandGranted(entry, input, grant);
    const approvedPushDigests =
      grant === undefined
        ? undefined
        : yield* approvePushHooks(entry, grant, expanded.manifest, hardEndAt);
    yield* typeCheck.check({ code: input.code, extraDts: [] });
    if (grant !== undefined) yield* grants.consume(key);
    const ctx: ExecContext = {
      ...entry.ctx,
      manifest: expanded.manifest,
      admitted: new Set(expanded.ops.map((op) => op.op)),
      ...(grant === undefined || approvedPushDigests === undefined
        ? {}
        : { grant: { source: grant.source, approvedPushDigests } }),
    };
    const join = yield* hub.launch(
      {
        execId,
        threadId: ctx.threadId,
        runId: ctx.runId,
        journal: () => interpreter.journal(ctx),
      },
      workers.exec({ ctx, source: expanded.manifest.source, hardEndAt }),
    );
    const outcome = yield* join.pipe(
      Effect.onInterrupt(() => hub.stop(execId, "interrupted")),
      Effect.result,
    );
    return { entry, ctx, outcome };
  });

  const run = Effect.fn("CodeMode.run")(function* (
    input: RunCodeInput,
    scope: McpThreadInvocationScope,
    meta: CallMeta,
  ) {
    const execId = ExecId.make(`exec-${NodeCrypto.randomUUID()}`);
    const executed = yield* execute(input, scope, meta, execId).pipe(Effect.result);
    const instance = yield* registry.getInstance(scope.thread.providerInstanceId);
    const provider =
      executed._tag === "Success"
        ? executed.success.entry.provider
        : (codeModeProviderOf(instance?.driverKind ?? "") ?? "claude");

    let result: ExecResult;
    let journal: ReturnType<typeof interpreter.journal> | undefined;
    if (executed._tag === "Failure") {
      result = { _tag: "Failed", error: executed.failure };
    } else {
      const { ctx, outcome } = executed.success;
      if (outcome._tag === "Success") {
        result = { _tag: "Returned", value: outcome.success.value, logs: outcome.success.logs };
      } else {
        result = { _tag: "Failed", error: outcome.failure };
        // What the model reads before a steer: the calls the stopped script made.
        if (outcome.failure.reason === "stopped") journal = interpreter.journal(ctx);
      }
    }
    const images = yield* media.finish(execId);
    const built = yield* buildRunCodeResult({
      threadId: scope.thread.threadId,
      execId,
      provider,
      result,
      images,
      journal,
    }).pipe(Effect.provide(resultServices));
    if (built.images.length > 0) {
      yield* sessions.recordRunCodeImages(
        scope.thread.threadId,
        provider === "claude" && meta.toolUseId !== undefined
          ? { toolUseId: meta.toolUseId }
          : { execId },
        built.images,
      );
    }
    return built.callToolResult;
  });

  return CodeModeService.of({ run });
});

export const layer = Layer.effect(CodeModeService, make);
