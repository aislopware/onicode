import {
  type ClientPrefBaseline,
  clientPrefValuesEqual,
  mergeClientPrefSnapshots,
  reconcileClientPrefs,
} from "@onicode/client-runtime/state/profileClientPrefs";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  clientPrefScopeForKey,
  type EnvironmentId,
  type ProfileId,
  type ProfileSyncReadClientPrefsResult,
  type ProfileSyncWriteClientPrefItem,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import * as Runtime from "../lib/runtime";
import * as MobileDatabase from "../persistence/mobile-database";
import * as MobileStorage from "../persistence/mobile-storage";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { environmentPresentations } from "./presentation";
import {
  extractMobileSyncedPrefs,
  mobilePreferencesPatchFromSyncedMap,
  nextMobileFlushRetryDelayMs,
} from "./profileClientPrefsSync.logic";
import { profileSyncEnvironment } from "./profileSync";
import { environmentSession, sessionHasScope } from "./session";

export { extractMobileSyncedPrefs, mobilePreferencesPatchFromSyncedMap };

const WRITE_DEBOUNCE_MS = 450;
const SAFETY_POLL_MS = 5 * 60_000;

interface MobileSyncCandidate {
  readonly environmentId: EnvironmentId;
  readonly profileId: ProfileId;
  readonly generation: number;
  readonly feedSeq: number | null;
}

interface PersistedMobileProfileSyncState {
  readonly baseline: ClientPrefBaseline;
  readonly deviceOverrides: ReadonlyArray<string>;
}

const mobileClientPrefsCandidatesAtom = Atom.make((get): ReadonlyArray<MobileSyncCandidate> => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const candidates: Array<MobileSyncCandidate> = [];
  for (const [environmentId, presentation] of presentations.entries()) {
    if (presentation.connection.phase !== "connected") continue;
    if (presentation.serverConfig === null) continue;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthSettingsWriteScope)) continue;
    const statusResult = get(profileSyncEnvironment.status({ environmentId, input: {} }));
    const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
    const profileId =
      status !== null ? status.profileId : (presentation.serverConfig.profileId ?? null);
    if (profileId === null) continue;
    const stateResult = get(environmentCatalog.stateAtom(environmentId));
    candidates.push({
      environmentId,
      profileId,
      generation: AsyncResult.isSuccess(stateResult) ? stateResult.value.generation : 0,
      feedSeq: status?.feedSeq ?? null,
    });
  }
  return [...candidates].sort((left, right) =>
    left.environmentId.localeCompare(right.environmentId),
  );
}).pipe(Atom.withLabel("mobile-profile-sync:client-prefs-candidates"));

async function loadMobileClientInstallId(): Promise<string | null> {
  const deviceId = await Runtime.runtime
    .runPromise(
      MobileStorage.MobileStorage.pipe(
        Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
      ),
    )
    .catch(() => null);
  const sanitized = deviceId?.replace(/[^a-zA-Z0-9._-]/g, "");
  if (sanitized && sanitized.length > 0) {
    return `mobile-${Platform.OS}-${sanitized}`.slice(0, 64);
  }
  return null;
}

async function loadPersistedProfileState(
  profileId: ProfileId,
): Promise<
  | { readonly ok: true; readonly state: PersistedMobileProfileSyncState | null }
  | { readonly ok: false }
> {
  let raw: Option.Option<string>;
  try {
    raw = await Runtime.runtime.runPromise(
      MobileDatabase.MobileDatabase.pipe(
        Effect.flatMap((db) => db.loadProfileClientPrefsState(profileId)),
      ),
    );
  } catch {
    return { ok: false };
  }
  if (Option.isNone(raw)) return { ok: true, state: null };
  try {
    const parsed = JSON.parse(raw.value) as Partial<PersistedMobileProfileSyncState>;
    if (
      typeof parsed.baseline === "object" &&
      parsed.baseline !== null &&
      Array.isArray(parsed.deviceOverrides)
    ) {
      return {
        ok: true,
        state: {
          baseline: parsed.baseline,
          deviceOverrides: parsed.deviceOverrides.filter((k): k is string => typeof k === "string"),
        },
      };
    }
  } catch {}
  return { ok: true, state: null };
}

async function savePersistedProfileState(
  profileId: ProfileId,
  baseline: ClientPrefBaseline,
  deviceOverrides: ReadonlySet<string>,
): Promise<void> {
  const payload = JSON.stringify({
    baseline,
    deviceOverrides: [...deviceOverrides],
  } satisfies PersistedMobileProfileSyncState);
  await Runtime.runtime
    .runPromise(
      MobileDatabase.MobileDatabase.pipe(
        Effect.flatMap((db) => db.saveProfileClientPrefsState(profileId, payload, Date.now())),
      ),
    )
    .catch(() => undefined);
}

/** Starts bidirectional Mobile client preference sync across all connected Sync Profile hosts. */
export function startMobileClientPrefsSync(): () => void {
  let disposed = false;
  let applyingRemote = false;
  let reconcileInFlight = false;
  let reconcilePending = false;
  let syncQueue: Promise<void> = Promise.resolve();
  let clientInstallId: string | null = null;
  const baselineByProfile = new Map<ProfileId, ClientPrefBaseline>();
  const deviceOverridesByProfile = new Map<ProfileId, Set<string>>();
  const loadedProfiles = new Set<ProfileId>();
  let activeProfileId: ProfileId | null = null;
  let lastProfileId: ProfileId | null = null;
  let pendingWriteProfileId: ProfileId | null = null;
  let pendingWriteKeys = new Set<string>();
  const inFlightWriteKeys = new Set<string>();
  let lastSyncedLocalValues: Record<string, unknown> | null = null;
  let consecutiveFlushFailures = 0;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let streamGatewayEnvId: EnvironmentId | null = null;
  let unsubscribeStream: (() => void) | null = null;

  const enqueueSyncWork = (work: () => Promise<void>): Promise<void> => {
    const next = syncQueue.then(work, work);
    syncQueue = next.catch(() => undefined);
    return next;
  };

  const ensureClientInstallId = async (): Promise<string | null> => {
    if (clientInstallId !== null) return clientInstallId;
    clientInstallId = await loadMobileClientInstallId();
    return clientInstallId;
  };

  const ensureProfileHydrated = async (profileId: ProfileId): Promise<boolean> => {
    if (loadedProfiles.has(profileId)) return true;
    const loaded = await loadPersistedProfileState(profileId);
    if (!loaded.ok) return false;
    loadedProfiles.add(profileId);
    if (loaded.state !== null) {
      baselineByProfile.set(profileId, loaded.state.baseline);
      deviceOverridesByProfile.set(profileId, new Set(loaded.state.deviceOverrides));
    }
    return true;
  };

  const writeItems = async (
    installId: string,
    members: ReadonlyArray<MobileSyncCandidate>,
    items: ReadonlyArray<ProfileSyncWriteClientPrefItem>,
  ): Promise<boolean> => {
    for (const member of members) {
      const res = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.writeClientPrefs,
        {
          environmentId: member.environmentId,
          input: { clientInstallId: installId, entries: items },
        },
        { reportFailure: false },
      );
      if (AsyncResult.isSuccess(res)) return true;
    }
    return false;
  };

  const syncStreamSubscription = (gatewayEnvId: EnvironmentId | null, installId: string | null) => {
    if (gatewayEnvId === streamGatewayEnvId) return;
    unsubscribeStream?.();
    unsubscribeStream = null;
    streamGatewayEnvId = gatewayEnvId;
    if (gatewayEnvId === null || installId === null || disposed) return;
    const streamAtom = profileSyncEnvironment.clientPrefsStream({
      environmentId: gatewayEnvId,
      input: { clientInstallId: installId },
    });
    let lastEventSeq = -1;
    unsubscribeStream = appAtomRegistry.subscribe(
      streamAtom,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        if (result.value.feedSeq > lastEventSeq) {
          lastEventSeq = result.value.feedSeq;
          reconcileNow();
        }
      },
      { immediate: true },
    );
  };

  const runReconcile = async () => {
    if (disposed) return;
    const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(prefsResult)) return;
    const candidates = appAtomRegistry.get(mobileClientPrefsCandidatesAtom);
    if (candidates.length === 0) {
      syncStreamSubscription(null, null);
      activeProfileId = null;
      return;
    }

    const installId = await ensureClientInstallId();
    if (installId === null || disposed) return;

    const targetProfileId = candidates[0]!.profileId;
    if (
      (activeProfileId !== null && activeProfileId !== targetProfileId) ||
      (lastProfileId !== null && lastProfileId !== targetProfileId) ||
      (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfileId)
    ) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
    }
    activeProfileId = targetProfileId;
    lastProfileId = targetProfileId;
    if (!(await ensureProfileHydrated(targetProfileId)) || disposed) return;

    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    syncStreamSubscription(profileMembers[0]!.environmentId, installId);

    const readResults = await Promise.all(
      profileMembers.map((member) =>
        runAtomCommand(
          appAtomRegistry,
          profileSyncEnvironment.readClientPrefs,
          { environmentId: member.environmentId, input: { clientInstallId: installId } },
          { reportFailure: false },
        ),
      ),
    );
    const snapshots: Array<ProfileSyncReadClientPrefsResult> = [];
    for (const res of readResults) {
      if (AsyncResult.isSuccess(res)) snapshots.push(res.value);
    }
    if (snapshots.length === 0 || disposed) return;

    const baseline = baselineByProfile.get(targetProfileId) ?? null;
    // Defer first-join migration when any connected profile member failed to answer so an
    // incomplete read never treats a peer's existing profile preferences as absent.
    if (baseline === null && snapshots.length < profileMembers.length) {
      return;
    }

    const merged = mergeClientPrefSnapshots(snapshots);
    const latestPrefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(latestPrefsResult)) return;
    const extracted = extractMobileSyncedPrefs(latestPrefsResult.value);
    // Never allow pre-join pending writes to bypass first-join non-destructive migration.
    if (baseline === null) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
    }
    const filteredKeys = extracted.managedKeys.filter(
      (key) => !pendingWriteKeys.has(key) && !inFlightWriteKeys.has(key),
    );
    const plan = reconcileClientPrefs({
      profileId: targetProfileId,
      nowMs: Date.now(),
      managedKeys: filteredKeys,
      localValues: extracted.localValues,
      defaults: extracted.defaults,
      baseline,
      remoteEntries: merged.entries,
      remoteDeviceOverrides: merged.deviceOverrides,
    });

    if (plan.writeItems.length > 0) {
      const writeOk = await writeItems(installId, profileMembers, plan.writeItems);
      if (!writeOk || disposed) return;
    }

    // Re-check live local state after async network writes so edits made during `writeItems`
    // are never overwritten by a stale pull plan.
    const postWritePrefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(postWritePrefsResult) || disposed) return;
    const postWriteLocal = extractMobileSyncedPrefs(postWritePrefsResult.value).localValues;
    const interveningEditedKeys = new Set<string>();
    const safeApplyToLocal: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(plan.applyToLocal)) {
      if (
        pendingWriteKeys.has(key) ||
        inFlightWriteKeys.has(key) ||
        !clientPrefValuesEqual(postWriteLocal[key], extracted.localValues[key])
      ) {
        interveningEditedKeys.add(key);
        continue;
      }
      safeApplyToLocal[key] = value;
    }

    if (Object.keys(safeApplyToLocal).length > 0) {
      const patch = mobilePreferencesPatchFromSyncedMap(
        safeApplyToLocal,
        postWritePrefsResult.value,
      );
      if (Object.keys(patch).length > 0) {
        applyingRemote = true;
        let saveOk = false;
        try {
          const saveRes = await runAtomCommand(appAtomRegistry, saveMobilePreferences, patch, {
            reportFailure: false,
          });
          saveOk = AsyncResult.isSuccess(saveRes);
        } finally {
          applyingRemote = false;
        }
        if (!saveOk || disposed) return;
      }
    }

    const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...plan.nextBaseline };
    for (const skippedKey of interveningEditedKeys) {
      if (baseline !== null && Object.hasOwn(baseline, skippedKey)) {
        nextBaseline[skippedKey] = baseline[skippedKey]!;
      } else {
        delete nextBaseline[skippedKey];
      }
    }

    // Preserve device-override membership for keys skipped due to pending, in-flight, or intervening edits.
    const previousOverrides = deviceOverridesByProfile.get(targetProfileId) ?? new Set<string>();
    const nextOverrides = new Set(plan.activeDeviceOverrideKeys);
    for (const skippedKey of pendingWriteKeys) {
      if (previousOverrides.has(skippedKey)) nextOverrides.add(skippedKey);
    }
    for (const skippedKey of inFlightWriteKeys) {
      if (previousOverrides.has(skippedKey)) nextOverrides.add(skippedKey);
    }
    for (const skippedKey of interveningEditedKeys) {
      if (previousOverrides.has(skippedKey)) nextOverrides.add(skippedKey);
    }
    deviceOverridesByProfile.set(targetProfileId, nextOverrides);
    baselineByProfile.set(targetProfileId, nextBaseline);
    await savePersistedProfileState(targetProfileId, nextBaseline, nextOverrides);
    const afterPrefs = appAtomRegistry.get(mobilePreferencesAtom);
    if (AsyncResult.isSuccess(afterPrefs)) {
      lastSyncedLocalValues = extractMobileSyncedPrefs(afterPrefs.value).localValues;
    }

    if (interveningEditedKeys.size > 0) {
      reconcileNow();
    }
    if (pendingWriteKeys.size > 0) {
      scheduleFlush();
    }
  };

  const reconcileNow = () => {
    if (disposed) return;
    if (reconcileInFlight) {
      reconcilePending = true;
      return;
    }
    reconcileInFlight = true;
    void enqueueSyncWork(async () => {
      try {
        await runReconcile();
      } finally {
        reconcileInFlight = false;
        if (!disposed && reconcilePending) {
          reconcilePending = false;
          reconcileNow();
        }
      }
    });
  };

  const flushLocalWrites = async () => {
    if (disposed || pendingWriteKeys.size === 0) return;
    const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(prefsResult)) return;
    const candidates = appAtomRegistry.get(mobileClientPrefsCandidatesAtom);
    if (candidates.length === 0) return;

    const installId = await ensureClientInstallId();
    if (installId === null || disposed) return;

    const targetProfileId = candidates[0]!.profileId;
    if (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfileId) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
      return;
    }
    if (!(await ensureProfileHydrated(targetProfileId)) || disposed) return;

    const existingBaseline = baselineByProfile.get(targetProfileId);
    // Keep edits queued until first-join reconciliation succeeds so flush cannot bypass
    // non-destructive first-join migration and overwrite existing profile preferences.
    if (existingBaseline === undefined) {
      reconcileNow();
      return;
    }

    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    const keys = [...pendingWriteKeys];
    pendingWriteKeys = new Set();
    pendingWriteProfileId = null;
    for (const key of keys) inFlightWriteKeys.add(key);

    try {
      const extracted = extractMobileSyncedPrefs(prefsResult.value);
      const profileOverrides = deviceOverridesByProfile.get(targetProfileId) ?? new Set<string>();
      const items: Array<ProfileSyncWriteClientPrefItem> = [];
      for (const key of keys) {
        if (!Object.hasOwn(extracted.localValues, key)) continue;
        const prefScope = clientPrefScopeForKey(key);
        if (
          prefScope === "local" ||
          prefScope === "seed-once" ||
          prefScope === "most-private-wins"
        ) {
          continue;
        }
        items.push({
          key,
          value: extracted.localValues[key],
          scope: profileOverrides.has(key) ? "device" : "profile",
        });
      }
      if (items.length === 0) return;
      const ok = await writeItems(installId, profileMembers, items);
      if (!ok) {
        for (const item of items) pendingWriteKeys.add(item.key);
        pendingWriteProfileId = targetProfileId;
        const retryDelayMs = nextMobileFlushRetryDelayMs(consecutiveFlushFailures);
        consecutiveFlushFailures += 1;
        if (retryDelayMs !== null) {
          scheduleFlush(retryDelayMs);
        }
        return;
      }
      consecutiveFlushFailures = 0;

      const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...existingBaseline };
      for (const item of items) {
        const prev = nextBaseline[item.key];
        nextBaseline[item.key] = {
          value: item.value,
          hlcWall: prev?.hlcWall ?? 0,
          hlcCnt: prev?.hlcCnt ?? 0,
          ...(prev?.originMemberId !== undefined ? { originMemberId: prev.originMemberId } : {}),
          source: item.scope === "device" ? "device" : "profile",
        };
      }
      baselineByProfile.set(targetProfileId, nextBaseline);
      await savePersistedProfileState(targetProfileId, nextBaseline, profileOverrides);
    } finally {
      for (const key of keys) inFlightWriteKeys.delete(key);
    }
  };

  const scheduleFlush = (delayMs: number = WRITE_DEBOUNCE_MS) => {
    if (disposed || writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void enqueueSyncWork(flushLocalWrites);
    }, delayMs);
  };

  const unsubCandidates = appAtomRegistry.subscribe(mobileClientPrefsCandidatesAtom, () => {
    consecutiveFlushFailures = 0;
    reconcileNow();
  });
  const unsubPrefs = appAtomRegistry.subscribe(mobilePreferencesAtom, (result) => {
    if (!AsyncResult.isSuccess(result)) return;
    const nextLocal = extractMobileSyncedPrefs(result.value).localValues;
    if (applyingRemote) {
      lastSyncedLocalValues = nextLocal;
      return;
    }
    if (lastSyncedLocalValues === null) {
      lastSyncedLocalValues = nextLocal;
      reconcileNow();
      return;
    }
    let changed = false;
    let needsReconcile = false;
    for (const [key, value] of Object.entries(nextLocal)) {
      const prefScope = clientPrefScopeForKey(key);
      if (prefScope === "local" || prefScope === "seed-once") continue;
      if (!clientPrefValuesEqual(lastSyncedLocalValues[key], value)) {
        if (prefScope === "most-private-wins") {
          needsReconcile = true;
          continue;
        }
        const targetProfile = activeProfileId ?? lastProfileId;
        if (targetProfile === null) continue;
        if (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfile) {
          pendingWriteKeys = new Set();
        }
        pendingWriteProfileId = targetProfile;
        pendingWriteKeys.add(key);
        changed = true;
      }
    }
    lastSyncedLocalValues = nextLocal;
    if (needsReconcile) reconcileNow();
    if (changed) {
      consecutiveFlushFailures = 0;
      scheduleFlush();
    }
  });
  const appStateSub = AppState.addEventListener("change", (state) => {
    if (state === "active") reconcileNow();
  });
  const pollTimer = setInterval(() => {
    reconcileNow();
  }, SAFETY_POLL_MS);

  reconcileNow();

  return () => {
    disposed = true;
    unsubscribeStream?.();
    unsubscribeStream = null;
    streamGatewayEnvId = null;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    clearInterval(pollTimer);
    appStateSub.remove();
    unsubCandidates();
    unsubPrefs();
  };
}

/** Headless coordinator mounted inside `AppContent` to keep Mobile preferences synced live. */
export function ProfileClientPrefsSyncCoordinator() {
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes mobile preferences to the live Profile Sync client-prefs stream for app lifetime
  useEffect(() => startMobileClientPrefsSync(), []);
  return null;
}
