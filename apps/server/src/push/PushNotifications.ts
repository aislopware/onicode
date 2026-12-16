// oxlint-disable-next-line effecttsgo/node-builtin-import -- An alert's id is one synchronous hash.
import * as NodeCrypto from "node:crypto";

import {
  type ApplicationProjectMetaUpdatedEvent,
  type ApplicationStoredEvent,
  type AuthSessionId,
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  type PushDevice,
  type PushDeviceId,
  type PushActivityRelayRequest,
  PushRelayedThread,
  type PushGrant,
  type PushRegisterDeviceRequest,
  type PushRegistrationInfo,
  type PushTestResult,
  type ThreadId,
} from "@onicode/contracts";
import {
  type PushActivityState,
  type PushMessage,
  type PushNotification,
} from "@onicode/contracts/pushGateway";
import {
  type AgentAwarenessState,
  type ChildThreadRequest,
  childThreadRequestDetail,
  formatUsageLimitFailureDetail,
  formatUsageLimitFailureHeadline,
  projectThreadAwarenessV2,
  turnItemCanChangeUserWait,
} from "@onicode/shared/agentAwareness";
import { findPoolForInstance, resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { makeDrainableWorker } from "@onicode/shared/DrainableWorker";
import {
  turnItemUpdateCanEndBackgroundWork,
  turnItemUpdateCanStartBackgroundWork,
} from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import {
  PUSH_ACTIVITY_KEEPALIVE_MS,
  PUSH_ACTIVITY_KEEPALIVE_RETRY_MS,
  PUSH_ANDROID_ACTIVITY_KEEPALIVE_MS,
  PUSH_TERMINAL_ALERT_FRESH_MS,
  PUSH_TERMINAL_DISPLAY_MS,
  pushActivityIdentity,
  pushActivityCounts,
  pushActivityShownStates,
  pushActivityState,
  pushAlertAllowed,
  type PushAlertKind,
  pushAlertKind,
  pushNotificationForState,
} from "@onicode/shared/pushActivity";
import { routineSpan } from "@onicode/shared/routineSpan";
import { graphemeFloor } from "@onicode/shared/String";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { builtInPushGatewayUrls } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderPoolRouter from "../provider/ProviderPoolRouter.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { TOOL_PERMISSION_DENIED_CODE } from "../provider/poolFailureClassifier.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PushActivityRelay from "../peer/PushActivityRelay.ts";
import { forkParked } from "../serverActivation.ts";
import * as PushDevices from "./PushDevices.ts";
import * as PushGatewayClient from "./PushGatewayClient.ts";
import * as PushSigningKey from "./PushSigningKey.ts";

// A run can end moments before its continuation starts; wait before calling it finished.
const CONFIRM_DELAY_MS = 5_000;
// Lets a watching client emit `thread.visit-recorded` so a phone does not buzz for a failure in view.
const FAILED_CONFIRM_DELAY_MS = 2_000;
// Holds an Auto pool thread smoothly in its prior live state while UsageLimitRecoveryWorker
// dispatches automatic account failover or arms auto-resume (mirrors pendingCrashContinuation).
const POOL_FAILOVER_HOLD_MS = 6_000;
// iOS ends a Live Activity eight hours after it starts, whatever its work is doing. A start may
// take the gateway's five minutes to reach the phone, and a replacement that arrived before the
// old card ended would make two live ones.
const LIVE_ACTIVITY_LIFETIME_MS = 8 * 60 * 60_000 + 5 * 60_000;
// An environment that shows its agents on another's card resends them this often while it has
// any, and they leave that card once it has been silent for longer than the lease.
const RELAY_REFRESH_MS = 4 * 60_000;
const RELAY_RETRY_BASE_MS = 15_000;
const RELAY_LEASE_MS = 10 * 60_000;
const RELAY_MAX_DEVICES = 32;
const RELAY_MAX_THREADS = 200;
const isRelayedThread = Schema.is(PushRelayedThread);

const fitRelayText = (value: string, maxLength: number): string =>
  value.length <= maxLength ? value : `${value.slice(0, graphemeFloor(value, maxLength - 1))}…`;

function toRelayedThread(state: AgentAwarenessState): PushRelayedThread | null {
  const candidate = {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: fitRelayText(state.projectTitle, 512),
    threadTitle: fitRelayText(state.threadTitle, 512),
    phase: state.phase,
    headline: fitRelayText(state.headline, 512),
    ...(state.detail === undefined ? {} : { detail: fitRelayText(state.detail, 2048) }),
    modelTitle: fitRelayText(state.modelTitle, 512),
    updatedAt: state.updatedAt.slice(0, 40),
    deepLink: state.deepLink,
  };
  return isRelayedThread(candidate) ? candidate : null;
}

export class PushGatewayNotAllowedError extends Schema.TaggedError<PushGatewayNotAllowedError>()(
  "PushGatewayNotAllowedError",
  { gatewayUrl: Schema.String },
) {
  override get message(): string {
    return `This environment does not deliver through the push gateway ${this.gatewayUrl}.`;
  }
}

export class PushDeviceNotFoundError extends Schema.TaggedError<PushDeviceNotFoundError>()(
  "PushDeviceNotFoundError",
  { deviceId: Schema.String },
) {
  override get message(): string {
    return `No push device ${this.deviceId} is registered with this environment.`;
  }
}

export class PushDeviceNotOwnedError extends Schema.TaggedError<PushDeviceNotOwnedError>()(
  "PushDeviceNotOwnedError",
  { deviceId: Schema.String },
) {
  override get message(): string {
    return `Push device ${this.deviceId} was registered by another session.`;
  }
}

/** Who is asking, and what they may do with devices other sessions registered. */
export interface PushDeviceCaller {
  readonly sessionId: AuthSessionId;
  readonly seesAllDevices: boolean;
  readonly managesAllDevices: boolean;
}

export class PushNotifications extends Context.Service<
  PushNotifications,
  {
    readonly registrationInfo: PushRegistrationInfo;
    /** Whether a registered phone is alerted when a thread waits on the person. */
    readonly alertsOnInput: Effect.Effect<boolean, PushDevices.PushDevicesError>;
    readonly listDevices: (
      caller: PushDeviceCaller,
    ) => Effect.Effect<ReadonlyArray<PushDevice>, PushDevices.PushDevicesError>;
    readonly registerDevice: (input: {
      readonly caller: PushDeviceCaller;
      readonly deviceId: PushDeviceId;
      readonly request: PushRegisterDeviceRequest;
    }) => Effect.Effect<
      void,
      PushGatewayNotAllowedError | PushDeviceNotOwnedError | PushDevices.PushDevicesError
    >;
    readonly registerLiveActivity: (input: {
      readonly caller: PushDeviceCaller;
      readonly deviceId: PushDeviceId;
      readonly grant: PushGrant;
    }) => Effect.Effect<
      void,
      PushDeviceNotFoundError | PushDeviceNotOwnedError | PushDevices.PushDevicesError
    >;
    readonly unregisterDevice: (input: {
      readonly deviceId: PushDeviceId;
      readonly caller: PushDeviceCaller;
    }) => Effect.Effect<void, PushDeviceNotOwnedError | PushDevices.PushDevicesError>;
    readonly sendTest: (input: {
      readonly deviceId: PushDeviceId;
      readonly caller: PushDeviceCaller;
    }) => Effect.Effect<
      PushTestResult,
      PushDeviceNotFoundError | PushDeviceNotOwnedError | PushDevices.PushDevicesError
    >;
    /**
     * Shows a linked environment's agents on this environment's card, for the devices that chose
     * it. Returns those devices. `sender` keeps one linked environment's threads apart.
     */
    readonly acceptRelay: (input: {
      readonly sender: AuthSessionId;
      readonly request: PushActivityRelayRequest;
    }) => Effect.Effect<ReadonlyArray<PushDeviceId>, PushDevices.PushDevicesError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Resolves once every queued change has been delivered or given up on. */
    readonly drain: Effect.Effect<void>;
  }
>()("onicode/push/PushNotifications") {}

const TRACKED_EVENTS: ReadonlySet<string> = new Set([
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.metadata-updated",
  "thread.pinned",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "runtime-request.updated",
  "subagent.updated",
  "provider-thread.updated",
] satisfies ReadonlyArray<OrchestrationV2DomainEvent["type"]>);

const isProjectRenameEvent = (
  stored: ApplicationStoredEvent,
): stored is ApplicationProjectMetaUpdatedEvent =>
  !("event" in stored) &&
  stored.type === "project.meta-updated" &&
  stored.payload.title !== undefined;

const PROJECT_STREAM_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

/** The origin a gateway is addressed by, or null for a URL no delivery may go to. */
export function pushGatewayOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.origin;
}

const isTerminal = (phase: AgentAwarenessState["phase"]) =>
  phase === "completed" || phase === "failed";
const isLive = (state: AgentAwarenessState | undefined) =>
  state !== undefined && !isTerminal(state.phase);
const isExpiredTerminal = (state: AgentAwarenessState, now: number) =>
  isTerminal(state.phase) && now - Date.parse(state.updatedAt) > PUSH_TERMINAL_DISPLAY_MS;
const isStaleTerminal = (thread: AgentAwarenessThread, state: AgentAwarenessState, now: number) =>
  isExpiredTerminal(state, now) ||
  (isTerminal(state.phase) &&
    thread.latestRunCompletedAt != null &&
    now - DateTime.toEpochMillis(thread.latestRunCompletedAt) > PUSH_TERMINAL_DISPLAY_MS);
const terminalAlertKey = (thread: AgentAwarenessThread | undefined, state: AgentAwarenessState) =>
  state.latestRunId ??
  (thread?.latestRunCompletedAt != null
    ? String(DateTime.toEpochMillis(thread.latestRunCompletedAt))
    : state.updatedAt);

// Checked at both current time (so snoozing a completed thread hides it immediately) and
// completion time (so a completion processed after the wake stays silent too).
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: AgentAwarenessState,
  now: number,
): boolean {
  if (state.phase !== "completed") return false;
  if (isSnoozed(thread, now)) return true;
  if (thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

/** What a phone shows for one thread. */
const shownAs = (state: AgentAwarenessState | undefined | null) =>
  state == null || state.seen
    ? null
    : [
        state.phase,
        state.threadTitle,
        state.projectTitle,
        state.modelTitle,
        isTerminal(state.phase) ? (state.latestRunId ?? state.updatedAt) : "",
      ].join("\n");

type Work =
  | { readonly _tag: "thread"; readonly threadId: ThreadId }
  /** Re-project tracked threads of a renamed project so phone activities update `projectTitle`. */
  | { readonly _tag: "project"; readonly projectId: ProjectId }
  /** Re-project every tracked thread after the project-event stream (re)subscribes past a gap. */
  | { readonly _tag: "refreshProjects" }
  /** Re-seed every tracked thread after the domain-event stream recovers from an error. */
  | { readonly _tag: "reseed" }
  /**
   * Bring devices up to date, resending to `deviceId` even what it was already sent.
   * `noCard` when that device just registered showing no card of this environment.
   */
  | { readonly _tag: "sync"; readonly deviceId?: PushDeviceId; readonly noCard?: boolean }
  /** Save a device's Live Activity update grant in worker order so a prior sync cannot wipe it. */
  | {
      readonly _tag: "registerLiveActivity";
      readonly deviceId: PushDeviceId;
      readonly grant: PushGrant;
    }
  /** Apply a peer environment's relayed activity update inside the worker queue. */
  | {
      readonly _tag: "relay";
      readonly sender: AuthSessionId;
      readonly environments: ReadonlySet<EnvironmentId>;
      readonly entry: Relayed | null;
    }
  /** Publish again because time passed, not because a thread changed. */
  | { readonly _tag: "refresh" }
  /** Take the activity off a device that was just removed. */
  | { readonly _tag: "end"; readonly device: PushDevices.PushDeviceRecord };

interface Alert {
  readonly kind: PushAlertKind;
  readonly notification: PushNotification;
}

interface Activity {
  readonly state: PushActivityState | null;
  readonly expiresAt: number | undefined;
  readonly identity: string;
  readonly counts: string;
}

const NO_ACTIVITY: Activity = {
  state: null,
  expiresAt: undefined,
  identity: pushActivityIdentity(null),
  counts: pushActivityCounts(null),
};

/** The environment whose card shows this device every linked environment's agents, if one. */
const hubOf = (device: PushDevices.PushDeviceRecord) =>
  device.preferences.activity ? device.preferences.activityHub : undefined;

/** A linked environment whose card some devices here chose. */
interface Hub {
  /** The devices it shows this environment's threads for; null until it first answers. */
  covered: ReadonlySet<PushDeviceId> | null;
  /** What the hub last accepted, without what moves on every step. */
  sent: string;
  sentAt: number;
  /** What the latest attempt tried to send, so a changed state bypasses failure backoff. */
  attemptedSent: string;
  /** Whether the hub may currently hold non-empty threads from this environment. */
  holdingThreads: boolean;
  retryAt: number | undefined;
  retryAttempts: number;
  inFlight: boolean;
  /** Something changed while a report was on its way. */
  again: boolean;
}

/** A linked environment's threads this environment's card shows. */
interface Relayed {
  readonly label: string;
  readonly environments: ReadonlySet<EnvironmentId>;
  readonly threads: ReadonlyArray<AgentAwarenessState>;
  readonly devices: ReadonlySet<PushDeviceId>;
  /** Strictly increasing receipt order so later relays supersede older sessions even within 1 ms. */
  readonly seq: number;
  readonly expiresAt: number;
}

/** What a hub was sent, without what moves on every step of a working thread. */
const relayKey = (
  label: string,
  deviceIds: ReadonlyArray<PushDeviceId>,
  threads: ReadonlyArray<AgentAwarenessState>,
) =>
  JSON.stringify({
    label,
    deviceIds,
    threads: threads.map((thread) => (isLive(thread) ? { ...thread, updatedAt: "" } : thread)),
  });

const sameDevices = (a: ReadonlySet<PushDeviceId>, b: ReadonlySet<PushDeviceId>) =>
  a.size === b.size && [...a].every((deviceId) => b.has(deviceId));

const make = Effect.gen(function* () {
  const devices = yield* PushDevices.PushDevices;
  const gateway = yield* PushGatewayClient.PushGatewayClient;
  const signingKey = yield* PushSigningKey.PushSigningKey;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const relay = yield* PushActivityRelay.PushActivityRelay;
  const outboxOption = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const poolRouterOption = yield* Effect.serviceOption(ProviderPoolRouter.ProviderPoolRouter);
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const scope = yield* Effect.scope;
  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const gatewayUrls = (yield* Config.String("ONICODE_PUSH_GATEWAY_URLS").pipe(
    // The repository names no gateway: one serves a single app's builds. A build of that app
    // bakes its own in, and an install can still name another.
    Config.withDefault(builtInPushGatewayUrls),
    Effect.orDie,
  ))
    .split(",")
    .map((value) => pushGatewayOrigin(value.trim()))
    .filter((origin) => origin !== null);

  // With no device registered nothing is tracked, so an idle install does no work per event.
  let tracking = false;
  const states = new Map<ThreadId, AgentAwarenessState>();
  const threadProjects = new Map<ThreadId, ProjectId>();
  const confirmTimers = new Map<
    ThreadId,
    { readonly deadline: number; fiber: Fiber.Fiber<void> | null }
  >();
  /** When tracked threads were last reconciled against the database on a periodic refresh. */
  let lastReconciledAt = 0;
  const RECONCILE_MIN_INTERVAL_MS = 60_000;
  /** What each thread shown under another asks, and the listed thread that shows it. */
  const childRequests = new Map<
    ThreadId,
    {
      readonly listed: ThreadId;
      readonly request: ChildThreadRequest;
      readonly requestId: string;
    }
  >();
  /** The activity each device last received, to skip what would look the same. */
  const delivered = new Map<PushDeviceId, Activity>();
  /**
   * When each device with work under way next needs a publish though nothing changed: to refresh
   * its card, or to send a start that had to wait.
   */
  const refreshDueAt = new Map<PushDeviceId, number>();
  /** When an iOS device's paced Live Activity push can land in the next integer second. */
  const paceDueAt = new Map<PushDeviceId, number>();
  /** Wall-clock integer second of the last delivered iOS Live Activity push per device. */
  const lastIosActivitySentSec = new Map<PushDeviceId, number>();
  /** Strictly increasing APNs timestampSeconds last delivered per iOS device. */
  const lastIosActivityTimestampSec = new Map<PushDeviceId, number>();
  const hubs = new Map<EnvironmentId, Hub>();
  const relays = yield* FiberSet.make<void>();
  /** By the link session that sent them. */
  const relayed = new Map<AuthSessionId, Relayed>();
  let relaySeq = 0;
  /** When a hub is next due the threads it shows, though nothing changed. */
  let relayDueAt: number | undefined;
  /** Set while thread changes wait for the queue to empty before the activity is published. */
  /** Recently alerted terminal runs per thread so snooze/settle/archive round-trips cannot alert twice. */
  const alertedTerminalRuns = new Map<
    ThreadId,
    { readonly key: string; readonly expiresAt: number }
  >();
  let activityStale = false;
  const pendingAlerts: Array<Alert> = [];
  let expiry: Fiber.Fiber<void> | undefined;
  let keepalive: Fiber.Fiber<void> | undefined;
  let reseedRetry: Fiber.Fiber<void> | undefined;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** Suppresses false-alarm failure alerts while an automatic recovery continuation is pending. */
  const pendingCrashContinuation = (
    runId: string,
    now: number,
  ): Effect.Effect<{ readonly availableAtMs: number } | null> => {
    const effectId = `effect:crash-continuation:${runId}`;
    const parseAvailableAt = (iso: string): number => {
      const parsed = DateTime.make(iso);
      return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : now;
    };
    if (Option.isSome(outboxOption)) {
      return outboxOption.value.get(effectId).pipe(
        Effect.map((effect) =>
          Option.isSome(effect) &&
          (effect.value.status === "pending" || effect.value.status === "running")
            ? { availableAtMs: parseAvailableAt(effect.value.availableAt) }
            : null,
        ),
        Effect.orElseSucceed(() => null),
      );
    }
    if (Option.isSome(sqlOption)) {
      return sqlOption.value<{ readonly available_at: string }>`
        SELECT available_at
        FROM orchestration_v2_effect_outbox
        WHERE effect_id = ${effectId}
          AND status IN ('pending', 'running')
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => {
          const row = rows[0];
          return row === undefined ? null : { availableAtMs: parseAvailableAt(row.available_at) };
        }),
        Effect.orElseSucceed(() => null),
      );
    }
    return Effect.succeed(null);
  };

  const isPoolFailoverEligibleFailure = (thread: AgentAwarenessThread): boolean => {
    const errorClass = thread.lastErrorClass;
    if (
      errorClass !== "usage_limit" &&
      errorClass !== "provider_error" &&
      errorClass !== "permission_error" &&
      errorClass !== "transport_error"
    ) {
      return false;
    }
    if (errorClass === "permission_error" && thread.lastErrorCode === TOOL_PERMISSION_DENIED_CODE) {
      return false;
    }
    return true;
  };

  /**
   * Holds an Auto-routed pool thread in its running Live Activity state for up to 6 seconds after
   * a failover-eligible failure so automatic failover never flashes red or emits a bogus failure
   * notification.
   */
  const pendingPoolFailover = Effect.fn("PushNotifications.pendingPoolFailover")(function* (
    thread: AgentAwarenessThread,
    now: number,
  ) {
    if (
      thread.latestRunStopRequested === true ||
      thread.accountRouting?.mode !== "auto" ||
      !isPoolFailoverEligibleFailure(thread)
    ) {
      return null;
    }
    const completedAtMs =
      thread.latestRunCompletedAt == null
        ? null
        : DateTime.toEpochMillis(thread.latestRunCompletedAt);
    if (completedAtMs === null || now >= completedAtMs + POOL_FAILOVER_HOLD_MS) {
      return null;
    }
    if (Option.isSome(settingsOption) && Option.isSome(providerRegistryOption)) {
      const [settings, providers] = yield* Effect.all([
        settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null)),
        providerRegistryOption.value.getProviders.pipe(Effect.orElseSucceed(() => [])),
      ]);
      if (settings !== null) {
        const pools = resolveEffectiveProviderPools({
          settings,
          providers,
          projectId: thread.projectId,
        });
        const pool =
          pools.find((candidate) => candidate.poolId === thread.accountRouting?.poolId) ??
          findPoolForInstance(pools, thread.modelSelection.instanceId);
        if (pool === undefined || !pool.autoFailover || pool.members.length < 2) {
          return null;
        }
      }
    }
    return { availableAtMs: completedAtMs + POOL_FAILOVER_HOLD_MS };
  });

  const effectiveUsageLimitResetAt = Effect.fn("PushNotifications.effectiveUsageLimitResetAt")(
    function* (thread: AgentAwarenessThread) {
      const threadReset = thread.usageLimitResetAt ?? null;
      if (thread.accountRouting?.mode !== "auto" || Option.isNone(poolRouterOption)) {
        return threadReset;
      }
      const earliestPool = yield* poolRouterOption.value
        .earliestResetForPool({
          currentInstanceId: thread.modelSelection.instanceId,
          model: thread.modelSelection.model,
          accountRouting: thread.accountRouting,
          projectId: thread.projectId,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (earliestPool === null) return threadReset;
      if (threadReset === null) return earliestPool.resetsAt;
      const threadMs = Date.parse(threadReset);
      const poolMs = Date.parse(earliestPool.resetsAt);
      if (!Number.isFinite(threadMs)) return earliestPool.resetsAt;
      if (!Number.isFinite(poolMs)) return threadReset;
      return poolMs < threadMs ? earliestPool.resetsAt : threadReset;
    },
  );

  const isUsageLimitAutoResumeArmed = Effect.fn("PushNotifications.isUsageLimitAutoResumeArmed")(
    function* (thread: AgentAwarenessThread, failedRunId: string | null, now: number) {
      if (thread.lastErrorClass !== "usage_limit") return false;
      // Honor explicit per-run opt-in or opt-out before consulting the global default.
      if (failedRunId !== null && thread.limitRecovery?.runId === failedRunId) {
        return thread.limitRecovery.autoResume === true;
      }
      if (Option.isSome(settingsOption)) {
        const settings = yield* settingsOption.value.getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (settings?.autoResumeLimitedThreads === true) {
          const resetAt = yield* effectiveUsageLimitResetAt(thread);
          const resetMs = resetAt !== null ? Date.parse(resetAt) : NaN;
          if (Number.isFinite(resetMs) && resetMs > now) {
            return true;
          }
        }
      }
      return false;
    },
  );

  const nextIosTimestampSec = (deviceId: PushDeviceId, now: number): number => {
    const nowSec = Math.floor(now / 1000);
    const previous = lastIosActivityTimestampSec.get(deviceId);
    return previous === undefined ? nowSec : Math.max(nowSec, previous + 1);
  };

  const recordIosActivitySent = (deviceId: PushDeviceId, now: number, timestampSec: number) => {
    lastIosActivitySentSec.set(deviceId, Math.floor(now / 1000));
    lastIosActivityTimestampSec.set(deviceId, timestampSec);
  };

  const changesPushActivity = (event: OrchestrationV2DomainEvent): boolean => {
    if (event.type === "turn-item.updated") {
      return (
        turnItemUpdateCanEndBackgroundWork(event.payload) ||
        (!isLive(states.get(event.threadId)) &&
          turnItemUpdateCanStartBackgroundWork(event.payload)) ||
        turnItemCanChangeUserWait(event.payload)
      );
    }
    if (event.type === "thread.created" && event.payload.historyOrigin === "v1_import")
      return false;
    return TRACKED_EVENTS.has(event.type);
  };

  const project = Effect.fn("PushNotifications.project")(function* (
    thread: AgentAwarenessThread,
    now: number,
    activeChildRequests: ReadonlyMap<
      ThreadId,
      {
        readonly listed: ThreadId;
        readonly request: ChildThreadRequest;
        readonly requestId: string;
      }
    > = childRequests,
  ) {
    const owner = yield* projects.getShell(thread.projectId);
    if (Option.isNone(owner)) return null;
    const asked = [...activeChildRequests.values()]
      .filter((child) => child.listed === thread.id)
      .sort(
        (a, b) =>
          (a.request === "approval" ? 0 : 1) - (b.request === "approval" ? 0 : 1) ||
          a.requestId.localeCompare(b.requestId),
      );
    const topChild = asked[0];
    const isUsageLimitFailure = thread.lastErrorClass === "usage_limit";
    const failureHeadline = isUsageLimitFailure ? formatUsageLimitFailureHeadline() : undefined;
    const failureDetail = isUsageLimitFailure
      ? formatUsageLimitFailureDetail(yield* effectiveUsageLimitResetAt(thread), now)
      : undefined;
    const state = projectThreadAwarenessV2({
      environmentId,
      project: owner.value,
      thread,
      childRequest: topChild?.request ?? null,
      childRequestId: topChild?.requestId ?? null,
      failureHeadline,
      failureDetail,
    });
    return state === null || snoozedCompletion(thread, state, now) ? null : state;
  });

  const readThread = Effect.fn("PushNotifications.readThread", { attributes: routineSpan })(
    function* (threadId: ThreadId) {
      return (yield* threads.getAgentAwarenessSnapshot(threadId)).threads[0];
    },
  );

  /**
   * Records what a thread shown under another asks. Returns the listed thread whose row that
   * changes, or null when nothing changed.
   */
  const noteChildRequest = Effect.fn("PushNotifications.noteChildRequest")(function* (
    threadId: ThreadId,
    thread: AgentAwarenessThread | undefined,
    targetChildRequests: typeof childRequests = childRequests,
  ) {
    const before = targetChildRequests.get(threadId);
    const detail =
      thread === undefined || thread.archivedAt !== null ? null : childThreadRequestDetail(thread);
    const request = detail?.request ?? null;
    const requestId = detail === null ? null : `${threadId}:${detail.id}`;
    if (thread === undefined || request === null || requestId === null) {
      targetChildRequests.delete(threadId);
      return before?.listed ?? null;
    }
    if (before?.request === request && before?.requestId === requestId) return null;
    let listed = before?.listed ?? null;
    const seen = new Set([threadId]);
    let parentId = thread.lineage.parentThreadId;
    while (listed === null && parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = yield* readThread(parentId);
      if (parent === undefined) return null;
      if (isListedThreadLineage(parent.lineage)) listed = parent.id;
      parentId = parent.lineage.parentThreadId;
    }
    if (listed === null) return null;
    targetChildRequests.set(threadId, { listed, request, requestId });
    return listed;
  });

  const clearConfirmTimer = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const existing = confirmTimers.get(threadId);
      if (existing === undefined) return Effect.void;
      confirmTimers.delete(threadId);
      return existing.fiber === null ? Effect.void : Fiber.interrupt(existing.fiber);
    });

  const clearAllConfirmTimers = Effect.suspend(() => {
    const fibers = [...confirmTimers.values()].flatMap((entry) =>
      entry.fiber === null ? [] : [entry.fiber],
    );
    confirmTimers.clear();
    return Effect.forEach(fibers, Fiber.interrupt, { discard: true });
  });

  const seed = Effect.fn("PushNotifications.seed")(function* () {
    // Track first: a change that lands during the read is queued, and re-read after it.
    tracking = true;
    const now = yield* Clock.currentTimeMillis;
    const snapshot = yield* threads.getAgentAwarenessSnapshot();
    const nextChildRequests: typeof childRequests = new Map();
    const nextStates: typeof states = new Map();
    const nextThreadProjects: typeof threadProjects = new Map();
    // The snapshot holds listed threads only, and their rows show what the others ask.
    for (const entry of yield* threads.listActiveShellIndex()) {
      if (!entry.mayBeLive || isListedThreadLineage(entry.lineage)) continue;
      yield* noteChildRequest(entry.id, yield* readThread(entry.id), nextChildRequests);
    }
    for (const thread of snapshot.threads) {
      if (thread.archivedAt !== null) continue;
      const state = yield* project(thread, now, nextChildRequests);
      if (state !== null && !isStaleTerminal(thread, state, now)) {
        nextStates.set(thread.id, state);
        nextThreadProjects.set(thread.id, thread.projectId);
      }
    }
    // Commit atomically after every read succeeds so a mid-seed DB error never wipes live state.
    states.clear();
    for (const [threadId, state] of nextStates) states.set(threadId, state);
    threadProjects.clear();
    for (const [threadId, projectId] of nextThreadProjects) threadProjects.set(threadId, projectId);
    childRequests.clear();
    for (const [threadId, child] of nextChildRequests) childRequests.set(threadId, child);
    yield* clearAllConfirmTimers;
    lastReconciledAt = now;
  });

  const stopTracking = Effect.gen(function* () {
    yield* clearAllConfirmTimers;
    if (reseedRetry !== undefined) {
      yield* Fiber.interrupt(reseedRetry);
      reseedRetry = undefined;
    }
    tracking = false;
    states.clear();
    threadProjects.clear();
    childRequests.clear();
    delivered.clear();
    refreshDueAt.clear();
    paceDueAt.clear();
    lastIosActivitySentSec.clear();
    lastIosActivityTimestampSec.clear();
    hubs.clear();
    relayed.clear();
    alertedTerminalRuns.clear();
    relayDueAt = undefined;
    activityStale = false;
    lastReconciledAt = 0;
    pendingAlerts.length = 0;
  });

  const send = Effect.fn("PushNotifications.send")(function* (
    device: PushDevices.PushDeviceRecord,
    kind: PushDevices.PushDeviceGrantKind,
    grant: string,
    content: Pick<PushMessage, "notification" | "activity">,
  ) {
    const { deviceId } = device;
    const dropGrant = devices.setGrant({ deviceId, kind, grant: null });
    const result = yield* gateway
      .deliver({
        gatewayUrl: device.gatewayUrl,
        grant,
        message: { deviceId, environmentId, ...content },
      })
      .pipe(
        // An alert is worth a second try; a missed activity update is replaced by the next one.
        Effect.retry({
          times: content.notification === undefined ? 0 : 1,
          schedule: Schedule.spaced("2 seconds"),
          while: (error) => error.retryable,
        }),
        Effect.result,
      );
    const at = yield* nowIso;
    if (Result.isFailure(result)) {
      const error = result.failure;
      yield* Effect.logWarning("push delivery failed", {
        deviceId,
        kind,
        reason: error.reason,
        detail: error.detail,
      });
      if (error.reason === "grant") yield* dropGrant;
      yield* devices.recordDelivery({ deviceId, at, failure: error.message });
      return { outcome: "failed", detail: error.message, retryable: error.retryable } as const;
    }
    const outcome = result.success;
    if (outcome === "unregistered") yield* dropGrant;
    yield* devices.recordDelivery({
      deviceId,
      at,
      failure: outcome === "unregistered" ? "The device no longer accepts pushes." : null,
    });
    return { outcome } as const;
  });

  const usable = (grant: string | null, expiresAt: number | null, now: number) =>
    grant !== null && expiresAt !== null && expiresAt > now ? grant : null;

  const deliverTo = Effect.fn("PushNotifications.deliverTo")(function* (
    device: PushDevices.PushDeviceRecord,
    input: {
      readonly alert: Alert | null;
      /** Absent when only the alert is going out. */
      readonly activity: Activity | undefined;
      readonly now: number;
    },
  ) {
    const { now } = input;
    const { deviceId } = device;
    const notificationGrant = usable(
      device.notificationGrant,
      device.notificationGrantExpiresAt,
      now,
    );
    const notification =
      input.alert !== null &&
      notificationGrant !== null &&
      pushAlertAllowed(device.preferences, input.alert.kind)
        ? input.alert.notification
        : undefined;
    if (!device.preferences.activity) {
      refreshDueAt.delete(deviceId);
      paceDueAt.delete(deviceId);
    }
    const refreshDue = refreshDueAt.get(deviceId);
    const overdue = refreshDue !== undefined && now >= refreshDue;
    const activity =
      input.activity !== undefined &&
      device.preferences.activity &&
      (delivered.get(deviceId)?.identity !== input.activity.identity || overdue)
        ? input.activity
        : undefined;

    if (device.platform === "android") {
      // With nothing to send through, a refresh left due would wake the keepalive every minute.
      if (notificationGrant === null) refreshDueAt.delete(deviceId);
      if (notificationGrant === null || (notification === undefined && activity === undefined)) {
        return;
      }
      const result = yield* send(device, "notification", notificationGrant, {
        ...(notification === undefined ? {} : { notification }),
        ...(activity === undefined
          ? {}
          : {
              activity: {
                state: activity.state,
                ...(activity.expiresAt === undefined ? {} : { expiresAt: activity.expiresAt }),
              },
            }),
      });
      const working = (activity?.state?.activeCount ?? 0) > 0;
      if (activity !== undefined && result.outcome === "delivered") {
        delivered.set(deviceId, activity);
        if (working) refreshDueAt.set(deviceId, now + PUSH_ANDROID_ACTIVITY_KEEPALIVE_MS);
        else refreshDueAt.delete(deviceId);
      } else if (activity !== undefined && result.outcome === "failed") {
        // Nothing later publishes what failed: work going on unchanged, or the end of it.
        if (working || result.retryable) {
          refreshDueAt.set(deviceId, now + PUSH_ACTIVITY_KEEPALIVE_RETRY_MS);
        } else {
          refreshDueAt.delete(deviceId);
          // The phone still shows what was last delivered; the next change sends again.
          delivered.delete(deviceId);
        }
      }
      return;
    }

    if (notification !== undefined && notificationGrant !== null) {
      yield* send(device, "notification", notificationGrant, { notification });
    }
    if (activity === undefined) {
      if (input.activity !== undefined) paceDueAt.delete(deviceId);
      return;
    }
    const { state } = activity;
    const working = state !== null && state.activeCount > 0;
    const startedAt = device.liveActivityStartedAt;
    // Nothing a start put on screen outlives it, so past that age the start holds nothing back.
    const outlived = startedAt !== null && now - startedAt >= LIVE_ACTIVITY_LIFETIME_MS;
    if (startedAt !== null && outlived) {
      yield* devices.setLiveActivityStartedAt({ deviceId, at: null });
    }
    // APNs keeps accepting updates for a card iOS has ended, so clear its grant even while lingering.
    const replacing = outlived && device.liveActivityUpdateGrant !== null;
    if (replacing) yield* devices.setGrant({ deviceId, kind: "liveActivityUpdate", grant: null });
    const updateGrant = replacing
      ? null
      : usable(device.liveActivityUpdateGrant, device.liveActivityUpdateGrantExpiresAt, now);
    const nowSec = Math.floor(now / 1000);
    const lastSentSec = lastIosActivitySentSec.get(deviceId);
    if (updateGrant !== null) {
      if (lastSentSec !== undefined && nowSec <= lastSentSec) {
        const pacedAt = (lastSentSec + 1) * 1000;
        paceDueAt.set(deviceId, pacedAt);
        if (overdue) refreshDueAt.set(deviceId, pacedAt);
        return;
      }
      paceDueAt.delete(deviceId);
      // APNs holds a low-priority update back, sometimes for minutes: a count would lag, and a
      // keepalive would arrive after the card had already called itself out of date.
      const urgent = overdue || delivered.get(deviceId)?.counts !== activity.counts;
      // Results come with the time they stop being worth showing, which keeps the card up.
      const lingers = !working && activity.expiresAt !== undefined;
      const timestampSeconds = nextIosTimestampSec(deviceId, now);
      const result = yield* send(device, "liveActivityUpdate", updateGrant, {
        activity: {
          state,
          timestampSeconds,
          ...(lingers ? { expiresAt: activity.expiresAt } : {}),
          ...(urgent ? { urgent } : {}),
        },
      });
      if (result.outcome === "delivered") {
        recordIosActivitySent(deviceId, now, timestampSeconds);
        delivered.set(deviceId, activity);
        if (working) {
          // One iOS may hold back does not move the card's out-of-date time when it is sent.
          if (urgent || !refreshDueAt.has(deviceId)) {
            refreshDueAt.set(deviceId, now + PUSH_ACTIVITY_KEEPALIVE_MS);
          }
        } else {
          refreshDueAt.delete(deviceId);
          // Unless results keep it up, the gateway ended the activity, so its token and start are spent.
          if (!lingers) {
            yield* devices.setGrant({ deviceId, kind: "liveActivityUpdate", grant: null });
            if (startedAt !== null && !outlived) {
              yield* devices.setLiveActivityStartedAt({ deviceId, at: null });
            }
          }
        }
      } else if (result.outcome === "failed") {
        // Nothing later publishes what failed: work going on unchanged, or the end of it.
        if (working || result.retryable) {
          refreshDueAt.set(deviceId, now + PUSH_ACTIVITY_KEEPALIVE_RETRY_MS);
        } else {
          refreshDueAt.delete(deviceId);
          // The phone still shows what was last delivered; the next change sends again.
          delivered.delete(deviceId);
        }
      } else if (state === null && startedAt !== null && !outlived) {
        yield* devices.setLiveActivityStartedAt({ deviceId, at: null });
      }
      // A card swiped away is gone, and its start goes on holding back another one below.
      if (result.outcome !== "unregistered") return;
    }
    // With no card, nothing is shown to match, so every publish comes back here.
    paceDueAt.delete(deviceId);
    refreshDueAt.delete(deviceId);
    delivered.delete(deviceId);
    if (!working) {
      delivered.set(deviceId, activity);
      return;
    }
    const startGrant = usable(
      device.liveActivityStartGrant,
      device.liveActivityStartGrantExpiresAt,
      now,
    );
    if (startGrant === null) return;
    // One start per card: the app answers with an update grant, or ends the card.
    // It is kept in the database because a restart must not spend iOS's start budget again.
    if (startedAt !== null && !outlived) {
      // Work that goes on unchanged publishes nothing, so the end of the hold needs a wake-up.
      refreshDueAt.set(deviceId, startedAt + LIVE_ACTIVITY_LIFETIME_MS);
      return;
    }
    if (lastSentSec !== undefined && nowSec <= lastSentSec) {
      paceDueAt.set(deviceId, (lastSentSec + 1) * 1000);
      return;
    }
    const timestampSeconds = nextIosTimestampSec(deviceId, now);
    const result = yield* send(device, "liveActivityStart", startGrant, {
      activity: { state, timestampSeconds },
    });
    if (result.outcome === "delivered") {
      // Read again: the gateway counts the push's five minutes from when it took the push.
      const at = yield* Clock.currentTimeMillis;
      recordIosActivitySent(deviceId, at, timestampSeconds);
      yield* devices.setLiveActivityStartedAt({ deviceId, at });
      refreshDueAt.set(deviceId, at + LIVE_ACTIVITY_LIFETIME_MS);
    } else if (result.outcome === "failed") {
      refreshDueAt.set(deviceId, now + PUSH_ACTIVITY_KEEPALIVE_RETRY_MS);
    }
    // Otherwise iOS has retired the token: it started nothing, so the app's next one may.
  });

  /** Best effort: a removed device keeps a card nothing would ever update. */
  const endActivity = Effect.fn("PushNotifications.endActivity")(function* (
    device: PushDevices.PushDeviceRecord,
  ) {
    delivered.delete(device.deviceId);
    refreshDueAt.delete(device.deviceId);
    paceDueAt.delete(device.deviceId);
    const now = yield* Clock.currentTimeMillis;
    const grant =
      device.platform === "android"
        ? usable(device.notificationGrant, device.notificationGrantExpiresAt, now)
        : usable(device.liveActivityUpdateGrant, device.liveActivityUpdateGrantExpiresAt, now);
    const timestampSeconds =
      device.platform === "ios" ? nextIosTimestampSec(device.deviceId, now) : undefined;
    lastIosActivitySentSec.delete(device.deviceId);
    lastIosActivityTimestampSec.delete(device.deviceId);
    if (grant === null) return;
    yield* gateway
      .deliver({
        gatewayUrl: device.gatewayUrl,
        grant,
        message: {
          deviceId: device.deviceId,
          environmentId,
          activity: {
            state: null,
            ...(timestampSeconds === undefined ? {} : { timestampSeconds }),
          },
        },
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("push activity could not be ended for a removed device", {
            deviceId: device.deviceId,
            reason: error.reason,
          }),
        ),
      );
  });

  let enqueue: (work: Work) => Effect.Effect<void> = () => Effect.void;

  const toActivity = (shown: ReturnType<typeof pushActivityState>): Activity => {
    const state = shown?.state ?? null;
    return {
      state,
      expiresAt: shown?.expiresAt,
      identity: pushActivityIdentity(state),
      counts: pushActivityCounts(state),
    };
  };

  const currentActivity = Effect.fn("PushNotifications.currentActivity")(function* (
    registered: ReadonlyArray<PushDevices.PushDeviceRecord>,
    now: number,
  ) {
    const { label } = yield* serverEnvironment.getDescriptor;
    for (const [threadId, state] of states) {
      if (isExpiredTerminal(state, now)) {
        states.delete(threadId);
        threadProjects.delete(threadId);
      }
    }
    for (const [threadId, entry] of alertedTerminalRuns) {
      if (entry.expiresAt <= now) alertedTerminalRuns.delete(threadId);
    }
    const own = [...states.values()];
    const shown = pushActivityState({ title: label, states: own, nowMs: now });
    for (const [sender, entry] of relayed) {
      if (entry.expiresAt <= now) relayed.delete(sender);
    }
    let soonest = shown?.nextRefreshAt ?? Infinity;
    const merged = new Map<string, Activity>();
    /** What a device that chose this environment's card sees: every environment it was sent. */
    const forHub = (deviceId: PushDeviceId) => {
      // Newer relays supersede older sessions from the same peer environment so session rotation
      // cannot double-count or keep finished peer threads alive until the old lease expires.
      const claimedEnvironments = new Set<EnvironmentId>([environmentId]);
      const seenThreadKeys = new Set<string>(
        own.map((state) => `${state.environmentId}\0${state.threadId}`),
      );
      const relayedSources: Array<{
        readonly id: string;
        readonly label: string;
        readonly threads: ReadonlyArray<AgentAwarenessState>;
      }> = [];
      const matchingRelays = [...relayed.entries()]
        .filter(([, entry]) => entry.devices.has(deviceId))
        .sort(([, a], [, b]) => b.seq - a.seq);
      for (const [sender, entry] of matchingRelays) {
        const freshThreads: Array<AgentAwarenessState> = [];
        const entryEnvironments = new Set<EnvironmentId>();
        for (const thread of entry.threads) {
          if (claimedEnvironments.has(thread.environmentId)) continue;
          const threadKey = `${thread.environmentId}\0${thread.threadId}`;
          if (seenThreadKeys.has(threadKey)) continue;
          seenThreadKeys.add(threadKey);
          entryEnvironments.add(thread.environmentId);
          freshThreads.push(thread);
        }
        for (const envId of entryEnvironments) claimedEnvironments.add(envId);
        if (pushActivityShownStates(freshThreads, now).length > 0) {
          relayedSources.push({ id: sender, label: entry.label, threads: freshThreads });
        }
      }
      // Keep multi-peer titles deterministic across alternating keepalives so identity does not flap.
      relayedSources.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
      const sources = [
        ...(pushActivityShownStates(own, now).length > 0
          ? [{ id: "own", label, threads: own }]
          : []),
        ...relayedSources,
      ];
      if (sources.every((source) => source.id === "own")) return toActivity(shown);
      const key = sources.map((source) => source.id).join("\n");
      const known = merged.get(key);
      if (known !== undefined) return known;
      const combined = pushActivityState({
        title: sources.map((source) => source.label).join(" · "),
        states: sources.flatMap((source) => source.threads),
        nowMs: now,
      });
      soonest = Math.min(soonest, combined?.nextRefreshAt ?? Infinity);
      const activity = toActivity(combined);
      merged.set(key, activity);
      return activity;
    };
    const hubActivity = new Map(
      registered
        .filter((device) => hubOf(device) === environmentId)
        .map((device) => [device.deviceId, forHub(device.deviceId)]),
    );

    if (expiry !== undefined) yield* Fiber.interrupt(expiry);
    expiry = Number.isFinite(soonest)
      ? yield* Effect.sleep(Math.max(0, soonest - now) + 1_000).pipe(
          Effect.andThen(Effect.suspend(() => enqueue({ _tag: "refresh" }))),
          Effect.forkIn(scope),
        )
      : undefined;
    return {
      own: toActivity(shown),
      hubActivity,
      /** What this environment would show on its own card, to show on another's. */
      shown: pushActivityShownStates(own, now),
    };
  });

  /** Hands this environment's threads to each linked environment whose card a device chose. */
  const relayActivity = Effect.fn("PushNotifications.relayActivity")(function* (
    registered: ReadonlyArray<PushDevices.PushDeviceRecord>,
    shown: ReadonlyArray<AgentAwarenessState>,
    now: number,
  ) {
    const wanted = new Map<EnvironmentId, Array<PushDeviceId>>();
    for (const device of registered) {
      const hub = hubOf(device);
      if (hub === undefined || hub === environmentId) continue;
      wanted.set(hub, [...(wanted.get(hub) ?? []), device.deviceId]);
    }
    for (const hub of hubs.keys()) {
      if (!wanted.has(hub)) hubs.delete(hub);
    }
    relayDueAt = undefined;
    if (wanted.size === 0) return;
    const { label } = yield* serverEnvironment.getDescriptor;
    const relayLabel = fitRelayText(label, 120);
    const threads = shown
      .map(toRelayedThread)
      .filter((thread): thread is PushRelayedThread => thread !== null)
      .slice(0, RELAY_MAX_THREADS);
    for (const [hubId, rawDeviceIds] of wanted) {
      const deviceIds = [...rawDeviceIds].sort().slice(0, RELAY_MAX_DEVICES);
      const sent = relayKey(relayLabel, deviceIds, threads);
      let hub = hubs.get(hubId);
      if (hub === undefined) {
        hub = {
          covered: null,
          sent: "",
          sentAt: 0,
          attemptedSent: "",
          holdingThreads: false,
          retryAt: undefined,
          retryAttempts: 0,
          inFlight: false,
          again: false,
        };
        hubs.set(hubId, hub);
      }
      const changed = sent !== hub.sent;
      const inBackoff =
        hub.retryAt !== undefined && sent === hub.attemptedSent && now < hub.retryAt;
      const due =
        (changed && !inBackoff) ||
        (threads.length > 0 && now >= hub.sentAt + RELAY_REFRESH_MS && !inBackoff);
      if (due && hub.inFlight) hub.again = true;
      else if (due) {
        const current = hub;
        current.inFlight = true;
        current.attemptedSent = sent;
        yield* relay.report(hubId, { environmentId, label: relayLabel, deviceIds, threads }).pipe(
          Effect.map((covered) => ({ ok: true as const, covered: new Set(covered) })),
          Effect.catch((error) =>
            Effect.logDebug("push activity could not be shown on a linked environment's card", {
              hub: hubId,
              reason: error.reason,
            }).pipe(Effect.as({ ok: false as const, covered: new Set<PushDeviceId>() })),
          ),
          Effect.flatMap((outcome) =>
            Effect.gen(function* () {
              if (hubs.get(hubId) !== current) return;
              const finishedAt = yield* Clock.currentTimeMillis;
              const coveredChanged =
                current.covered === null || !sameDevices(current.covered, outcome.covered);
              const again = current.again;
              current.covered = outcome.covered;
              current.inFlight = false;
              current.again = false;
              let scheduleRetry = false;
              if (outcome.ok) {
                current.sent = sent;
                current.sentAt = finishedAt;
                current.holdingThreads = threads.length > 0 && outcome.covered.size > 0;
                current.retryAt = undefined;
                current.retryAttempts = 0;
              } else if (threads.length > 0 || current.holdingThreads) {
                const delay = Math.min(
                  RELAY_REFRESH_MS,
                  RELAY_RETRY_BASE_MS * 2 ** current.retryAttempts,
                );
                current.retryAttempts += 1;
                current.retryAt = finishedAt + delay;
                scheduleRetry = true;
              }
              if (coveredChanged || again || scheduleRetry) {
                yield* enqueue({ _tag: "refresh" });
              }
            }),
          ),
          FiberSet.run(relays),
        );
      } else if (!hub.inFlight && !inBackoff && hub.retryAt !== undefined) {
        hub.retryAt = undefined;
        hub.retryAttempts = 0;
      }
      if (!hub.inFlight) {
        if (hub.retryAt !== undefined) {
          relayDueAt = Math.min(relayDueAt ?? Infinity, hub.retryAt);
        } else if (threads.length > 0) {
          relayDueAt = Math.min(relayDueAt ?? Infinity, hub.sentAt + RELAY_REFRESH_MS);
        }
      }
    }
  });

  /** Sends an alert, and the activity too unless `alertOnly` leaves it for a later publish. */
  const publish = Effect.fn("PushNotifications.publish")(function* (
    alert: Alert | null,
    alertOnly = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const registered = yield* devices.list(yield* nowIso);
    if (registered.length === 0) {
      yield* stopTracking;
      return;
    }
    const current = alertOnly ? undefined : yield* currentActivity(registered, now);
    if (current !== undefined) {
      activityStale = false;
      yield* relayActivity(registered, current.shown, now);
    }
    const waitingForHub = new Set<PushDeviceId>();
    const activityFor = (device: PushDevices.PushDeviceRecord) => {
      if (current === undefined) return undefined;
      const hub = hubOf(device);
      if (hub === undefined) return current.own;
      if (hub === environmentId) return current.hubActivity.get(device.deviceId) ?? current.own;
      const covered = hubs.get(hub)?.covered;
      // Until the card chosen answers, a card here might only have to end again.
      if (covered === null) {
        paceDueAt.delete(device.deviceId);
        waitingForHub.add(device.deviceId);
        return undefined;
      }
      return covered?.has(device.deviceId) ? NO_ACTIVITY : current.own;
    };
    // A device whose session ended is no longer listed, and must not keep the keepalive awake.
    const known = new Set(registered.map((device) => device.deviceId));
    for (const deviceId of [
      ...refreshDueAt.keys(),
      ...paceDueAt.keys(),
      ...delivered.keys(),
      ...lastIosActivitySentSec.keys(),
    ]) {
      if (known.has(deviceId)) continue;
      refreshDueAt.delete(deviceId);
      paceDueAt.delete(deviceId);
      delivered.delete(deviceId);
      lastIosActivitySentSec.delete(deviceId);
      lastIosActivityTimestampSec.delete(deviceId);
    }

    yield* Effect.forEach(
      registered,
      (device) =>
        deliverTo(device, { alert, activity: activityFor(device), now }).pipe(
          // One device's failure must not cost the others their push.
          Effect.catch((error) =>
            Effect.logWarning("push device state could not be saved", {
              deviceId: device.deviceId,
              error,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );

    // A phone calls a card out of date, or drops it, when nothing reaches it while agents work.
    if (keepalive !== undefined) yield* Fiber.interrupt(keepalive);
    const nextRefresh = Math.min(
      ...[...refreshDueAt.entries()]
        .filter(([deviceId]) => !waitingForHub.has(deviceId))
        .map(([, dueAt]) => dueAt),
      ...paceDueAt.values(),
      relayDueAt ?? Infinity,
      ...[...relayed.values()]
        .filter((entry) => entry.expiresAt > now)
        .map((entry) => entry.expiresAt),
    );
    keepalive = !Number.isFinite(nextRefresh)
      ? undefined
      : yield* Effect.sleep(Math.max(0, nextRefresh - now)).pipe(
          Effect.andThen(Effect.suspend(() => enqueue({ _tag: "refresh" }))),
          Effect.forkIn(scope),
        );
  });

  const processThread = Effect.fn("PushNotifications.processThread", {
    attributes: routineSpan,
  })(function* (changed: ThreadId) {
    if (!tracking) return null;
    const now = yield* Clock.currentTimeMillis;
    let threadId = changed;
    let found = yield* readThread(threadId);
    if (
      childRequests.has(threadId) ||
      (found !== undefined && !isListedThreadLineage(found.lineage))
    ) {
      // A thread shown under another has no row: the listed thread above it shows what it asks.
      const listed = yield* noteChildRequest(threadId, found);
      if (listed === null) return null;
      threadId = listed;
      found = yield* readThread(listed);
    }
    const thread = found === undefined || found.archivedAt !== null ? undefined : found;
    const projected = thread === undefined ? null : yield* project(thread, now);
    const previous = states.get(threadId);
    // Keep the original completion timestamp for the same run so late checkpoint/provider updates
    // cannot extend its 15-minute expiry window or trigger a duplicate alert.
    const stabilized =
      projected !== null &&
      previous !== undefined &&
      isTerminal(previous.phase) &&
      projected.phase === previous.phase &&
      previous.latestRunId !== undefined &&
      projected.latestRunId === previous.latestRunId
        ? { ...projected, updatedAt: previous.updatedAt }
        : projected;
    // Non-run updates (e.g. PR sync, metadata, pin, unarchive, unsettle, unsnooze) bump updatedAt
    // on already-expired terminal threads; drop them when not transitioning from a tracked state.
    const next =
      stabilized !== null &&
      ((previous === undefined &&
        thread !== undefined &&
        isStaleTerminal(thread, stabilized, now)) ||
        isExpiredTerminal(stabilized, now))
        ? null
        : stabilized;
    const runStatus = thread === undefined ? null : (thread.activityRunStatus ?? thread.status);
    const failedRunId =
      runStatus === "failed" && thread?.latestRunStopRequested !== true
        ? (thread?.latestRunId ?? next?.latestRunId ?? null)
        : null;
    const pendingContinuation =
      failedRunId === null
        ? null
        : ((yield* pendingCrashContinuation(failedRunId, now)) ??
          (thread === undefined ? null : yield* pendingPoolFailover(thread, now)));
    if (pendingContinuation !== null && (isLive(previous) || next?.phase === "failed")) {
      const targetDeadline = Math.max(
        now + FAILED_CONFIRM_DELAY_MS,
        pendingContinuation.availableAtMs + 500,
      );
      const existing = confirmTimers.get(threadId);
      if (existing === undefined || existing.fiber === null || targetDeadline > existing.deadline) {
        if (existing?.fiber != null) yield* Fiber.interrupt(existing.fiber);
        const remainingMs = Math.max(1, targetDeadline - now);
        const entry: { readonly deadline: number; fiber: Fiber.Fiber<void> | null } = {
          deadline: targetDeadline,
          fiber: null,
        };
        confirmTimers.set(threadId, entry);
        entry.fiber = yield* Effect.sleep(remainingMs).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (confirmTimers.get(threadId) === entry) entry.fiber = null;
              return enqueue({ _tag: "thread", threadId });
            }),
          ),
          Effect.forkIn(scope),
        );
      }
      return null;
    }
    // Delay actual run completions (continuation grace) and unseen failures (watching-client visit grace);
    // stops, interrupts, cancels, archives and deletes apply immediately.
    const confirmDelayMs =
      thread === undefined || thread.latestRunStopRequested === true
        ? 0
        : runStatus === "completed" && (next === null || next.phase === "completed")
          ? CONFIRM_DELAY_MS
          : runStatus === "failed" && (next === null || (next.phase === "failed" && !next.seen))
            ? FAILED_CONFIRM_DELAY_MS
            : 0;

    if (isLive(previous) && confirmDelayMs > 0) {
      const existing = confirmTimers.get(threadId);
      const deadline =
        existing === undefined
          ? now + confirmDelayMs
          : Math.min(existing.deadline, now + confirmDelayMs);
      if (now < deadline) {
        // Re-arm whenever there is no active sleep (first hit or timer jitter / clock step-back)
        // or when a shorter grace window replaces a longer one.
        if (existing === undefined || existing.fiber === null || deadline < existing.deadline) {
          if (existing?.fiber != null) yield* Fiber.interrupt(existing.fiber);
          const remainingMs = Math.max(1, deadline - now);
          const entry: { readonly deadline: number; fiber: Fiber.Fiber<void> | null } = {
            deadline,
            fiber: null,
          };
          confirmTimers.set(threadId, entry);
          entry.fiber = yield* Effect.sleep(remainingMs).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (confirmTimers.get(threadId) === entry) entry.fiber = null;
                return enqueue({ _tag: "thread", threadId });
              }),
            ),
            Effect.forkIn(scope),
          );
        }
        return null;
      }
    }
    yield* clearConfirmTimer(threadId);

    // A thread that settles as it finishes shows nothing, but its result is still news.
    const settled =
      next === null && isLive(previous) && thread?.settledOverride === "settled"
        ? yield* project({ ...thread, settledOverride: null }, now)
        : null;
    // A result someone was there to see finish needs no alert: clients record a visit only
    // while a person is at them.
    const result =
      next ?? (settled?.phase === "completed" || settled?.phase === "failed" ? settled : null);
    const news = result?.seen === true ? null : result;
    const runChanged =
      previous !== undefined &&
      news !== null &&
      ((news.latestRunId !== undefined &&
        previous.latestRunId !== undefined &&
        news.latestRunId !== previous.latestRunId) ||
        (isTerminal(previous.phase) &&
          isTerminal(news.phase) &&
          news.updatedAt !== previous.updatedAt));
    const requestChanged =
      previous !== undefined &&
      news !== null &&
      news.pendingRequestId !== undefined &&
      previous.pendingRequestId !== news.pendingRequestId;
    const rawKind =
      news === null
        ? null
        : pushAlertKind({
            previous: previous?.phase ?? null,
            next: news.phase,
            runChanged,
            requestChanged,
            endedAtMs:
              thread?.latestRunCompletedAt == null
                ? null
                : DateTime.toEpochMillis(thread.latestRunCompletedAt),
            nowMs: now,
          });
    const alertKey =
      news !== null && isTerminal(news.phase) ? terminalAlertKey(thread, news) : null;
    const priorTerminalAlert = alertKey === null ? undefined : alertedTerminalRuns.get(threadId);
    const suppressUsageLimitFailureAlert =
      rawKind === "failure" &&
      thread !== undefined &&
      (yield* isUsageLimitAutoResumeArmed(thread, failedRunId, now));
    const kind =
      suppressUsageLimitFailureAlert ||
      (rawKind !== null &&
        alertKey !== null &&
        priorTerminalAlert !== undefined &&
        priorTerminalAlert.key === alertKey &&
        now <= priorTerminalAlert.expiresAt)
        ? null
        : rawKind;
    if (kind !== null && alertKey !== null) {
      alertedTerminalRuns.set(threadId, {
        key: alertKey,
        expiresAt: now + PUSH_TERMINAL_ALERT_FRESH_MS,
      });
    }

    if (next === null) {
      states.delete(threadId);
      threadProjects.delete(threadId);
    } else {
      states.set(threadId, next);
      if (thread !== undefined) threadProjects.set(threadId, thread.projectId);
    }
    if (kind === null && shownAs(previous) === shownAs(next)) return null;
    activityStale = true;
    const notification =
      kind === null || news === null
        ? null
        : pushNotificationForState(
            news,
            NodeCrypto.createHash("sha256")
              .update(`${threadId}.${news.phase}.${news.pendingRequestId ?? ""}.${now}`)
              .digest("base64url"),
          );
    return kind === null || notification === null ? null : { kind, notification };
  });

  const queuedThreads = new Set<ThreadId>();
  const queuedProjects = new Set<ProjectId>();
  let queuedRefreshProjects = false;
  let queuedReseed = false;
  const flushPendingAlerts = Effect.gen(function* () {
    while (pendingAlerts.length > 1) {
      const alert = pendingAlerts.shift()!;
      yield* publish(alert, true);
    }
    const lastAlert = pendingAlerts.shift() ?? null;
    if (lastAlert !== null || activityStale) {
      yield* publish(lastAlert, false);
    }
  });
  /** Re-verify tracked threads against the store periodically so missed or failed updates self-heal. */
  const reconcileTracked = Effect.fn("PushNotifications.reconcileTracked")(function* () {
    if (!tracking) return;
    const now = yield* Clock.currentTimeMillis;
    if (now >= lastReconciledAt && now - lastReconciledAt < RECONCILE_MIN_INTERVAL_MS) return;
    lastReconciledAt = now;
    const trackedIds = [...new Set([...childRequests.keys(), ...states.keys()])];
    for (const threadId of trackedIds) {
      const alert = yield* processThread(threadId).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("push notifications periodic thread reconcile failed", {
              threadId,
              cause,
            }).pipe(Effect.as(null)),
        ),
      );
      if (alert !== null) pendingAlerts.push(alert);
    }
  });
  const worker = yield* makeDrainableWorker((work: Work) =>
    Effect.gen(function* () {
      switch (work._tag) {
        case "thread": {
          queuedThreads.delete(work.threadId);
          const alert = yield* processThread(work.threadId);
          if (alert !== null) pendingAlerts.push(alert);
          // Threads that change together cost each device one activity update, not one each.
          if (
            queuedThreads.size > 0 ||
            queuedProjects.size > 0 ||
            queuedRefreshProjects ||
            queuedReseed
          )
            return;
          return yield* flushPendingAlerts;
        }
        case "project": {
          queuedProjects.delete(work.projectId);
          if (!tracking) return;
          const matchingThreads: Array<ThreadId> = [];
          for (const [threadId, projectId] of threadProjects) {
            if (projectId === work.projectId) matchingThreads.push(threadId);
          }
          for (const threadId of matchingThreads) {
            const alert = yield* processThread(threadId);
            if (alert !== null) pendingAlerts.push(alert);
          }
          if (
            queuedThreads.size > 0 ||
            queuedProjects.size > 0 ||
            queuedRefreshProjects ||
            queuedReseed
          )
            return;
          return yield* flushPendingAlerts;
        }
        case "refreshProjects": {
          queuedRefreshProjects = false;
          if (!tracking) return;
          for (const threadId of Array.from(threadProjects.keys())) {
            const alert = yield* processThread(threadId);
            if (alert !== null) pendingAlerts.push(alert);
          }
          if (
            queuedThreads.size > 0 ||
            queuedProjects.size > 0 ||
            queuedRefreshProjects ||
            queuedReseed
          )
            return;
          return yield* flushPendingAlerts;
        }
        case "reseed": {
          queuedReseed = false;
          if (!tracking) return;
          if (reseedRetry !== undefined) {
            yield* Fiber.interrupt(reseedRetry);
            reseedRetry = undefined;
          }
          const seeded = yield* seed().pipe(
            Effect.as(true),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("push notifications reseed failed", { cause }).pipe(
                  Effect.as(false),
                ),
            ),
          );
          if (!seeded) {
            // Deliver any alerts deferred while reseed was queued without publishing stale activity.
            while (pendingAlerts.length > 0) {
              const alert = pendingAlerts.shift()!;
              yield* publish(alert, true);
            }
            // Keep tracking enabled and retry instead of going permanently dark on transient DB errors.
            reseedRetry = yield* Effect.sleep(PUSH_ACTIVITY_KEEPALIVE_RETRY_MS).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  reseedRetry = undefined;
                  return tracking ? enqueue({ _tag: "reseed" }) : Effect.void;
                }),
              ),
              Effect.forkIn(scope),
            );
            return;
          }
          activityStale = true;
          if (
            queuedThreads.size > 0 ||
            queuedProjects.size > 0 ||
            queuedRefreshProjects ||
            queuedReseed
          )
            return;
          return yield* flushPendingAlerts;
        }
        case "end":
          return yield* endActivity(work.device);
        case "registerLiveActivity": {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* devices.get({ deviceId: work.deviceId, now: yield* nowIso });
          if (Option.isNone(current)) return;
          yield* devices.setGrant({
            deviceId: work.deviceId,
            kind: "liveActivityUpdate",
            grant: work.grant,
          });
          const startedAt = current.value.liveActivityStartedAt;
          if (startedAt === null || now - startedAt >= LIVE_ACTIVITY_LIFETIME_MS) {
            yield* devices.setLiveActivityStartedAt({ deviceId: work.deviceId, at: now });
          }
          delivered.delete(work.deviceId);
          if (!tracking) yield* seed().pipe(Effect.tapCause(() => stopTracking));
          return yield* publish(null);
        }
        case "relay": {
          if (work.environments.size > 0) {
            for (const [otherSender, otherEntry] of relayed) {
              if (otherSender === work.sender) continue;
              const touches = [...work.environments].some((envId) =>
                otherEntry.environments.has(envId),
              );
              if (!touches) continue;
              const remainingThreads = otherEntry.threads.filter(
                (thread) => !work.environments.has(thread.environmentId),
              );
              const remainingEnvironments = new Set(
                [...otherEntry.environments].filter((envId) => !work.environments.has(envId)),
              );
              if (remainingThreads.length === 0 || remainingEnvironments.size === 0) {
                relayed.delete(otherSender);
              } else {
                relayed.set(otherSender, {
                  ...otherEntry,
                  environments: remainingEnvironments,
                  threads: remainingThreads,
                });
              }
            }
          }
          if (work.entry === null) relayed.delete(work.sender);
          else relayed.set(work.sender, work.entry);
          if (!tracking) {
            if (work.entry === null) return;
            yield* seed().pipe(Effect.tapCause(() => stopTracking));
          }
          return yield* publish(null);
        }
        case "sync":
          if (work.deviceId !== undefined) delivered.delete(work.deviceId);
          if (work.deviceId !== undefined && work.noCard) {
            // The setting went off and the app ended its card, or an app update took it: the
            // next start begins from nothing. Done in turn here, so a start still on its way
            // cannot record itself afterwards.
            const { deviceId } = work;
            yield* devices.setGrant({ deviceId, kind: "liveActivityUpdate", grant: null });
            yield* devices.setLiveActivityStartedAt({ deviceId, at: null });
          }
          if (!tracking) yield* seed().pipe(Effect.tapCause(() => stopTracking));
          return yield* publish(null);
        case "refresh": {
          if (!tracking) return;
          yield* reconcileTracked();
          while (pendingAlerts.length > 1) {
            const alert = pendingAlerts.shift()!;
            yield* publish(alert, true);
          }
          return yield* publish(pendingAlerts.shift() ?? null);
        }
      }
    }),
  );
  enqueue = (work) =>
    Effect.suspend(() => {
      if (work._tag === "thread") {
        // One queued read covers every event a thread emits before it runs.
        if (queuedThreads.has(work.threadId)) return Effect.void;
        queuedThreads.add(work.threadId);
        return worker.enqueue(work);
      }
      if (work._tag === "project") {
        if (queuedProjects.has(work.projectId)) return Effect.void;
        queuedProjects.add(work.projectId);
        return worker.enqueue(work);
      }
      if (work._tag === "refreshProjects") {
        if (queuedRefreshProjects) return Effect.void;
        queuedRefreshProjects = true;
        return worker.enqueue(work);
      }
      if (work._tag === "reseed") {
        if (queuedReseed) return Effect.void;
        queuedReseed = true;
        return worker.enqueue(work);
      }
      return worker.enqueue(work);
    }).pipe(Effect.uninterruptible);

  const owned = Effect.fn("PushNotifications.owned")(function* (
    deviceId: PushDeviceId,
    caller: PushDeviceCaller,
  ) {
    const device = yield* devices.get({ deviceId, now: yield* nowIso });
    if (
      Option.isSome(device) &&
      device.value.sessionId !== caller.sessionId &&
      !caller.managesAllDevices
    ) {
      return yield* new PushDeviceNotOwnedError({ deviceId });
    }
    return device;
  });

  return PushNotifications.of({
    registrationInfo: {
      environmentKey: signingKey.publicKey,
      gatewayUrls,
      acceptsLiveActivityLost: true,
    },

    alertsOnInput: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const registered = yield* devices.list(yield* nowIso);
      return registered.some(
        (device) =>
          usable(device.notificationGrant, device.notificationGrantExpiresAt, now) !== null &&
          pushAlertAllowed(device.preferences, "input"),
      );
    }).pipe(Effect.withSpan("PushNotifications.alertsOnInput")),

    listDevices: Effect.fn("PushNotifications.listDevices")(function* (caller) {
      const now = yield* Clock.currentTimeMillis;
      const registered = yield* devices.list(yield* nowIso);
      const visible = caller.seesAllDevices
        ? registered
        : registered.filter((device) => device.sessionId === caller.sessionId);
      return visible.map((device) => ({
        deviceId: device.deviceId,
        platform: device.platform,
        label: device.label,
        preferences: device.preferences,
        alerts: usable(device.notificationGrant, device.notificationGrantExpiresAt, now) !== null,
        registeredAt: device.registeredAt,
        lastDeliveredAt: device.lastDeliveredAt,
        lastFailure: device.lastFailure,
        current: device.sessionId === caller.sessionId,
      }));
    }),

    registerDevice: Effect.fn("PushNotifications.registerDevice")(function* (input) {
      const { request } = input;
      const gatewayUrl = pushGatewayOrigin(request.gatewayUrl);
      if (gatewayUrl === null || !gatewayUrls.includes(gatewayUrl)) {
        return yield* new PushGatewayNotAllowedError({ gatewayUrl: request.gatewayUrl });
      }
      // Registering over another session's device would silence it.
      yield* owned(input.deviceId, input.caller);
      const liveActivityStart = request.platform === "ios" ? request.liveActivityStart : null;
      yield* devices.register({
        deviceId: input.deviceId,
        sessionId: input.caller.sessionId,
        platform: request.platform,
        label: request.label,
        gatewayUrl,
        preferences: request.preferences,
        notificationGrant: request.notification?.grant ?? null,
        notificationGrantExpiresAt: request.notification?.expiresAt ?? null,
        liveActivityStartGrant: liveActivityStart?.grant ?? null,
        liveActivityStartGrantExpiresAt: liveActivityStart?.expiresAt ?? null,
        registeredAt: yield* DateTime.now,
      });
      yield* enqueue({
        _tag: "sync",
        deviceId: input.deviceId,
        noCard: !request.preferences.activity || request.liveActivityLost === true,
      });
    }),

    registerLiveActivity: Effect.fn("PushNotifications.registerLiveActivity")(function* (input) {
      const device = yield* owned(input.deviceId, input.caller);
      if (Option.isNone(device)) {
        return yield* new PushDeviceNotFoundError({ deviceId: input.deviceId });
      }
      yield* enqueue({
        _tag: "registerLiveActivity",
        deviceId: input.deviceId,
        grant: input.grant,
      });
    }),

    unregisterDevice: Effect.fn("PushNotifications.unregisterDevice")(function* (input) {
      const device = yield* owned(input.deviceId, input.caller);
      yield* devices.remove(input.deviceId);
      if (Option.isSome(device)) yield* enqueue({ _tag: "end", device: device.value });
      yield* enqueue({ _tag: "refresh" });
    }),

    sendTest: Effect.fn("PushNotifications.sendTest")(function* (input) {
      const device = yield* owned(input.deviceId, input.caller);
      if (Option.isNone(device)) {
        return yield* new PushDeviceNotFoundError({ deviceId: input.deviceId });
      }
      const now = yield* Clock.currentTimeMillis;
      const grant = usable(
        device.value.notificationGrant,
        device.value.notificationGrantExpiresAt,
        now,
      );
      if (grant === null) {
        return { outcome: "failed", detail: "This device has not allowed notifications." } as const;
      }
      const { label } = yield* serverEnvironment.getDescriptor;
      return yield* send(device.value, "notification", grant, {
        notification: {
          id: `test_${now}`,
          title: "Onicode",
          body: `Notifications from ${label} are working.`.slice(0, 240),
          environmentId,
          threadId: "",
          deepLink: "/",
        },
      });
    }),

    acceptRelay: Effect.fn("PushNotifications.acceptRelay")(function* ({ sender, request }) {
      const now = yield* Clock.currentTimeMillis;
      const chose = new Set(
        (yield* devices.list(yield* nowIso))
          .filter((device) => hubOf(device) === environmentId)
          .map((device) => device.deviceId),
      );
      const covered = request.deviceIds.filter((deviceId) => chose.has(deviceId));
      const environments = new Set<EnvironmentId>();
      if (covered.length > 0) {
        if (request.environmentId !== undefined && request.environmentId !== environmentId) {
          environments.add(request.environmentId);
        }
        for (const thread of request.threads) {
          if (thread.environmentId !== environmentId) environments.add(thread.environmentId);
        }
      }
      const entry: Relayed | null =
        covered.length === 0 || request.threads.length === 0
          ? null
          : {
              label: request.label,
              environments,
              threads: request.threads,
              devices: new Set(covered),
              seq: ++relaySeq,
              expiresAt: now + RELAY_LEASE_MS,
            };
      yield* enqueue({ _tag: "relay", sender, environments, entry });
      return covered;
    }),

    start: Effect.fn("PushNotifications.start")(function* () {
      yield* forkParked(
        Stream.runForEach(
          Stream.unwrap(
            Effect.gen(function* () {
              const afterSequence = yield* threads.getLatestEventSequence;
              const stream = threads.streamDomainEventsFrom(afterSequence);
              // Capture the stream cursor before queueing reseed so events committed during seed are never missed.
              if (tracking) yield* enqueue({ _tag: "reseed" });
              return stream;
            }),
          ).pipe(
            Stream.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("push notifications domain event stream failed", { cause }),
            ),
            Stream.retry(PROJECT_STREAM_RETRY),
          ),
          (event) =>
            tracking && changesPushActivity(event)
              ? enqueue({ _tag: "thread", threadId: event.threadId })
              : Effect.void,
        ),
      );
      yield* forkParked(
        Stream.runForEach(
          Stream.unwrap(
            Effect.gen(function* () {
              const afterSequence = yield* applicationEvents.latestApplicationSequence;
              const stream = applicationEvents.streamProjectedApplicationEvents({
                afterSequence,
                filter: isProjectRenameEvent,
                project: (stored) => ({
                  sequence: stored.sequence,
                  projectId: isProjectRenameEvent(stored) ? stored.aggregateId : null,
                }),
              });
              // Reconcile if tracking started before this cursor was read or after a stream retry.
              if (tracking) yield* enqueue({ _tag: "refreshProjects" });
              return stream;
            }),
          ).pipe(
            Stream.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("push notifications project event stream failed", { cause }),
            ),
            Stream.retry(PROJECT_STREAM_RETRY),
          ),
          ({ projectId }) =>
            tracking && projectId !== null ? enqueue({ _tag: "project", projectId }) : Effect.void,
        ),
      );
      // Devices registered before a restart get the current picture, with nothing to alert about.
      const now = yield* nowIso;
      yield* forkParked(
        devices.prune(now).pipe(
          Effect.andThen(devices.list(now)),
          Effect.flatMap((registered) =>
            registered.length === 0 ? Effect.void : enqueue({ _tag: "sync" }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("push devices could not be read at startup", { error }),
          ),
        ),
      );
    }),

    drain: Effect.gen(function* () {
      yield* worker.drain;
      // What a linked environment answers is queued as more work.
      while ((yield* FiberSet.size(relays)) > 0) {
        yield* FiberSet.awaitEmpty(relays);
        yield* worker.drain;
      }
    }),
  });
});

export const layer = Layer.effect(PushNotifications, make);
