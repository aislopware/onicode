// @effect-diagnostics nodeBuiltinImport:off - exec ids are random UUIDs.
import * as NodeCrypto from "node:crypto";

import {
  ExecId,
  oniError,
  type OniError,
  OniErrorReason,
  type ProviderInstanceId,
  RunCodeEnvelope,
  type RunCodeInput,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import { CodeModeGrants, type RunCodeGrant } from "@onicode/provider-core/server/CodeModeGrants";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import * as McpClientInput from "../mcp/McpClientInput.ts";
import type { Approval } from "../mcp/McpClientInput.ts";
import { MemoryService } from "../memory/MemoryService.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { pushHooksQuestion } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import { ClaudeRuleCache } from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { claudeRuntimeQueryPolicyForRuntimePolicy } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import {
  CODE_MODE_WRITES_ENABLED,
  CodeModeBoundary,
  expansionDigest,
  scriptTaint,
  scriptPushHooks,
  type PreparedRun,
} from "./CodeModeBoundary.ts";
import {
  type CodeModeProvider,
  cellReaders,
  type ExecContext,
  makeCells,
} from "./CodeModeContext.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import { canonicalJson, runCodeSha256 } from "./codeModeHash.ts";
import { CodeModeInterpreter } from "./CodeModeInterpreter.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";
import { CodeModePushHooks } from "./CodeModePushHooks.ts";
import {
  type BuiltResult,
  buildRunCodeResult,
  type ExecResult,
  type ResultInput,
} from "./codeModeResult.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { CodeModeStateStore, type CommitResult } from "./CodeModeStateStore.ts";
import { preparedAnalysis, stateTypings, THREAD_MODULE } from "./CodeModeStateTransform.ts";
import { UpstreamMcpTypings } from "./upstream/UpstreamMcpTypings.ts";
import { isUpstreamName } from "./upstream/upstreamOps.ts";
import { CodeModeTypeCheck } from "./CodeModeTypeCheck.ts";
import type { VmCapture } from "./CodeModeVmRunner.ts";
import { NpmModuleResolver } from "./npm/NpmModuleResolver.ts";
import { BACKGROUND_WALL_MS, CodeModeWorkers, VM_WALL_MS } from "./CodeModeWorkers.ts";
import { HubApprovalRegistry, type ScriptCardAnswer } from "./HubApprovalRegistry.ts";
import { scriptCardAnswered, scriptCardAsked } from "./scriptCardMetrics.ts";
import { HubExecControl, threadClosedFrom } from "./HubExecControl.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

/** Design §3: queueing and the pre-VM questions count against this, the VM gets at most 60 min of it. */
const HARD_END_MS = 64 * 60 * 1000;
/**
 * Tier 2: MCP clients Onicode does not configure time a call out at about 60 s (the TS MCP SDK's
 * default), so a script still running here, card wait included, moves to the background and wakes
 * the thread with its result. The card waits inside the exec so an answer after this still runs it.
 */
const GENERIC_FOREGROUND_MS = 45 * 1000;
/** As long as Onicode's other cards wait; an unanswered tier-2 card then expires and nothing runs. */
const SCRIPT_CARD_TIMEOUT = Duration.minutes(60);

export interface CallMeta {
  /** Claude's `_meta["claudecode/toolUseId"]` from the `tools/call` request itself. */
  readonly toolUseId?: string | undefined;
}

const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(RunCodeEnvelope));
const textDecoder = new TextDecoder();

/** §2.2: the envelope's `state` and `packages` for an exec that read or saved anything. */
const envelopeState = (
  prepared: PreparedRun,
  committed: CommitResult | undefined,
  result: ExecResult,
): Pick<ResultInput, "state" | "packages"> => {
  const hydrated = Object.fromEntries([
    ...prepared.hydration.values.map((value) => [value.name, value.execId] as const),
    ...prepared.hydration.declarations.map((entry) => [entry.name, entry.execId] as const),
  ]);
  const failed = result._tag === "Failed" ? result.error : undefined;
  const at =
    failed?.reason === "script_threw"
      ? (failed.data as { line?: unknown; column?: unknown } | undefined)
      : undefined;
  const failedAt =
    typeof at?.line === "number"
      ? { line: at.line, col: typeof at.column === "number" ? at.column : 0 }
      : undefined;
  const saved = committed?.saved ?? [];
  const notPersisted = committed?.notPersisted ?? {};
  const conflicts = committed?.conflicts ?? [];
  const touched =
    Object.keys(hydrated).length > 0 ||
    saved.length > 0 ||
    Object.keys(notPersisted).length > 0 ||
    failedAt !== undefined;
  const packages = prepared.resolution?.topLevel ?? [];
  return {
    ...(touched
      ? {
          state: {
            hydrated,
            saved: [...saved],
            notPersisted: { ...notPersisted },
            ...(conflicts.length === 0 ? {} : { conflicts: [...conflicts] }),
            ...(failedAt === undefined ? {} : { failedAt }),
          },
        }
      : {}),
    ...(packages.length === 0
      ? {}
      : { packages: packages.map(({ name, version }) => ({ name, version })) }),
  };
};

const SCRIPT_CARD_OUTCOME = {
  accept: "approved",
  acceptForSession: "approved_session",
  acceptAlways: "approved_session",
  decline: "declined",
  cancel: "cancelled",
  expired: "expired",
} as const satisfies Record<ScriptCardAnswer, string>;

const PUSH_HOOKS_OUTCOME = {
  accepted: "approved",
  declined: "declined",
  unconfirmed: "expired",
  asked: "asked",
  unavailable: undefined,
} as const satisfies Record<Approval, string | undefined>;

const TYPECHECK_REASONS: ReadonlySet<string> = new Set([
  "type_error",
  "compile_error",
  "manifest_rejected",
  "dynamic_import",
]);
const TIMEOUT_REASONS: ReadonlySet<string> = new Set([
  "exec_deadline",
  "cpu_limit",
  "deadlock",
  "memory_queue_timeout",
]);
/** Outcomes a following run_code in the same turn counts as a retry of. */
const RETRIED_OUTCOMES: ReadonlySet<FeatureMetrics.RunCodeOutcome> = new Set([
  "script_error",
  "typecheck_error",
  "timeout",
  "denied",
  "failed",
]);
/** Runs remembered for retry counting; the oldest is forgotten past this. */
const RETRY_RUNS_MAX = 256;

/** `ran`: the error came from the script's own run, not from the checks before it. */
const runCodeOutcome = (
  error: Pick<OniError, "code" | "reason"> | undefined,
  ran: boolean,
): FeatureMetrics.RunCodeOutcome => {
  if (error === undefined) return "ok";
  const reason = error.reason ?? "";
  if (reason === "stopped") return "cancelled";
  if (reason === "declined") return "declined";
  if (reason === "approval_required") return "approval_required";
  if (TYPECHECK_REASONS.has(reason)) return "typecheck_error";
  if (TIMEOUT_REASONS.has(reason)) return "timeout";
  if (error.code === "permission_denied") return "denied";
  if (error.code === "internal" && reason !== "script_threw") return "failed";
  return ran ? "script_error" : "failed";
};

const isOniErrorReason = Schema.is(OniErrorReason);

const UI_ROOTS: ReadonlySet<string> = new Set(UI_SURFACES.map((surface) => surface.root));

/** The `code_mode.op` namespace: `oni.<namespace>`, a UI surface's root, or `mcp`. */
export const opNamespace = (op: string): string | undefined => {
  if (isUpstreamName(op)) return "mcp";
  const [head, namespace] = op.split(".", 3);
  if (head !== undefined && UI_ROOTS.has(head)) return head;
  return head === "oni" && namespace !== undefined && namespace !== "" ? namespace : undefined;
};

const codeModeProviderOf = (driverKind: string): CodeModeProvider =>
  driverKind === "claudeAgent"
    ? "claude"
    : driverKind === "antigravity"
      ? "antigravity"
      : "generic";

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
  readonly driverKind: FeatureMetrics.ProviderKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly ctx: Omit<
    ExecContext,
    | "manifest"
    | "admitted"
    | "readsUntrusted"
    | "sinks"
    | "grant"
    | "isBackground"
    | "capabilities"
    | "markTainted"
  >;
  /** From the message that started the run: one live background exec per scheduled task. */
  readonly scheduledTaskId: string | undefined;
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
  const typeCheck = yield* CodeModeTypeCheck;
  const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
  const workers = yield* CodeModeWorkers;
  const interpreter = yield* CodeModeInterpreter;
  const resultServices = yield* Effect.context<
    CodeModeMedia.CodeModeMedia | CodeModeSpills.CodeModeSpills
  >();
  const media = yield* CodeModeMedia.CodeModeMedia;
  const memory = yield* MemoryService;
  const store = yield* CodeModeStateStore;
  const npm = yield* NpmModuleResolver;
  const upstreamTypings = yield* Effect.serviceOption(UpstreamMcpTypings);
  const approvals = yield* Effect.serviceOption(HubApprovalRegistry);
  const hub = yield* Effect.serviceOption(HubExecControl);

  const memorySaved = (execId: ExecId) =>
    memory.takeExecWrites(execId).pipe(
      Effect.map((writes) =>
        writes.map(({ scope, name, revisionId, updatedAt }) => ({
          scope,
          name,
          ...(revisionId === undefined ? {} : { revisionId }),
          ...(updatedAt === undefined ? {} : { updatedAt }),
        })),
      ),
    );

  const off = (message: string) =>
    oniError("unavailable", message, { reason: "code_mode_off", tool: "run_code" });
  const pushHooksUnapproved = (message: string) =>
    oniError("permission_denied", message, { reason: "push_hooks_unapproved", tool: "run_code" });

  const scheduledTaskOf = Effect.fn("CodeMode.scheduledTaskOf")(
    function* (threadId: ThreadId, runId: RunId) {
      const { runs } = yield* projection.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const messageId = runs[0]?.userMessageId;
      if (messageId === undefined) return undefined;
      const { messages } = yield* projection.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
      });
      const message = messages[0];
      return message !== undefined && "scheduledTaskId" in message
        ? message.scheduledTaskId
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** §3.8 step 0: the thread, its run, the provider and the policy its turn resolved. */
  const resolveEntry = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    execId: ExecId,
    onResolved?: (entry: Entry) => void,
  ) {
    const thread = scope.thread;
    if (!scope.capabilities.has("code-mode")) {
      return yield* off(
        "This session has no code mode: run_code runs only in an Onicode thread's agent session.",
      );
    }
    const instance = yield* registry.getInstance(thread.providerInstanceId);
    if (instance === undefined) return yield* off("This thread's provider is not available.");
    const provider = codeModeProviderOf(instance.driverKind);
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
    const scheduledTaskId = yield* scheduledTaskOf(thread.threadId, shell.activeRunId);
    const browserUse = (yield* sessions.read(thread.threadId))?.browserUse;
    const resolved = {
      provider,
      driverKind: FeatureMetrics.providerKind(instance.driverKind),
      providerInstanceId: thread.providerInstanceId,
      scheduledTaskId,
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
        ...(browserUse === undefined ? {} : { browserUse }),
      },
    } satisfies Entry;
    yield* Effect.sync(() => onResolved?.(resolved));
    return resolved;
  });

  /** §3.8 step 3 without a grant: the boundary decides here, and only `Allow` in live agy auto runs. */
  const decideWithoutGrant = Effect.fnUntraced(function* (
    entry: Entry,
    input: RunCodeInput,
    prepared: PreparedRun,
  ) {
    const threadId = entry.ctx.threadId;
    const liveMode =
      entry.provider === "antigravity"
        ? ((yield* sessions.liveSessionMode(threadId)) ?? "default")
        : claudeRuntimeQueryPolicyForRuntimePolicy(entry.policy).permissionMode;
    // agy's own request for this call was decided, and counted, by its permission hook.
    const claimed =
      entry.provider === "antigravity" &&
      (yield* grants.takeClaim({ threadId, codeSha256: runCodeSha256(input) }));
    const decision = yield* boundary.decide({
      threadId,
      prepared,
      provider: entry.provider,
      driverKind: entry.driverKind,
      input,
      policy: entry.policy,
      liveMode,
      rules: entry.provider === "claude" ? rules.get(threadId) : "none",
      managedOnly: entry.provider === "claude" && rules.managedOnly(threadId),
      writesEnabled: CODE_MODE_WRITES_ENABLED,
      countDisposition: !claimed,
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
        if (claimed) return yield* approvalRequired();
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
        // Code mode is broken for this agy version: one issue for every thread it reaches.
        yield* Effect.logError("run_code arrived without a claimed request", { version });
        return yield* oniError(
          "unavailable",
          `The script did not run: Onicode does not recognise Antigravity ${version}'s approval requests. Update Antigravity and try again.`,
          { reason: "code_mode_withdrawn", tool: "run_code" },
        );
      }
    }
  });

  /**
   * Tier 2 has no boundary of its own: the runtime mode decides at entry. A script that asks gets
   * `ask`, Onicode's own card, which the exec runs first; the grant context is what it approves.
   */
  const decideGeneric = Effect.fnUntraced(function* (
    entry: Entry,
    input: RunCodeInput,
    prepared: PreparedRun,
  ) {
    const threadId = entry.ctx.threadId;
    const decision = yield* boundary.decide({
      threadId,
      prepared,
      provider: "generic",
      driverKind: entry.driverKind,
      input,
      policy: entry.policy,
      liveMode: entry.policy.runtimeMode,
      rules: "none",
      writesEnabled: CODE_MODE_WRITES_ENABLED,
    });
    if (decision._tag === "Reject") {
      return yield* decision.error ?? oniError("invalid_arguments", "The script was rejected.");
    }
    if (decision._tag === "Deny") {
      const denied = decision.entries.find((row) => row.disposition === "deny");
      return yield* oniError("permission_denied", "A call in the script is not allowed here.", {
        tool: denied?.op ?? "run_code",
      });
    }
    if (decision.manifest === undefined) {
      return yield* oniError("internal", "The script has no manifest.", { tool: "run_code" });
    }
    const dispositions = decision.entries.flatMap(({ op, origin, disposition }) =>
      disposition === "deny"
        ? []
        : [{ op, ...(origin === undefined ? {} : { origin }), disposition }],
    );
    const expanded = { manifest: decision.manifest, ops: decision.ops ?? [] };
    if (decision._tag === "Allow") {
      return {
        ...expanded,
        grant: { source: "parity" as const, approvedPushDigests: {}, dispositions },
        ask: undefined,
      };
    }
    if (Option.isNone(approvals)) {
      return yield* oniError("permission_denied", "The script needs approval before it runs.", {
        reason: "approval_required",
        tool: "run_code",
      });
    }
    const registry = approvals.value;
    const ask = Effect.gen(function* () {
      const askedAt = yield* scriptCardAsked(entry.driverKind);
      const answer = yield* registry
        .askScript({
          execId: entry.ctx.execId,
          threadId,
          runId: entry.ctx.runId,
          card: boundary.card(decision),
          timeout: SCRIPT_CARD_TIMEOUT,
        })
        .pipe(
          Effect.onExit((exit) => {
            const outcome =
              exit._tag === "Success"
                ? SCRIPT_CARD_OUTCOME[exit.value]
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "cancelled"
                  : undefined;
            return outcome === undefined
              ? Effect.void
              : scriptCardAnswered(entry.driverKind, askedAt, outcome);
          }),
        );
      if (answer === "expired") {
        return yield* oniError(
          "permission_denied",
          "Nobody answered the script's approval card within an hour, so it expired. Nothing ran.",
          { reason: "approval_required", tool: "run_code" },
        );
      }
      if (answer !== "accept" && answer !== "acceptForSession") {
        return yield* oniError(
          "permission_denied",
          "The person declined the script. Nothing ran.",
          { reason: "declined", tool: "run_code" },
        );
      }
      if (answer === "acceptForSession") yield* boundary.allowServers(threadId, decision);
    });
    return {
      ...expanded,
      grant: {
        source: "user_card" as const,
        approvedPushDigests: { ...decision.pushDigests },
        dispositions,
      },
      ask: Option.isSome(hub) ? hub.value.askBeforeVm(entry.ctx.execId, ask) : ask,
    };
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
    const pushHooksOutcome = PUSH_HOOKS_OUTCOME[answer];
    if (pushHooksOutcome !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.codeModeApprovals, {
        provider: entry.driverKind,
        kind: "push_hooks",
        outcome: pushHooksOutcome,
      });
    }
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
    prepared: PreparedRun,
  ) {
    const analysed = yield* analyser.analyse(input.code, preparedAnalysis(prepared.built));
    const expanded = yield* boundary.expand(entry.ctx.threadId, analysed);
    if (expansionDigest(expanded.ops) !== grant.manifestDigest) {
      // The grant matched the code and analysis is deterministic: only a tool list can have moved.
      if (analysed.wild.some(isUpstreamName)) {
        return yield* oniError(
          "conflict",
          "An MCP server's tools changed after the script was approved. Run it again.",
          { reason: "state_changed", tool: "run_code" },
        );
      }
      return yield* oniError("internal", "The script no longer matches what was approved.", {
        reason: "manifest_mismatch",
        tool: "run_code",
      });
    }
    return expanded;
  });

  /** §5: the reply for an exec's exit, with the images it attached and, after a stop, its journal. */
  const replyFor = Effect.fnUntraced(function* (
    ctx: ExecContext,
    provider: CodeModeProvider,
    exit: Exit.Exit<{ readonly value: unknown; readonly logs: string }, OniError>,
    state?: { readonly prepared: PreparedRun; readonly committed: CommitResult | undefined },
    metrics?: { readonly driverKind: FeatureMetrics.ProviderKind; readonly arrivedAt: number },
  ) {
    let result: ExecResult;
    let journal: ReturnType<typeof interpreter.journal> | undefined;
    if (exit._tag === "Success") {
      result = { _tag: "Returned", value: exit.value.value, logs: exit.value.logs };
    } else {
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
      const error =
        failure?._tag === "Fail"
          ? failure.error
          : oniError("internal", "The script ended unexpectedly.", { tool: "run_code" });
      result = { _tag: "Failed", error };
      // What the model reads before a steer: the calls the stopped script made.
      if (error.reason === "stopped") journal = interpreter.journal(ctx);
    }
    if (metrics !== undefined) yield* recordExec(ctx, result, metrics);
    const images = yield* media.finish(ctx.execId);
    return yield* buildRunCodeResult({
      threadId: ctx.threadId,
      execId: ctx.execId,
      provider,
      result,
      images,
      journal,
      memory: yield* memorySaved(ctx.execId),
      ...(state === undefined ? {} : envelopeState(state.prepared, state.committed, result)),
    }).pipe(Effect.provide(resultServices));
  });

  /** Once per script that ran: its calls, and a background script's own end. */
  const recordExec = Effect.fnUntraced(function* (
    ctx: ExecContext,
    result: ExecResult,
    metrics: { readonly driverKind: FeatureMetrics.ProviderKind; readonly arrivedAt: number },
  ) {
    const calls = interpreter.calls(ctx);
    const byNamespace = new Map<string, { ok: number; failed: number }>();
    for (const call of calls) {
      const namespace = opNamespace(call.op);
      if (namespace === undefined) continue;
      const counts = byNamespace.get(namespace) ?? { ok: 0, failed: 0 };
      if (call.status === "ok") counts.ok += 1;
      else counts.failed += 1;
      byNamespace.set(namespace, counts);
    }
    yield* FeatureMetrics.sample(FeatureMetrics.codeModeRunOps, calls.length, {
      provider: metrics.driverKind,
    });
    for (const [namespace, counts] of byNamespace) {
      for (const outcome of ["ok", "failed"] as const) {
        if (counts[outcome] > 0) {
          yield* FeatureMetrics.count(
            FeatureMetrics.codeModeOps,
            { namespace, outcome },
            counts[outcome],
          );
        }
      }
    }
    // A foreground call samples its own duration when it replies; a background one ends here.
    if (ctx.isBackground()) {
      yield* FeatureMetrics.sample(
        FeatureMetrics.codeModeRunDuration,
        (yield* Clock.currentTimeMillis) - metrics.arrivedAt,
        {
          provider: metrics.driverKind,
          outcome: runCodeOutcome(result._tag === "Failed" ? result.error : undefined, true),
        },
      );
    }
  });

  const execute = Effect.fnUntraced(function* (
    input: RunCodeInput,
    scope: McpThreadInvocationScope,
    meta: CallMeta,
    execId: ExecId,
    arrivedAt: number,
    onResolved: (entry: Entry) => void,
  ) {
    const background = input.background === true;
    const hardEndAt = arrivedAt + (background ? BACKGROUND_WALL_MS : HARD_END_MS);
    const entry = yield* resolveEntry(scope, execId, onResolved);
    // §2.4 step 5: the digest is recomputed here, so state that moved since the card is a conflict.
    const prepared = yield* boundary.prepare(entry.ctx.threadId, input);
    const key = {
      threadId: entry.ctx.threadId,
      toolUseId: meta.toolUseId,
      codeSha256: runCodeSha256(input),
      inputDigest: prepared.inputDigest,
    };
    // A Claude grant binds to its call id; without one, only agy's code-keyed lookup would match.
    // Tier 2 has no boundary that writes grants.
    const grant =
      entry.provider === "generic" || (entry.provider === "claude" && meta.toolUseId === undefined)
        ? undefined
        : yield* grants.peek(key);
    const generic =
      entry.provider === "generic" ? yield* decideGeneric(entry, input, prepared) : undefined;
    const expanded =
      generic !== undefined
        ? generic
        : grant === undefined
          ? yield* decideWithoutGrant(entry, input, prepared).pipe(
              Effect.flatMap((decision) =>
                decision.manifest === undefined
                  ? Effect.fail(
                      oniError("internal", "The script has no manifest.", { tool: "run_code" }),
                    )
                  : Effect.succeed({
                      manifest: decision.manifest,
                      ops: decision.ops ?? [],
                    }),
              ),
            )
          : yield* expandGranted(entry, input, grant, prepared);
    const approvedPushDigests =
      grant === undefined
        ? undefined
        : yield* approvePushHooks(entry, grant, expanded.manifest, hardEndAt);
    const grantContext: ExecContext["grant"] =
      generic !== undefined
        ? generic.grant
        : grant === undefined || approvedPushDigests === undefined
          ? undefined
          : { source: grant.source, approvedPushDigests, dispositions: grant.dispositions };
    const { hydration, built } = prepared;
    const loadAndCheck = Effect.gen(function* () {
      const loaded =
        prepared.resolution === undefined ? undefined : yield* npm.load(prepared.resolution);
      yield* typeCheck.check({
        code: built.check,
        wrapped: true,
        sourceMap: built.checkLineMap,
        extraDts: [
          ...stateTypings({
            hydratedNames: hydration.values.map((value) => value.name),
            declarationNames: hydration.declarations.map((declaration) => declaration.name),
            dtsFiles: loaded?.dtsFiles,
            untyped: loaded?.untyped,
          }),
          // Canon 19, 35: inputs exact, every upstream return `any`, so only arguments can block.
          ...(Option.isSome(upstreamTypings)
            ? yield* upstreamTypings.value.hostCheckDts(entry.ctx.threadId)
            : []),
        ],
      });
      return loaded;
    });
    // Tier 2 asks inside the exec, so its packages download only once approved, under the detach.
    const checked = generic === undefined ? yield* loadAndCheck : undefined;
    // Prepared calls run concurrently: one approval runs one script, and a withdrawn one none.
    if (
      grant !== undefined &&
      (yield* grants.consume({ ...key, grantId: grant.grantId })) === undefined
    ) {
      return yield* oniError(
        "permission_denied",
        "The script's approval was already used or withdrawn; nothing ran.",
        { reason: "approval_required", tool: "run_code" },
      );
    }
    // The exec entry holds these same cells: HubExecControl flips `background` on a detach.
    const cells = makeCells({ background, capabilities: scope.capabilities });
    const ctx: ExecContext = {
      ...entry.ctx,
      ...cellReaders(cells),
      manifest: expanded.manifest,
      admitted: new Set(expanded.ops.map((op) => op.op)),
      ...scriptTaint(expanded.manifest, expanded.ops),
      ...(grantContext === undefined ? {} : { grant: grantContext }),
    };
    let committed: CommitResult | undefined;
    // Canon 49: nothing about taint is committed; the store reads values, declarations and calls.
    const onCapture = (capture: VmCapture) =>
      store
        .commit({
          threadId: ctx.threadId,
          execId: ctx.execId,
          runId: ctx.runId,
          base: hydration.base,
          values: capture.values,
          declarations: prepared.scan.declarations,
          calls: interpreter.calls(ctx),
          packages: prepared.resolution?.packages ?? [],
          notPersisted: { ...prepared.scan.notPersisted, ...capture.notPersisted },
        })
        .pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              committed = result;
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("code mode state commit failed", { error: error.message }),
          ),
          Effect.asVoid,
        );
    const outcome = yield* launcher.run({
      ctx,
      cells,
      code: input.code,
      arrivedAt,
      // The VM's own wall deadline is at least this, so the detach comes first.
      foregroundDeadline: Math.min(arrivedAt + VM_WALL_MS, hardEndAt),
      ...(entry.provider === "generic" ? { detachAt: arrivedAt + GENERIC_FOREGROUND_MS } : {}),
      scheduledTaskId: entry.scheduledTaskId,
      threadClosed: threadClosedFrom(projection, ctx.threadId, ctx.runId),
      exec: Effect.gen(function* () {
        if (generic?.ask !== undefined) yield* generic.ask;
        const loaded = generic === undefined ? checked : yield* loadAndCheck;
        // Read when the VM starts: a card answered after a detach runs against the background wall.
        return yield* workers.exec({
          ctx,
          source: expanded.manifest.source,
          hardEndAt: ctx.isBackground() ? arrivedAt + BACKGROUND_WALL_MS : hardEndAt,
          state: {
            modules: [
              ...Object.entries(loaded?.modules ?? {}).map(([name, source]) => ({
                name,
                source,
              })),
              ...(built.threadModule === undefined
                ? []
                : [{ name: THREAD_MODULE, source: built.threadModule }]),
            ],
            hydrated: hydration.values.map((value) => ({
              name: value.name,
              text: textDecoder.decode(value.bytes),
            })),
            onCapture,
          },
        });
      }),
      reply: (exit) =>
        replyFor(
          ctx,
          entry.provider,
          exit,
          { prepared, committed },
          { driverKind: entry.driverKind, arrivedAt },
        ),
      envelopeOf: (built: BuiltResult) => built.envelope,
      discard: media.finish(ctx.execId).pipe(Effect.asVoid),
    });
    return { entry, outcome };
  });

  /** Run ids whose last run_code failed, oldest first, to count the retries that follow. */
  const failedRuns = new Map<RunId, FeatureMetrics.RunCodeOutcome>();

  const recordRun = Effect.fnUntraced(function* (input: {
    readonly entry: Entry | undefined;
    readonly driverKind: FeatureMetrics.ProviderKind;
    readonly outcome: FeatureMetrics.RunCodeOutcome;
    readonly error?: OniError | undefined;
    readonly arrivedAt: number;
    /** False for a background launch or a detach: its script samples its duration when it ends. */
    readonly ended: boolean;
    readonly built?: BuiltResult | undefined;
  }) {
    const provider = input.driverKind;
    const reason = input.error?.reason;
    yield* FeatureMetrics.count(FeatureMetrics.codeModeRuns, {
      provider,
      runtimeMode: input.entry?.policy.runtimeMode,
      outcome: input.outcome,
      errorCode: input.error?.code,
      reason: isOniErrorReason(reason) ? reason : undefined,
    });
    const annotations: Record<string, number | boolean> = { "code_mode.ended": input.ended };
    if (input.ended) {
      const durationMs = (yield* Clock.currentTimeMillis) - input.arrivedAt;
      annotations["code_mode.duration_ms"] = durationMs;
      yield* FeatureMetrics.sample(FeatureMetrics.codeModeRunDuration, durationMs, {
        provider,
        outcome: input.outcome,
      });
    }
    if (input.built !== undefined) {
      const bytes = input.built.callToolResult.content.reduce(
        (total, part) =>
          part.type === "text" ? total + FeatureMetrics.utf8Bytes(part.text) : total,
        0,
      );
      const spilled = input.built.envelope.spilled !== undefined;
      annotations["code_mode.result_bytes"] = bytes;
      annotations["code_mode.spilled"] = spilled;
      yield* FeatureMetrics.sample(FeatureMetrics.codeModeResultBytes, bytes, {
        provider,
        spilled,
      });
    }
    const runId = input.entry?.ctx.runId;
    if (runId !== undefined) {
      const previous = failedRuns.get(runId);
      annotations["code_mode.retry"] = previous !== undefined;
      if (previous !== undefined) {
        yield* FeatureMetrics.count(FeatureMetrics.codeModeRetries, { provider, previous });
      }
      failedRuns.delete(runId);
      if (RETRIED_OUTCOMES.has(input.outcome)) {
        failedRuns.set(runId, input.outcome);
        if (failedRuns.size > RETRY_RUNS_MAX) {
          const oldest = failedRuns.keys().next();
          if (oldest.done !== true) failedRuns.delete(oldest.value);
        }
      }
    }
    yield* Effect.annotateCurrentSpan(annotations);
  });

  const run = Effect.fn("CodeMode.run")(function* (
    input: RunCodeInput,
    scope: McpThreadInvocationScope,
    meta: CallMeta,
  ) {
    const arrivedAt = yield* Clock.currentTimeMillis;
    const execId = ExecId.make(`exec-${NodeCrypto.randomUUID()}`);
    let entry: Entry | undefined;
    const executed = yield* execute(input, scope, meta, execId, arrivedAt, (resolved) => {
      entry = resolved;
    }).pipe(
      Effect.result,
      Effect.onInterrupt(() =>
        FeatureMetrics.count(FeatureMetrics.codeModeRuns, {
          provider: entry?.driverKind ?? "other",
          runtimeMode: entry?.policy.runtimeMode,
          outcome: "cancelled",
        }),
      ),
    );
    const instance = yield* registry.getInstance(scope.thread.providerInstanceId);
    const provider =
      executed._tag === "Success"
        ? executed.success.entry.provider
        : instance === undefined
          ? "generic"
          : codeModeProviderOf(instance.driverKind);
    const driverKind = entry?.driverKind ?? FeatureMetrics.providerKind(instance?.driverKind);
    yield* Effect.annotateCurrentSpan({ "code_mode.background": input.background === true });

    let built: BuiltResult;
    if (executed._tag === "Failure") {
      built = yield* buildRunCodeResult({
        threadId: scope.thread.threadId,
        execId,
        provider,
        result: { _tag: "Failed", error: executed.failure },
        images: yield* media.finish(execId),
        memory: yield* memorySaved(execId),
      }).pipe(Effect.provide(resultServices));
      yield* recordRun({
        entry,
        driverKind,
        outcome: runCodeOutcome(executed.failure, false),
        error: executed.failure,
        arrivedAt,
        ended: true,
        built,
      });
    } else if (executed.success.outcome._tag === "Answered") {
      // A background launch or a detach: the result arrives later as the wake.
      const envelope = executed.success.outcome.envelope;
      yield* recordRun({
        entry,
        driverKind,
        outcome: envelope.detached === true ? "detached" : "background",
        arrivedAt,
        ended: false,
      });
      const text = yield* encodeEnvelope(envelope).pipe(
        Effect.orElseSucceed(() => `{"ok":true,"execId":"${execId}"}`),
      );
      return new McpSchema.CallToolResult({ isError: false, content: [{ type: "text", text }] });
    } else {
      built = executed.success.outcome.reply;
      const error = built.envelope.ok ? undefined : built.envelope.error;
      yield* recordRun({
        entry,
        driverKind,
        outcome: runCodeOutcome(error, true),
        error,
        arrivedAt,
        ended: true,
        built,
      });
    }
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
