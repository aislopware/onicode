// oxlint-disable effecttsgo/node-builtin-import -- exec ids are random UUIDs.
import * as NodeCrypto from "node:crypto";

import {
  ExecId,
  oniError,
  type OniError,
  OniErrorReason,
  type ProviderInstanceId,
  RunCodeEnvelope,
  type RunCodeImage,
  type RunCodeInput,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import { mergeProviderInstanceEnvironment } from "@onicode/provider-core/server/instanceEnvironment";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import { childProcessEnv } from "@onicode/shared/childProcessEnv";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpSchema } from "effect/ai";

import { MemoryService } from "../memory/MemoryService.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { backgroundSubagentRunId } from "../mcp/threadAccess.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { isReadOnlySandbox, scriptCard } from "./CodeModeBoundary.ts";
import {
  type CodeModeProvider,
  cellReaders,
  type ExecContext,
  makeCells,
} from "./CodeModeContext.ts";
import { CodeModeEffects } from "./CodeModeEffects.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import { CodeModeInterpreter } from "./CodeModeInterpreter.ts";
import { CodeModeLiveProgress } from "./CodeModeLiveProgress.ts";
import { CodeModeMcpApps } from "./CodeModeMcpApps.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import {
  buildAnsweredResult,
  type BuiltResult,
  buildRunCodeResult,
  type ExecResult,
} from "./codeModeResult.ts";
import {
  BACKGROUND_WALL_MS,
  CodeModeRunner,
  FOREGROUND_WALL_MS,
  type RunOutcome,
} from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { CodeModeStateStore } from "./CodeModeStateStore.ts";
import { isUpstreamName } from "./upstream/upstreamOps.ts";
import { HubApprovalRegistry, type ScriptCardAnswer } from "./HubApprovalRegistry.ts";
import { scriptCardAnswered, scriptCardAsked } from "./scriptCardMetrics.ts";
import { HubExecControl, threadClosedFrom } from "./HubExecControl.ts";
import {
  codeModeSummarySourceKind,
  shortCodeHash,
  summarizeRunCodeInput,
} from "./scriptSummary.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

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

const SCRIPT_CARD_OUTCOME = {
  accept: "approved",
  acceptForSession: "approved_session",
  acceptAlways: "approved_session",
  decline: "declined",
  cancel: "cancelled",
  expired: "expired",
} as const satisfies Record<ScriptCardAnswer, string>;

const TIMEOUT_REASONS: ReadonlySet<string> = new Set(["exec_deadline"]);
/** Outcomes a following run_code in the same turn counts as a retry of. */
const RETRIED_OUTCOMES: ReadonlySet<FeatureMetrics.RunCodeOutcome> = new Set([
  "script_error",
  "compile_error",
  "timeout",
  "denied",
  "failed",
]);
/** Runs remembered for retry counting; the oldest is forgotten past this. */
const RETRY_RUNS_MAX = 256;

/** `ran`: the error came from the script's own run, not from the checks before it. */
const runCodeOutcome = (
  error: Pick<OniError, "code" | "reason" | "tool"> | undefined,
  ran: boolean,
): FeatureMetrics.RunCodeOutcome => {
  if (error === undefined) return "ok";
  const reason = error.reason ?? "";
  if (reason === "stopped") return "cancelled";
  if (reason === "declined") return "declined";
  if (reason === "approval_required") return "approval_required";
  if (reason === "compile_error") return "compile_error";
  if (TIMEOUT_REASONS.has(reason)) return "timeout";
  if (error.code === "permission_denied") return "denied";
  if (error.code === "internal" && reason !== "script_threw" && reason !== "script_exited")
    return "failed";
  // Onicode's side of the run: no Bun to run it, or no checkout to run it in.
  if (reason === "runtime_unavailable") return "failed";
  if (error.code === "not_found" && error.tool === "run_code") return "failed";
  return ran ? "script_error" : "failed";
};

const isOniErrorReason = Schema.is(OniErrorReason);

const UI_ROOTS: ReadonlySet<string> = new Set(UI_SURFACES.map((surface) => surface.root));

/** The `code_mode.op` namespace: `oni.<namespace>`, a UI surface's root, or `mcp`. */
const opNamespace = (op: string): string | undefined => {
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
  readonly ctx: Omit<ExecContext, "isBackground" | "capabilities">;
  /** From the message that started the run: one live background exec per scheduled task. */
  readonly scheduledTaskId: string | undefined;
  readonly policy: ExecContext["policy"];
  /** The run has settled; a background subagent of the provider still works under it. */
  readonly afterTurn: boolean;
}

const make = Effect.gen(function* () {
  const projection = yield* ProjectionStoreV2;
  const registry = yield* ProviderInstanceRegistry;
  const runtimePolicy = yield* RuntimePolicyV2;
  const sessions = yield* McpProviderSessions;
  const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
  const runner = yield* CodeModeRunner;
  const interpreter = yield* CodeModeInterpreter;
  const resultServices = yield* Effect.context<
    CodeModeMedia.CodeModeMedia | CodeModeSpills.CodeModeSpills
  >();
  const media = yield* CodeModeMedia.CodeModeMedia;
  const mcpApps = yield* CodeModeMcpApps;
  const effects = yield* Effect.serviceOption(CodeModeEffects);
  const memory = yield* MemoryService;
  const journal = yield* CodeModeStateStore;
  const approvals = yield* Effect.serviceOption(HubApprovalRegistry);
  const hub = yield* Effect.serviceOption(HubExecControl);
  const liveProgress = yield* Effect.serviceOption(CodeModeLiveProgress);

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
    // A background subagent outlives its turn and works on under the settled run, as with
    // Onicode's direct tools.
    const runId =
      shell === null
        ? undefined
        : (shell.activeRunId ?? backgroundSubagentRunId(shell, thread.providerInstanceId));
    if (shell === null || runId === undefined) return yield* stopped;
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
    const cwd = policy.cwd ?? "";
    if (cwd === "") {
      return yield* oniError("unavailable", "The thread has no working directory to run in.", {
        tool: "run_code",
      });
    }
    // §2.5: what the provider's own shell sees, minus Onicode's keys, plus the thread for previews.
    const env = {
      ...childProcessEnv(
        yield* mergeProviderInstanceEnvironment(
          instance.environment,
          yield* HostProcess.Environment,
        ),
      ),
      [AGENT_THREAD_ENV]: thread.threadId,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    };
    const scheduledTaskId = yield* scheduledTaskOf(thread.threadId, runId);
    const browserUse = (yield* sessions.read(thread.threadId))?.browserUse;
    const resolved = {
      provider,
      driverKind: FeatureMetrics.providerKind(instance.driverKind),
      providerInstanceId: thread.providerInstanceId,
      scheduledTaskId,
      policy,
      afterTurn: shell.activeRunId === null,
      ctx: {
        execId,
        threadId: thread.threadId,
        runId,
        provider,
        cwd,
        extraRoots: policy.workspace?.extraRoots ?? [],
        policy,
        env,
        scope,
        ...(browserUse === undefined ? {} : { browserUse }),
      },
    } satisfies Entry;
    yield* Effect.sync(() => onResolved?.(resolved));
    return resolved;
  });

  /**
   * Spec §3.3, tier 2: Onicode's runtime mode decides the whole script at entry. A script that
   * asks gets Onicode's own card, which the exec shows first; `undefined` runs it at once.
   */
  const decideGeneric = Effect.fnUntraced(function* (entry: Entry, input: RunCodeInput) {
    const { policy } = entry;
    if (isReadOnlySandbox(policy.sandboxPolicy)) {
      return yield* oniError("permission_denied", "Scripts can't run in a read-only sandbox.", {
        tool: "run_code",
      });
    }
    const runs =
      policy.interactionMode !== "plan" &&
      (policy.runtimeMode === "full-access" || policy.runtimeMode === "auto");
    if (runs) return undefined;
    const approvalRequired = (message: string) =>
      oniError("permission_denied", message, { reason: "approval_required", tool: "run_code" });
    if (policy.approvalPolicy === "never" || Option.isNone(approvals)) {
      return yield* approvalRequired(
        "The script needs approval, and this thread runs without asking.",
      );
    }
    const registry = approvals.value;
    const threadId = entry.ctx.threadId;
    const ask = Effect.gen(function* () {
      const askedAt = yield* scriptCardAsked(entry.driverKind);
      const answer = yield* registry
        .askScript({
          execId: entry.ctx.execId,
          threadId,
          runId: entry.ctx.runId,
          card: scriptCard({ script: input.code, background: input.background }),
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
        return yield* approvalRequired(
          "Nobody answered the script's approval card within an hour, so it expired. Nothing ran.",
        );
      }
      if (answer !== "accept" && answer !== "acceptForSession") {
        return yield* oniError(
          "permission_denied",
          "The person declined the script. Nothing ran.",
          { reason: "declined", tool: "run_code" },
        );
      }
    });
    return Option.isSome(hub) ? hub.value.waitingOnUser(entry.ctx.execId, ask) : ask;
  });

  /** §5: the reply for an exec's exit, with the images it attached and, on a failure, its calls. */
  const replyFor = Effect.fnUntraced(function* (
    ctx: ExecContext,
    provider: CodeModeProvider,
    exit: Exit.Exit<RunOutcome, OniError>,
    startedAt: number | undefined,
    metrics?: { readonly driverKind: FeatureMetrics.ProviderKind; readonly arrivedAt: number },
  ) {
    let result: ExecResult;
    let journal: ReturnType<typeof interpreter.journal> | undefined;
    if (exit._tag === "Success") {
      result = { _tag: "Returned", outcome: exit.value };
    } else {
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
      const error =
        failure?._tag === "Fail"
          ? failure.error
          : oniError("internal", "The script ended unexpectedly.", { tool: "run_code" });
      result = {
        _tag: "Failed",
        error,
        ...(startedAt === undefined
          ? {}
          : { durationMs: (yield* Clock.currentTimeMillis) - startedAt }),
      };
      // What the model reads of a failed or stopped script: the calls it made before it ended.
      const calls = interpreter.journal(ctx);
      if (calls.rows.length > 0) journal = calls;
    }
    if (metrics !== undefined) yield* recordExec(ctx, result, metrics);
    const images = yield* media.finish(ctx.execId);
    const savedMemory = yield* memorySaved(ctx.execId);
    const mcpApp = yield* mcpApps.finish(ctx.execId);
    const hasOtherOutput =
      images.length > 0 ||
      savedMemory.length > 0 ||
      mcpApp !== undefined ||
      (result._tag === "Returned" &&
        (result.outcome.log.text.trim().length > 0 || result.outcome.value !== undefined));
    const execEffects = Option.isSome(effects)
      ? yield* effects.value.finish(ctx.execId, { hasOtherOutput })
      : undefined;
    return yield* buildRunCodeResult({
      threadId: ctx.threadId,
      execId: ctx.execId,
      provider,
      result,
      images,
      journal,
      memory: savedMemory,
      mcpApp,
      effects: execEffects,
    }).pipe(Effect.provide(resultServices));
  });

  /** Keeps the exec's calls for `oni.exec.calls` and `oni.exec.callResult`, however it ended. */
  const recordJournal = (ctx: ExecContext) =>
    Effect.suspend(() => {
      const calls = interpreter.calls(ctx);
      if (calls.length === 0) return Effect.void;
      return journal.record({
        threadId: ctx.threadId,
        execId: ctx.execId,
        runId: ctx.runId,
        calls,
      });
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
    if (result._tag === "Failed" && result.error.reason === "script_threw") {
      const errorData =
        result.error.data !== null && typeof result.error.data === "object"
          ? (result.error.data as Readonly<Record<string, unknown>>)
          : undefined;
      if (FeatureMetrics.isJsonDiagnosisKind(errorData?.diagnosis)) {
        yield* FeatureMetrics.count(FeatureMetrics.codeModeJsonParseErrors, {
          provider: metrics.driverKind,
          diagnosis: errorData.diagnosis,
        });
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
    const entry = yield* resolveEntry(scope, execId, onResolved);
    // A background exec needs an item on an active run.
    if (background && entry.afterTurn) {
      return yield* oniError(
        "unavailable",
        "The turn that started this subagent has ended, so its scripts run in the foreground only.",
        { tool: "run_code" },
      );
    }
    // Claude and agy judged the script as they judge a shell command before it reached here.
    const ask = entry.provider === "generic" ? yield* decideGeneric(entry, input) : undefined;
    // The exec entry holds these same cells: HubExecControl flips `background` on a detach.
    const cells = makeCells({ background, capabilities: scope.capabilities });
    const ctx: ExecContext = {
      ...entry.ctx,
      ...(meta.toolUseId === undefined ? {} : { toolUseId: meta.toolUseId }),
      codeHash: shortCodeHash(input.code),
      ...cellReaders(cells),
    };
    let startedAt: number | undefined;
    const outcome = yield* launcher.run({
      ctx,
      cells,
      code: input.code,
      ...(input.title === undefined ? {} : { title: input.title }),
      arrivedAt,
      // The runner's own wall deadline is at least this, so the detach comes first.
      foregroundDeadline: arrivedAt + FOREGROUND_WALL_MS,
      ...(entry.provider === "generic" ? { detachAt: arrivedAt + GENERIC_FOREGROUND_MS } : {}),
      scheduledTaskId: entry.scheduledTaskId,
      threadClosed: threadClosedFrom(projection, ctx.threadId, ctx.runId, entry.providerInstanceId),
      exec: Effect.gen(function* () {
        if (ask !== undefined) yield* ask;
        startedAt = yield* Clock.currentTimeMillis;
        // The runner caps a foreground script at an hour from its start; this ends a detached one.
        return yield* runner
          .exec({ ctx, source: input.code, hardEndAt: arrivedAt + BACKGROUND_WALL_MS })
          .pipe(
            Effect.ensuring(recordJournal(ctx)),
            Effect.ensuring(
              Option.isSome(liveProgress)
                ? liveProgress.value.clear(ctx.threadId, ctx.execId)
                : Effect.void,
            ),
          );
      }),
      reply: (exit) =>
        replyFor(ctx, entry.provider, exit, startedAt, {
          driverKind: entry.driverKind,
          arrivedAt,
        }),
      envelopeOf: (built: BuiltResult) => built.envelope,
      discard: media
        .finish(ctx.execId)
        .pipe(
          Effect.andThen(mcpApps.discard(ctx.execId)),
          Effect.andThen(Option.isSome(effects) ? effects.value.discard(ctx.execId) : Effect.void),
          Effect.asVoid,
        ),
    });
    // A tier-2 detach or background launch can answer while its card is unanswered: nothing
    // has run yet.
    if (outcome._tag === "Answered" && ask !== undefined && startedAt === undefined) {
      return {
        entry,
        outcome: { ...outcome, envelope: { ...outcome.envelope, awaitingApproval: true as const } },
      };
    }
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
      const spilled = input.built.cut;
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

  /**
   * The envelope the adapter puts on the call's turn item, whatever the provider kept of the
   * result: without the text its content holds, with every image, inline ones with their data.
   */
  const recordForItem = Effect.fnUntraced(function* (
    thread: McpThreadInvocationScope["thread"],
    meta: CallMeta,
    provider: CodeModeProvider,
    execId: ExecId,
    encoded: typeof RunCodeEnvelope.Encoded,
    images: ReadonlyArray<RunCodeImage>,
  ) {
    // Only Claude's adapter (by tool use) and the ACP adapter take these back out; for other
    // providers a kept envelope, with its inline images, would only hold memory.
    const byToolUse = provider === "claude" && meta.toolUseId !== undefined;
    if (!byToolUse && !(yield* sessions.areToolResultImagesRecovered(thread.providerInstanceId))) {
      return;
    }
    const { text: _text, images: _images, ...rest } = encoded;
    yield* sessions.recordRunCodeResult(
      thread.threadId,
      byToolUse ? { toolUseId: meta.toolUseId! } : { execId },
      images.length === 0 ? rest : { ...rest, images },
    );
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
    const summarySource = codeModeSummarySourceKind(summarizeRunCodeInput(input));
    yield* FeatureMetrics.count(FeatureMetrics.codeModeSummarySource, {
      provider: driverKind,
      source: summarySource,
    });
    yield* Effect.annotateCurrentSpan({
      "code_mode.background": input.background === true,
      "code_mode.summary_source": summarySource,
    });

    let built: BuiltResult;
    if (executed._tag === "Failure") {
      const failedImages = yield* media.finish(execId);
      const failedMemory = yield* memorySaved(execId);
      const failedMcpApp = yield* mcpApps.finish(execId);
      const failedEffects = Option.isSome(effects)
        ? yield* effects.value.finish(execId, { hasOtherOutput: true })
        : undefined;
      built = yield* buildRunCodeResult({
        threadId: scope.thread.threadId,
        execId,
        provider,
        result: { _tag: "Failed", error: executed.failure },
        images: failedImages,
        memory: failedMemory,
        mcpApp: failedMcpApp,
        effects: failedEffects,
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
      const answered = yield* buildAnsweredResult(envelope);
      yield* recordForItem(scope.thread, meta, provider, execId, answered.encoded, []);
      return answered.callToolResult;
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
    yield* recordForItem(scope.thread, meta, provider, execId, built.encoded, built.images);
    return built.callToolResult;
  });

  return CodeModeService.of({ run });
});

export const layer = Layer.effect(CodeModeService, make);
