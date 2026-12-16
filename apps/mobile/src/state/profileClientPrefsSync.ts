import {
  type ClientPrefBaseline,
  clientPrefValuesEqual,
  mergeClientPrefSnapshots,
  reconcileClientPrefsV2,
} from "@onicode/client-runtime/state/profileClientPrefs";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProfileId,
  type ProfileSyncReadClientPrefsV2Result,
  type ProfileSyncWriteClientPrefV2Item,
} from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { environmentPresentations } from "./presentation";
import {
  extractMobileSyncedPrefs,
  mobilePreferencesPatchFromSyncedMap,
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

/** Starts bidirectional Mobile V2 client preference sync across all connected Sync Profile hosts. */
export function startMobileClientPrefsSync(): () => void {
  let disposed = false;
  let applyingRemote = false;
  let reconcileInFlight = false;
  let reconcilePending = false;
  let baselineByProfile = new Map<ProfileId, ClientPrefBaseline>();
  let deviceOverrides = new Set<string>();
  let pendingWriteKeys = new Set<string>();
  let lastSyncedLocalValues: Record<string, unknown> | null = null;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let streamGatewayEnvId: EnvironmentId | null = null;
  let unsubscribeStream: (() => void) | null = null;

  const clientInstallId = `mobile-${Platform.OS}`;

  const writeItemsV2 = async (
    members: ReadonlyArray<MobileSyncCandidate>,
    items: ReadonlyArray<ProfileSyncWriteClientPrefV2Item>,
  ): Promise<boolean> => {
    for (const member of members) {
      const res = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.writeClientPrefsV2,
        {
          environmentId: member.environmentId,
          input: { clientInstallId, entries: items },
        },
        { reportFailure: false },
      );
      if (AsyncResult.isSuccess(res)) return true;
    }
    return false;
  };

  const syncStreamSubscription = (gatewayEnvId: EnvironmentId | null) => {
    if (gatewayEnvId === streamGatewayEnvId) return;
    unsubscribeStream?.();
    unsubscribeStream = null;
    streamGatewayEnvId = gatewayEnvId;
    if (gatewayEnvId === null || disposed) return;
    const streamAtom = profileSyncEnvironment.clientPrefsStream({
      environmentId: gatewayEnvId,
      input: { clientInstallId },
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
      syncStreamSubscription(null);
      return;
    }

    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    syncStreamSubscription(profileMembers[0]!.environmentId);

    const readResults = await Promise.all(
      profileMembers.map((member) =>
        runAtomCommand(
          appAtomRegistry,
          profileSyncEnvironment.readClientPrefsV2,
          { environmentId: member.environmentId, input: { clientInstallId } },
          { reportFailure: false },
        ),
      ),
    );
    const snapshots: Array<ProfileSyncReadClientPrefsV2Result> = [];
    for (const res of readResults) {
      if (AsyncResult.isSuccess(res)) snapshots.push(res.value);
    }
    if (snapshots.length === 0 || disposed) return;

    const merged = mergeClientPrefSnapshots(snapshots);
    const extracted = extractMobileSyncedPrefs(prefsResult.value);
    const filteredKeys = extracted.managedKeys.filter((key) => !pendingWriteKeys.has(key));
    const plan = reconcileClientPrefsV2({
      profileId: targetProfileId,
      nowMs: Date.now(),
      managedKeys: filteredKeys,
      localValues: extracted.localValues,
      defaults: extracted.defaults,
      baseline: baselineByProfile.get(targetProfileId) ?? null,
      remoteEntries: merged.entries,
      remoteDeviceOverrides: merged.deviceOverrides,
    });

    if (Object.keys(plan.applyToLocal).length > 0) {
      const patch = mobilePreferencesPatchFromSyncedMap(plan.applyToLocal);
      if (Object.keys(patch).length > 0) {
        applyingRemote = true;
        try {
          await runAtomCommand(appAtomRegistry, saveMobilePreferences, patch, {
            reportFailure: false,
          });
        } finally {
          applyingRemote = false;
        }
      }
    }

    if (plan.writeItems.length > 0) {
      await writeItemsV2(profileMembers, plan.writeItems);
    }

    deviceOverrides = new Set(plan.activeDeviceOverrideKeys);
    baselineByProfile.set(targetProfileId, plan.nextBaseline);
    const afterPrefs = appAtomRegistry.get(mobilePreferencesAtom);
    if (AsyncResult.isSuccess(afterPrefs)) {
      lastSyncedLocalValues = extractMobileSyncedPrefs(afterPrefs.value).localValues;
    }
  };

  const reconcileNow = () => {
    if (disposed) return;
    if (reconcileInFlight) {
      reconcilePending = true;
      return;
    }
    reconcileInFlight = true;
    void runReconcile().finally(() => {
      reconcileInFlight = false;
      if (!disposed && reconcilePending) {
        reconcilePending = false;
        reconcileNow();
      }
    });
  };

  const flushLocalWrites = async () => {
    if (disposed || pendingWriteKeys.size === 0) return;
    const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(prefsResult)) return;
    const candidates = appAtomRegistry.get(mobileClientPrefsCandidatesAtom);
    if (candidates.length === 0) return;

    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    const keys = [...pendingWriteKeys];
    pendingWriteKeys = new Set();

    const extracted = extractMobileSyncedPrefs(prefsResult.value);
    const items: Array<ProfileSyncWriteClientPrefV2Item> = [];
    for (const key of keys) {
      if (!Object.hasOwn(extracted.localValues, key)) continue;
      items.push({
        key,
        value: extracted.localValues[key],
        scope: deviceOverrides.has(key) ? "device" : "profile",
      });
    }
    if (items.length === 0) return;
    const ok = await writeItemsV2(profileMembers, items);
    if (!ok) {
      for (const item of items) pendingWriteKeys.add(item.key);
    }
  };

  const scheduleFlush = () => {
    if (disposed || writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void flushLocalWrites();
    }, WRITE_DEBOUNCE_MS);
  };

  const unsubCandidates = appAtomRegistry.subscribe(mobileClientPrefsCandidatesAtom, () => {
    reconcileNow();
  });
  const unsubPrefs = appAtomRegistry.subscribe(mobilePreferencesAtom, (result) => {
    if (!AsyncResult.isSuccess(result)) return;
    if (applyingRemote) return;
    const nextLocal = extractMobileSyncedPrefs(result.value).localValues;
    if (lastSyncedLocalValues === null) {
      lastSyncedLocalValues = nextLocal;
      reconcileNow();
      return;
    }
    let changed = false;
    for (const [key, value] of Object.entries(nextLocal)) {
      if (!clientPrefValuesEqual(lastSyncedLocalValues[key], value)) {
        pendingWriteKeys.add(key);
        changed = true;
      }
    }
    lastSyncedLocalValues = nextLocal;
    if (changed) scheduleFlush();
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
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes mobile preferences to the live Profile Sync V2 stream for app lifetime
  useEffect(() => startMobileClientPrefsSync(), []);
  return null;
}
