// oxlint-disable onicode/no-untranslated-copy -- Push status text is not translated yet.
import type { PreparedConnection } from "@onicode/client-runtime/connection";
import { enabledEnvironmentIds } from "@onicode/client-runtime/state/connections";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { PushTestResult } from "@onicode/contracts/push";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import type { LiveActivity } from "expo-widgets";
import { Platform } from "react-native";

import { subscribeAppActive } from "../../lib/appState";
import { coalescedRun } from "../../lib/coalescedRun";
import { runtime } from "../../lib/runtime";
import { environmentCatalog } from "../../connection/catalog";
import type { AgentNotificationPreferences } from "../../persistence/mobile-preferences";
import * as MobileStorage from "../../persistence/mobile-storage";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import type { AgentActivityProps } from "../../widgets/AgentActivity";
import {
  getAgentLiveActivities,
  observeAgentLiveActivityStarts,
  observeAgentLiveActivityStartToken,
} from "./agentLiveActivity";
import { duplicateActivityIds } from "./liveActivityDuplicates";
import {
  clearAndroidAgentNotifications,
  clearAndroidEnvironmentNotifications,
  configureAndroidAgentNotifications,
  supportsAndroidAgentNotifications,
} from "./androidNotifications";
import {
  dismissAllAgentNotifications,
  dismissEnvironmentAgentNotifications,
} from "./notificationNavigation";
import { nativeDeviceKeys } from "./deviceAttestation";
import { makeEnvironmentPushClient } from "./environmentPush";
import { makePushGatewayClient, pushGatewayUrl } from "./pushGateway";
import {
  grantIsFresh,
  makePushRegistrar,
  activityHubFor,
  planPushSync,
  type EnvironmentPushStatus,
  type PushRegistrar,
} from "./pushRegistration";
import { loadPushRegistration, savePushRegistration } from "./registrationStore";

export const DEFAULT_AGENT_NOTIFICATION_PREFERENCES: AgentNotificationPreferences = {
  enabled: false,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
  activity: true,
};

export type AgentAwarenessEnvironmentStatus = EnvironmentPushStatus | { readonly _tag: "pending" };

export interface AgentAwarenessStatus {
  /** Null when this build can register; otherwise why it cannot. */
  readonly unavailable: string | null;
  /** A device-wide failure, such as a push token or attestation the platform refused. */
  readonly error: string | null;
  readonly environments: ReadonlyMap<EnvironmentId, AgentAwarenessEnvironmentStatus>;
}

class PushTokenError extends Schema.TaggedError<PushTokenError>()("PushTokenError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not get a push token.";
  }
}

const PREPARED_WAIT_MS = 20_000;
const LIVE_ACTIVITY_RECONCILE_MS = 15_000;
/** How long an activity the environment cannot update yet may stay up while registering retries. */
const UNREGISTERED_ACTIVITY_GRACE_MS = 5 * 60_000;

function unavailableReason(): string | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return "Not available on this device.";
  if (Constants.expoConfig?.extra?.iosPersonalTeamBuild === true) {
    return "This build is signed without push notifications.";
  }
  if (pushGatewayUrl() === null) return "This build names no push gateway.";
  if (nativeDeviceKeys() === null) return "This build has no push support.";
  if (Platform.OS === "android" && !supportsAndroidAgentNotifications()) {
    return "This build has no push support.";
  }
  if (!Application.applicationId) return "This build has no application id.";
  return null;
}

export const agentAwarenessStatusAtom = Atom.make<AgentAwarenessStatus>({
  unavailable: unavailableReason(),
  error: null,
  environments: new Map(),
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:agent-awareness:status"));

/** Null until the saved choice is read: the defaults would read as someone opting out. */
function readAgentNotificationPreferences(): AgentNotificationPreferences | null {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.agentNotifications ?? DEFAULT_AGENT_NOTIFICATION_PREFERENCES)
    : null;
}

function updateStatus(update: (status: AgentAwarenessStatus) => AgentAwarenessStatus): void {
  appAtomRegistry.set(
    agentAwarenessStatusAtom,
    update(appAtomRegistry.get(agentAwarenessStatusAtom)),
  );
}

function setEnvironmentStatus(
  environmentId: EnvironmentId,
  status: AgentAwarenessEnvironmentStatus | null,
): void {
  updateStatus((current) => {
    const environments = new Map(current.environments);
    if (status === null) environments.delete(environmentId);
    else environments.set(environmentId, status);
    return { ...current, environments };
  });
}

const decodeActivityEnvironment = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ environmentId: Schema.String, updatedAt: Schema.optional(Schema.String) }),
  ),
);

const bearerToken = ({ httpAuthorization }: PreparedConnection) =>
  httpAuthorization?._tag === "Bearer" ? httpAuthorization.token : null;

async function activityEnvironment(activity: LiveActivity<AgentActivityProps>) {
  const props = await activity.getProps().catch(() => null);
  return props === null ? Option.none() : decodeActivityEnvironment(props);
}

async function hasLiveActivity(environmentId: EnvironmentId): Promise<boolean> {
  const shown = await Promise.all(getAgentLiveActivities().map(activityEnvironment));
  return shown.some(
    (decoded) => Option.isSome(decoded) && decoded.value.environmentId === environmentId,
  );
}

interface ObservedActivity {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  grant:
    | { readonly token: string; readonly issuedAt: number; readonly expiresAt: number }
    | undefined;
  readonly observedAt: number;
  latestToken: string | null;
  inFlight: Promise<void>;
  ended: boolean;
  readonly unsubscribe: () => void;
}

interface Context {
  readonly registrar: PushRegistrar;
  readonly deviceId: string;
}

let context: Promise<Context | null> | null = null;
const lastPrepared = new Map<EnvironmentId, PreparedConnection>();
const preparedWaiters = new Map<EnvironmentId, Set<(prepared: PreparedConnection) => void>>();
const observedActivities = new Map<string, ObservedActivity>();
let liveActivityStartToken: string | undefined = undefined;
let notificationTokenSeen: string | null = null;

function probeEnvironmentHttpOrigin(environmentId: EnvironmentId): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.checkHttpOrigin, environmentId, {
    reportFailure: false,
    reportDefect: false,
  });
}

const loadContext = Effect.fn("AgentAwareness.loadContext")(function* () {
  const keys = nativeDeviceKeys();
  const appId = Application.applicationId;
  const gatewayUrl = pushGatewayUrl();
  if (
    keys === null ||
    !appId ||
    gatewayUrl === null ||
    (Platform.OS !== "ios" && Platform.OS !== "android")
  ) {
    return null;
  }
  // The keychain keeps this id through a reinstall and off a backup restored to another phone.
  const deviceId = yield* (yield* MobileStorage.MobileStorage).loadOrCreateAgentAwarenessDeviceId;
  const gateway = yield* makePushGatewayClient(gatewayUrl);
  const registrar = yield* makePushRegistrar({
    config: {
      platform: Platform.OS,
      appId,
      gatewayUrl,
      deviceId,
      label: (Device.deviceName ?? Device.modelName ?? "Phone").slice(0, 120) || "Phone",
      build: Application.nativeBuildVersion ?? "",
      allowUnattested: Constants.expoConfig?.extra?.appVariant === "development",
    },
    gateway,
    keys,
    load: loadPushRegistration,
    save: savePushRegistration,
  });
  return { registrar, deviceId };
});

function getContext(): Promise<Context | null> {
  context ??= runtime.runPromise(loadContext()).catch((error: unknown) => {
    context = null;
    updateStatus((current) => ({ ...current, error: String(error) }));
    return null;
  });
  return context;
}

function waitForPrepared(environmentId: EnvironmentId): Promise<PreparedConnection | null> {
  const known = lastPrepared.get(environmentId);
  if (known) return Promise.resolve(known);
  return new Promise((resolve) => {
    const waiters = preparedWaiters.get(environmentId) ?? new Set();
    preparedWaiters.set(environmentId, waiters);
    const done = (prepared: PreparedConnection | null) => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve(prepared);
    };
    const timer = setTimeout(() => done(null), PREPARED_WAIT_MS);
    waiters.add(done);
  });
}

const notificationToken = Effect.fn("AgentAwareness.notificationToken")(function* () {
  const permissions = yield* Effect.promise(() => Notifications.getPermissionsAsync());
  if (!permissions.granted) return null;
  const token = yield* Effect.tryPromise({
    try: () => Notifications.getDevicePushTokenAsync(),
    catch: (cause) => new PushTokenError({ cause }),
  });
  notificationTokenSeen = typeof token.data === "string" ? token.data : null;
  return notificationTokenSeen !== null && notificationTokenSeen.length > 0
    ? notificationTokenSeen
    : undefined;
});

function environmentClient(prepared: PreparedConnection) {
  return makeEnvironmentPushClient(prepared);
}

function connectedEnvironments() {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return {
    ready: catalog.isReady,
    saved: new Set(catalog.entries.keys()),
    connected: Array.from(enabledEnvironmentIds(catalog)),
  };
}

const syncAll = Effect.fn("AgentAwareness.syncAll")(function* (input: Context) {
  const preferences = readAgentNotificationPreferences();
  const environments = connectedEnvironments();
  if (preferences === null || !environments.ready) return;
  const plan = planPushSync({
    enabled: preferences.enabled,
    saved: environments.saved,
    connected: environments.connected,
    known: yield* input.registrar.knownEnvironmentIds,
  });

  for (const environmentId of plan.unregister) {
    const prepared = lastPrepared.get(environmentId);
    yield* input.registrar.unregisterEnvironment({
      environmentId,
      server: prepared ? yield* environmentClient(prepared) : null,
    });
    clearAndroidEnvironmentNotifications(environmentId);
    void dismissEnvironmentAgentNotifications(environmentId);
    setEnvironmentStatus(environmentId, null);
  }
  if (Platform.OS === "android") {
    if (preferences.enabled)
      configureAndroidAgentNotifications(input.deviceId, preferences.activity);
    else clearAndroidAgentNotifications();
  } else if (Platform.OS === "ios" && !preferences.enabled) {
    void dismissAllAgentNotifications();
  }
  if (plan.sync.length === 0) {
    updateStatus((current) => ({ ...current, error: null, environments: new Map() }));
    return;
  }

  const token = yield* notificationToken().pipe(
    Effect.tapError((error) =>
      Effect.sync(() => updateStatus((current) => ({ ...current, error: error.message }))),
    ),
    // Transient token read errors must preserve existing server grants rather than wiping them to null.
    Effect.orElseSucceed(() => undefined),
  );
  const { enabled: _enabled, activityHub: choice, ...shared } = preferences;
  const activityHub = activityHubFor(choice, environments.saved);
  const devicePreferences = activityHub === undefined ? shared : { ...shared, activityHub };
  const syncOne = Effect.fn("AgentAwareness.syncOne")(function* (environmentId: EnvironmentId) {
    const prepared = lastPrepared.get(environmentId);
    if (!prepared) {
      setEnvironmentStatus(environmentId, { _tag: "unreachable", message: "Not connected." });
      return;
    }
    if (!appAtomRegistry.get(agentAwarenessStatusAtom).environments.has(environmentId)) {
      setEnvironmentStatus(environmentId, { _tag: "pending" });
    }
    const status = yield* input.registrar.syncEnvironment({
      environmentId,
      server: yield* environmentClient(prepared),
      tokens: { notification: token, liveActivityStart: liveActivityStartToken },
      preferences: devicePreferences,
      hasLiveActivity: Effect.promise(() => hasLiveActivity(environmentId)),
    });
    if (status._tag === "unreachable") probeEnvironmentHttpOrigin(environmentId);
    setEnvironmentStatus(environmentId, status);
  });

  // Give the chosen activityHub a short head start so peers relay into an already-registered hub,
  // without letting a blackholed hub stall remaining environments for the full HTTP timeout.
  const HUB_SYNC_HEAD_START_MS = 2_500;
  const hubInPlan = activityHub !== undefined && plan.sync.includes(activityHub);
  const hubFiber = hubInPlan ? yield* Effect.forkChild(syncOne(activityHub)) : null;
  if (hubFiber !== null) {
    yield* Fiber.await(hubFiber).pipe(Effect.timeoutOption(HUB_SYNC_HEAD_START_MS));
  }
  const remaining = hubInPlan
    ? plan.sync.filter((environmentId) => environmentId !== activityHub)
    : plan.sync;
  yield* Effect.forEach(remaining, syncOne, { concurrency: "unbounded", discard: true });
  if (hubFiber !== null) yield* Fiber.join(hubFiber);
  if (typeof token === "string") updateStatus((current) => ({ ...current, error: null }));
});

const runSync = coalescedRun(async () => {
  if (appAtomRegistry.get(agentAwarenessStatusAtom).unavailable !== null) return;
  const loaded = await getContext();
  if (loaded === null) return;
  // Do not let a slow/offline environment in syncAll starve iOS Live Activity token registration.
  void reconcile();
  await runtime.runPromise(
    syncAll(loaded).pipe(
      Effect.catch((error) =>
        Effect.sync(() => updateStatus((current) => ({ ...current, error: error.message }))),
      ),
    ),
  );
  await reconcile();
});

function requestSync(): void {
  void runSync();
}

async function endActivity(activity: LiveActivity<AgentActivityProps>): Promise<void> {
  const existing = observedActivities.get(activity.getId());
  if (existing) {
    existing.ended = true;
    existing.unsubscribe();
    observedActivities.delete(activity.getId());
  }
  await activity.end("immediate").catch(() => undefined);
}

const registerActivityToken = Effect.fn("AgentAwareness.registerActivityToken")(function* (
  input: Context,
  observed: ObservedActivity,
  token: string,
) {
  const prepared = yield* Effect.promise(() => waitForPrepared(observed.environmentId));
  if (prepared === null) return "retry" as const;
  // Bail before hitting the server if this activity ended or a newer token superseded it while waiting.
  if (
    observed.ended ||
    observedActivities.get(observed.id) !== observed ||
    observed.latestToken !== token
  ) {
    return "superseded" as const;
  }
  const issuedAt = yield* Clock.currentTimeMillis;
  const expiresAt = yield* input.registrar.registerLiveActivity({
    environmentId: observed.environmentId,
    server: yield* environmentClient(prepared),
    token,
  });
  return expiresAt === null ? ("refused" as const) : { token, issuedAt, expiresAt };
});

/** An activity the environment can never update would go stale on the Lock Screen. */
async function keepActivityRegistered(
  input: Context,
  activity: LiveActivity<AgentActivityProps>,
  observed: ObservedActivity,
  token: string | null,
): Promise<void> {
  if (token === null || observed.ended) return;
  if (grantIsFresh(observed.grant, token, Date.now())) return;
  const outcome = await runtime
    .runPromise(registerActivityToken(input, observed, token))
    .catch(() => "retry" as const);
  if (
    outcome === "superseded" ||
    observed.ended ||
    observedActivities.get(observed.id) !== observed
  ) {
    return;
  }
  if (outcome === "retry") {
    probeEnvironmentHttpOrigin(observed.environmentId);
    // Ending it now would cost the whole stretch of work: the environment starts one per stretch.
    const waited = Date.now() - observed.observedAt;
    if (observed.grant === undefined && waited > UNREGISTERED_ACTIVITY_GRACE_MS) {
      await endActivity(activity);
    }
    return;
  }
  if (outcome === "refused") {
    await endActivity(activity);
    return;
  }
  if (observed.latestToken === token) {
    observed.grant = outcome;
  }
}

/** Serializes per-activity token registrations so slow older tokens cannot clobber rotated ones. */
function scheduleKeepActivityRegistered(
  input: Context,
  activity: LiveActivity<AgentActivityProps>,
  observed: ObservedActivity,
  token: string | null,
): Promise<void> {
  if (token === null || observed.ended) return Promise.resolve();
  observed.latestToken = token;
  const next = observed.inFlight.then(async () => {
    if (
      observed.ended ||
      observedActivities.get(observed.id) !== observed ||
      observed.latestToken !== token
    ) {
      return;
    }
    await keepActivityRegistered(input, activity, observed, token);
  });
  observed.inFlight = next.catch(() => undefined);
  return next;
}

const reconcile = coalescedRun(async () => {
  const loaded = await getContext();
  if (loaded !== null) await reconcileLiveActivities(loaded);
});

async function endDuplicateActivities(
  activities: ReadonlyArray<LiveActivity<AgentActivityProps>>,
): Promise<ReadonlyArray<LiveActivity<AgentActivityProps>>> {
  if (activities.length < 2) return activities;
  const described = await Promise.all(
    activities.map(async (activity) => {
      const decoded = await activityEnvironment(activity);
      return Option.isNone(decoded)
        ? []
        : [
            {
              id: activity.getId(),
              updatedAt: "",
              ...decoded.value,
              hasGrant: observedActivities.get(activity.getId())?.grant !== undefined,
            },
          ];
    }),
  );
  const duplicates = duplicateActivityIds(described.flat());
  if (duplicates.size === 0) return activities;
  const affected = new Set(
    described
      .flat()
      .flatMap((activity) => (duplicates.has(activity.id) ? [activity.environmentId] : [])),
  );
  await Promise.all(
    activities.filter((activity) => duplicates.has(activity.getId())).map(endActivity),
  );
  // That environment holds one update grant, which may name a card that just ended.
  for (const observed of observedActivities.values()) {
    if (affected.has(observed.environmentId)) observed.grant = undefined;
  }
  return activities.filter((activity) => !duplicates.has(activity.getId()));
}

async function endNonHubActivities(nextHub: EnvironmentId | undefined): Promise<void> {
  if (Platform.OS !== "ios" || nextHub === undefined) return;
  const activities = getAgentLiveActivities();
  await Promise.all(
    activities.map(async (activity) => {
      const decoded = await activityEnvironment(activity);
      if (Option.isSome(decoded) && decoded.value.environmentId !== nextHub) {
        await endActivity(activity);
      }
    }),
  );
}

async function reconcileLiveActivities(input: Context): Promise<void> {
  if (Platform.OS !== "ios") return;
  const preferences = readAgentNotificationPreferences();
  const { ready, saved } = connectedEnvironments();
  if (preferences === null || !ready) return;
  const activities = await endDuplicateActivities(getAgentLiveActivities());
  const live = new Set(activities.map((activity) => activity.getId()));
  for (const [id, observed] of observedActivities) {
    if (!live.has(id)) {
      observed.ended = true;
      observed.unsubscribe();
      observedActivities.delete(id);
    }
  }
  await Promise.all(
    activities.map(async (activity) => {
      let observed = observedActivities.get(activity.getId());
      if (!observed) {
        const decoded = await activityEnvironment(activity);
        if (Option.isNone(decoded)) {
          await endActivity(activity);
          return;
        }
        const subscription = activity.addPushTokenListener((event) => {
          const current = observedActivities.get(activity.getId());
          if (current && event.pushToken) {
            void scheduleKeepActivityRegistered(input, activity, current, event.pushToken);
          }
        });
        observed = {
          id: activity.getId(),
          environmentId: decoded.value.environmentId as EnvironmentId,
          grant: undefined,
          observedAt: Date.now(),
          latestToken: null,
          inFlight: Promise.resolve(),
          ended: false,
          unsubscribe: () => subscription.remove(),
        };
        observedActivities.set(activity.getId(), observed);
      }
      if (!preferences.enabled || !preferences.activity || !saved.has(observed.environmentId)) {
        await endActivity(activity);
        return;
      }
      const token = await activity.getPushToken().catch(() => null);
      await scheduleKeepActivityRegistered(input, activity, observed, token);
    }),
  );
}

function observePreparedConnections(): () => void {
  const subscriptions = new Map<EnvironmentId, () => void>();
  let synced = "";
  const watch = () => {
    const { ready, saved, connected } = connectedEnvironments();
    for (const [environmentId, unsubscribe] of subscriptions) {
      if (!saved.has(environmentId)) {
        unsubscribe();
        subscriptions.delete(environmentId);
        lastPrepared.delete(environmentId);
      }
    }
    for (const environmentId of saved) {
      if (subscriptions.has(environmentId)) continue;
      subscriptions.set(
        environmentId,
        appAtomRegistry.subscribe(
          environmentSession.preparedConnectionValueAtom(environmentId),
          (prepared) => {
            if (Option.isNone(prepared)) {
              lastPrepared.delete(environmentId);
              return;
            }
            const previous = lastPrepared.get(environmentId);
            const changed =
              previous === undefined ||
              previous.httpBaseUrl !== prepared.value.httpBaseUrl ||
              bearerToken(previous) !== bearerToken(prepared.value);
            lastPrepared.set(environmentId, prepared.value);
            for (const waiter of preparedWaiters.get(environmentId) ?? []) waiter(prepared.value);
            if (changed) {
              void reconcile();
              requestSync();
            }
          },
          { immediate: true },
        ),
      );
    }
    // The catalog also changes with every connection's state; only its membership matters here.
    const membership = JSON.stringify([ready, [...saved].sort(), [...connected].sort()]);
    if (membership === synced) return;
    synced = membership;
    void reconcile();
    requestSync();
  };
  const unsubscribeCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, watch, {
    immediate: true,
  });
  return () => {
    unsubscribeCatalog();
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  };
}

/**
 * iOS wakes a suspended app in the background when a push starts a Live Activity, with nothing
 * for JS to listen to. The timer runs in any app state so that wake-up registers the activity.
 */
function reconcileLiveActivitiesPeriodically(): () => void {
  if (Platform.OS !== "ios") return () => undefined;
  const timer = setInterval(() => void reconcile(), LIVE_ACTIVITY_RECONCILE_MS);
  return () => clearInterval(timer);
}

function observeNotificationPreferences(): () => void {
  let synced = JSON.stringify(readAgentNotificationPreferences());
  let lastHubChoice = readAgentNotificationPreferences()?.activityHub;
  return appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
    const current = readAgentNotificationPreferences();
    const next = JSON.stringify(current);
    if (next === synced) return;
    synced = next;
    const nextChoice = current?.activityHub;
    if (nextChoice !== lastHubChoice) {
      lastHubChoice = nextChoice;
      const { saved } = connectedEnvironments();
      void endNonHubActivities(activityHubFor(nextChoice, saved));
    }
    void reconcile();
    requestSync();
  });
}

/** App-lifetime push registration with every saved environment. */
export function installAgentAwareness(): () => void {
  if (appAtomRegistry.get(agentAwarenessStatusAtom).unavailable !== null) return () => undefined;
  const disposers = [
    observePreparedConnections(),
    observeNotificationPreferences(),
    subscribeAppActive(requestSync),
    observeAgentLiveActivityStartToken((token) => {
      if (token === liveActivityStartToken) return;
      liveActivityStartToken = token;
      requestSync();
    }),
    (() => {
      // Reading the token during a sync fires this listener too, so only a new token counts.
      const subscription = Notifications.addPushTokenListener((token) => {
        if (token.data === notificationTokenSeen) return;
        notificationTokenSeen = typeof token.data === "string" ? token.data : null;
        requestSync();
      });
      return () => subscription.remove();
    })(),
    reconcileLiveActivitiesPeriodically(),
    // A card a push started has to reach its environment within the short wake-up iOS grants.
    observeAgentLiveActivityStarts(() => void reconcile()),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

export function retryAgentAwarenessEnvironment(environmentId: EnvironmentId): void {
  if (!readAgentNotificationPreferences()?.enabled) return;
  if (!connectedEnvironments().connected.includes(environmentId)) return;
  const current = appAtomRegistry.get(agentAwarenessStatusAtom).environments.get(environmentId);
  if (current === undefined || current._tag === "unreachable" || current._tag === "failed") {
    setEnvironmentStatus(environmentId, { _tag: "pending" });
  }
  probeEnvironmentHttpOrigin(environmentId);
  void reconcile();
  requestSync();
}

export async function sendAgentNotificationTest(
  environmentId: EnvironmentId,
): Promise<PushTestResult> {
  const loaded = await getContext();
  const prepared = lastPrepared.get(environmentId);
  if (loaded === null || !prepared) {
    return { outcome: "failed", detail: "Not connected to this environment." };
  }
  return runtime.runPromise(
    Effect.flatMap(environmentClient(prepared), (client) => client.sendTest(loaded.deviceId)).pipe(
      Effect.catch((error) =>
        Effect.succeed<PushTestResult>({ outcome: "failed", detail: error.message }),
      ),
    ),
  );
}
