import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  CLIENT_SETTINGS_SYNC,
  type ClientSettings,
  type ClientSettingsPatch,
  type EnvironmentId,
  type ProfileId,
  type ProfileSyncClientPrefEntry,
  type ProfileSyncWriteClientPrefItem,
} from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  applySyncedClientSettingsPatch,
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettingsHydration,
  subscribeLocalClientSettingsPatches,
} from "../hooks/useSettings";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { DesktopClientSyncShadow, DesktopClientSyncShadowEntry } from "../vite-env";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { profileSyncEnvironment } from "./profileSync";
import { environmentSession, sessionHasScope } from "./session";

const SHADOW_STORAGE_KEY = "onicode:client-sync-shadow:v1";
const WRITE_DEBOUNCE_MS = 400;
const PULL_POLL_MS = 60_000;

const SHARED_CLIENT_SETTING_KEYS: ReadonlyArray<keyof ClientSettings> = (
  Object.keys(CLIENT_SETTINGS_SYNC) as Array<keyof ClientSettings>
).filter((key) => CLIENT_SETTINGS_SYNC[key] === "shared");

const SHARED_CLIENT_SETTING_KEY_SET = new Set<string>(SHARED_CLIENT_SETTING_KEYS);

function isSharedClientSettingKey(key: string): key is keyof ClientSettings {
  return SHARED_CLIENT_SETTING_KEY_SET.has(key);
}

/** Stable deterministic fingerprint for comparing local client setting values against shadow state. */
function hashClientPrefValue(value: unknown): string {
  const canonical = canonicalJson(value);
  let hash = 2166136261;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16).padStart(8, "0")}:${canonical.length}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function compareHlc(
  left: Pick<DesktopClientSyncShadowEntry, "hlcWall" | "hlcCnt">,
  right: Pick<DesktopClientSyncShadowEntry, "hlcWall" | "hlcCnt">,
): number {
  if (left.hlcWall !== right.hlcWall) return left.hlcWall - right.hlcWall;
  return left.hlcCnt - right.hlcCnt;
}

function emptyShadow(profileId: ProfileId | null): DesktopClientSyncShadow {
  return { version: 1, profileId, keys: {} };
}

export function sameClientSyncShadow(
  left: DesktopClientSyncShadow | null,
  right: DesktopClientSyncShadow,
): boolean {
  if (left === null) return false;
  if (left.version !== right.version || left.profileId !== right.profileId) return false;
  const leftKeys = Object.keys(left.keys);
  const rightKeys = Object.keys(right.keys);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const leftEntry = left.keys[key];
    const rightEntry = right.keys[key];
    if (
      leftEntry === undefined ||
      rightEntry === undefined ||
      leftEntry.hlcWall !== rightEntry.hlcWall ||
      leftEntry.hlcCnt !== rightEntry.hlcCnt ||
      leftEntry.valueHash !== rightEntry.valueHash
    ) {
      return false;
    }
  }
  return true;
}

async function readShadow(): Promise<DesktopClientSyncShadow | null> {
  const desktopRead = window.desktopBridge?.getClientSyncShadow;
  if (desktopRead) {
    try {
      return await desktopRead();
    } catch {
      return null;
    }
  }
  try {
    const raw = window.localStorage.getItem(SHADOW_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      parsed.version === 1 &&
      "keys" in parsed &&
      typeof parsed.keys === "object" &&
      parsed.keys !== null
    ) {
      return parsed as DesktopClientSyncShadow;
    }
  } catch {}
  return null;
}

async function writeShadow(shadow: DesktopClientSyncShadow): Promise<void> {
  const desktopWrite = window.desktopBridge?.setClientSyncShadow;
  if (desktopWrite) {
    try {
      await desktopWrite(shadow);
      return;
    } catch {}
  }
  try {
    window.localStorage.setItem(SHADOW_STORAGE_KEY, JSON.stringify(shadow));
  } catch {}
}

async function writeShadowIfChanged(
  previousShadow: DesktopClientSyncShadow | null,
  nextShadow: DesktopClientSyncShadow,
): Promise<boolean> {
  if (sameClientSyncShadow(previousShadow, nextShadow)) {
    return false;
  }
  await writeShadow(nextShadow);
  return true;
}

interface ClientPrefSyncPlan {
  readonly applyToLocal: ClientSettingsPatch;
  readonly pushToRemote: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
  readonly nextShadow: DesktopClientSyncShadow;
}

/**
 * Pure three-way reconciliation between local client settings, persisted `client_sync_shadow`,
 * and remote profile entries (only keys marked `"shared"` in `CLIENT_SETTINGS_SYNC`).
 */
function reconcileClientPrefsWithShadow(input: {
  readonly profileId: ProfileId;
  readonly localSettings: ClientSettings;
  readonly shadow: DesktopClientSyncShadow | null;
  readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>>;
  /** Keys edited locally while a pull was in flight; never overwrite them with remote values. */
  readonly pendingKeys?: ReadonlySet<keyof ClientSettings>;
}): ClientPrefSyncPlan {
  const activeShadow =
    input.shadow !== null && input.shadow.profileId === input.profileId
      ? input.shadow
      : emptyShadow(input.profileId);

  const applyToLocal: Record<string, unknown> = {};
  const pushToRemote: ProfileSyncWriteClientPrefItem[] = [];
  const nextKeys: Record<string, DesktopClientSyncShadowEntry> = { ...activeShadow.keys };

  for (const key of SHARED_CLIENT_SETTING_KEYS) {
    // Protect keys with queued local edits made while the pull was in flight so the pending flush pushes them intact.
    if (input.pendingKeys?.has(key) === true) {
      continue;
    }
    const localValue = input.localSettings[key];
    const localHash = hashClientPrefValue(localValue);
    const shadowEntry = activeShadow.keys[key];
    const remoteEntry = input.remoteEntries[key];

    if (remoteEntry === undefined) {
      if (shadowEntry === undefined || shadowEntry.valueHash !== localHash) {
        pushToRemote.push({ key, value: localValue });
        nextKeys[key] = {
          hlcWall: shadowEntry?.hlcWall ?? 0,
          hlcCnt: shadowEntry?.hlcCnt ?? 0,
          valueHash: localHash,
        };
      }
      continue;
    }

    const remoteHash = hashClientPrefValue(remoteEntry.value);
    const remoteIsNewer = shadowEntry === undefined || compareHlc(remoteEntry, shadowEntry) > 0;
    const localChangedOffline = shadowEntry !== undefined && shadowEntry.valueHash !== localHash;

    if (localChangedOffline && !remoteIsNewer) {
      pushToRemote.push({ key, value: localValue });
      nextKeys[key] = {
        hlcWall: remoteEntry.hlcWall,
        hlcCnt: remoteEntry.hlcCnt,
        valueHash: localHash,
      };
      continue;
    }

    if (remoteHash !== localHash) {
      applyToLocal[key] = remoteEntry.value;
    }
    nextKeys[key] = {
      hlcWall: remoteEntry.hlcWall,
      hlcCnt: remoteEntry.hlcCnt,
      valueHash: remoteHash,
    };
  }

  return {
    applyToLocal: applyToLocal as ClientSettingsPatch,
    pushToRemote,
    nextShadow: {
      version: 1,
      profileId: input.profileId,
      keys: nextKeys,
    },
  };
}

function reconcilePostWriteReadback(input: {
  readonly pushed: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
  readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>> | null;
  readonly baseKeys: Readonly<Record<string, DesktopClientSyncShadowEntry>>;
  readonly pendingKeys: ReadonlySet<keyof ClientSettings>;
  readonly fallbackWall: number;
}): {
  readonly nextKeys: Record<string, DesktopClientSyncShadowEntry>;
  readonly concurrentRemotePatch: ClientSettingsPatch;
} {
  const nextKeys: Record<string, DesktopClientSyncShadowEntry> = { ...input.baseKeys };
  const concurrentRemotePatch: Record<string, unknown> = {};

  for (const item of input.pushed) {
    const pushedHash = hashClientPrefValue(item.value);
    const remote = input.remoteEntries?.[item.key];
    if (remote !== undefined) {
      const remoteHash = hashClientPrefValue(remote.value);
      if (
        remoteHash !== pushedHash &&
        isSharedClientSettingKey(item.key) &&
        !input.pendingKeys.has(item.key)
      ) {
        concurrentRemotePatch[item.key] = remote.value;
      }
      nextKeys[item.key] = {
        hlcWall: remote.hlcWall,
        hlcCnt: remote.hlcCnt,
        valueHash: remoteHash,
      };
    } else {
      const previousEntry = nextKeys[item.key];
      nextKeys[item.key] = {
        hlcWall: Math.max(previousEntry?.hlcWall ?? 0, input.fallbackWall),
        hlcCnt: 0,
        valueHash: pushedHash,
      };
    }
  }

  return {
    nextKeys,
    concurrentRemotePatch: concurrentRemotePatch as ClientSettingsPatch,
  };
}

export function reconcileMultiWriterReadback(input: {
  readonly batches: ReadonlyArray<{
    readonly pushed: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
    readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>> | null;
  }>;
  readonly baseKeys: Readonly<Record<string, DesktopClientSyncShadowEntry>>;
  readonly pendingKeys: ReadonlySet<keyof ClientSettings>;
  readonly fallbackWall: number;
}): {
  readonly nextKeys: Record<string, DesktopClientSyncShadowEntry>;
  readonly concurrentRemotePatch: ClientSettingsPatch;
} {
  let nextKeys: Record<string, DesktopClientSyncShadowEntry> = { ...input.baseKeys };
  const concurrentRemotePatch: Record<string, unknown> = {};
  for (const batch of input.batches) {
    if (batch.pushed.length === 0) continue;
    const step = reconcilePostWriteReadback({
      pushed: batch.pushed,
      remoteEntries: batch.remoteEntries,
      baseKeys: nextKeys,
      pendingKeys: input.pendingKeys,
      fallbackWall: input.fallbackWall,
    });
    nextKeys = step.nextKeys;
    Object.assign(concurrentRemotePatch, step.concurrentRemotePatch);
  }
  return {
    nextKeys,
    concurrentRemotePatch: concurrentRemotePatch as ClientSettingsPatch,
  };
}

interface SyncCandidate {
  readonly environmentId: EnvironmentId;
  readonly profileId: ProfileId;
  readonly isPrimary: boolean;
  readonly generation: number;
  readonly lastReconciledAt: string | null;
  readonly feedSeq: number | null;
}

const clientPrefsSyncCandidatesAtom = Atom.make((get): ReadonlyArray<SyncCandidate> => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  const candidates: SyncCandidate[] = [];
  for (const [environmentId, presentation] of presentations.entries()) {
    if (presentation.connection.phase !== "connected") continue;
    if (presentation.serverConfig === null) continue;
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(sessionResult, AuthSettingsWriteScope)) continue;
    const statusResult = get(profileSyncEnvironment.status({ environmentId, input: {} }));
    const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
    const profileId =
      status !== null ? status.profileId : (presentation.serverConfig?.profileId ?? null);
    if (profileId === null) continue;
    const connectionState = get(environmentCatalog.stateAtom(environmentId));
    candidates.push({
      environmentId,
      profileId,
      isPrimary: environmentId === primaryId,
      generation: AsyncResult.isSuccess(connectionState) ? connectionState.value.generation : 0,
      lastReconciledAt: status?.lastReconciledAt ?? null,
      feedSeq: status?.feedSeq ?? null,
    });
  }
  // Prefer the local primary environment when enabled; fall back cleanly to any connected profile member in remote-only mode.
  return candidates.toSorted((left, right) => Number(right.isPrimary) - Number(left.isPrimary));
}).pipe(Atom.withLabel("web-profile-sync:client-prefs-candidates"));

/** Starts bidirectional Desktop client preference sync with per-key shadow and failover across profile members. */
export function startClientPrefsSync(): () => void {
  let disposed = false;
  let syncPolicyAllowed: boolean | null = null;
  let lastReconciledKey = "";
  let reconcileInFlight = false;
  let reconcilePending = false;
  let reconcilePendingForce = false;
  let syncQueue: Promise<void> = Promise.resolve();
  let pendingWriteKeys = new Set<keyof ClientSettings>();
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  const writeEntries = async (
    writer: SyncCandidate,
    entries: ReadonlyArray<ProfileSyncWriteClientPrefItem>,
  ): Promise<boolean> => {
    const result = await runAtomCommand(
      appAtomRegistry,
      profileSyncEnvironment.writeClientPrefs,
      { environmentId: writer.environmentId, input: { entries } },
      { reportFailure: false },
    );
    return AsyncResult.isSuccess(result);
  };

  const enqueueSyncWork = (work: () => Promise<void>): Promise<void> => {
    const next = syncQueue.then(work, work);
    syncQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const isAllowedByPolicy = async (): Promise<boolean> => {
    if (syncPolicyAllowed !== null) return syncPolicyAllowed;
    const getPolicy = window.desktopBridge?.getSyncPolicy;
    if (!getPolicy) {
      syncPolicyAllowed = true;
      return true;
    }
    try {
      const policy = await getPolicy();
      syncPolicyAllowed = policy.enabled;
      return syncPolicyAllowed;
    } catch {
      return false;
    }
  };

  const runReconcile = async (force: boolean) => {
    if (disposed || !isClientSettingsHydrated()) return;
    if (!(await isAllowedByPolicy()) || disposed) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) return;

    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter(
      (candidate) => candidate.profileId === targetProfileId,
    );
    const reconcileKey = `${targetProfileId}:${profileMembers
      .map(
        (entry) =>
          `${entry.environmentId}@${entry.generation}:${entry.feedSeq ?? ""}:${entry.lastReconciledAt ?? ""}`,
      )
      .join(",")}`;
    if (!force && reconcileKey === lastReconciledKey) return;

    let succeeded = false;
    await ensureClientSettingsHydrated().catch(() => undefined);
    const shadow = await readShadow();

    for (const member of profileMembers) {
      if (disposed) break;
      const readResult = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.readClientPrefs,
        { environmentId: member.environmentId, input: {} },
        { reportFailure: false },
      );
      if (!AsyncResult.isSuccess(readResult)) continue;

      const plan = reconcileClientPrefsWithShadow({
        profileId: targetProfileId,
        localSettings: getClientSettings(),
        shadow,
        remoteEntries: readResult.value.entries,
        pendingKeys: pendingWriteKeys,
      });

      if (Object.keys(plan.applyToLocal).length > 0) {
        await applySyncedClientSettingsPatch(plan.applyToLocal);
      }

      let nextShadow = plan.nextShadow;
      if (plan.pushToRemote.length > 0) {
        let acceptedWriter: SyncCandidate | null = null;
        for (const writer of profileMembers) {
          if (await writeEntries(writer, plan.pushToRemote)) {
            acceptedWriter = writer;
            break;
          }
        }
        if (acceptedWriter === null) continue;

        const readAfter = await runAtomCommand(
          appAtomRegistry,
          profileSyncEnvironment.readClientPrefs,
          { environmentId: acceptedWriter.environmentId, input: {} },
          { reportFailure: false },
        );
        const readback = reconcileMultiWriterReadback({
          batches: [
            {
              pushed: plan.pushToRemote,
              remoteEntries: AsyncResult.isSuccess(readAfter) ? readAfter.value.entries : null,
            },
          ],
          baseKeys: nextShadow.keys,
          pendingKeys: pendingWriteKeys,
          fallbackWall: Date.now(),
        });
        if (Object.keys(readback.concurrentRemotePatch).length > 0) {
          await applySyncedClientSettingsPatch(readback.concurrentRemotePatch);
        }
        nextShadow = {
          version: 1,
          profileId: targetProfileId,
          keys: readback.nextKeys,
        };
      }

      await writeShadowIfChanged(shadow, nextShadow);
      lastReconciledKey = reconcileKey;
      succeeded = true;
      break;
    }

    if (succeeded && pendingWriteKeys.size > 0) {
      scheduleFlushWrites();
    }
  };

  const reconcileNow = (force = false) => {
    if (disposed) return;
    if (reconcileInFlight) {
      reconcilePending = true;
      if (force) reconcilePendingForce = true;
      return;
    }
    reconcileInFlight = true;
    void enqueueSyncWork(async () => {
      try {
        await runReconcile(force);
      } finally {
        reconcileInFlight = false;
        if (!disposed && reconcilePending) {
          const nextForce = reconcilePendingForce;
          reconcilePending = false;
          reconcilePendingForce = false;
          reconcileNow(nextForce);
        }
      }
    });
  };

  const runFlushLocalWrites = async () => {
    if (disposed || pendingWriteKeys.size === 0 || !isClientSettingsHydrated()) return;
    if (!(await isAllowedByPolicy()) || disposed) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) return;

    const keysToPush = [...pendingWriteKeys];
    pendingWriteKeys = new Set();

    const currentSettings = getClientSettings();
    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter(
      (candidate) => candidate.profileId === targetProfileId,
    );
    const entries: ProfileSyncWriteClientPrefItem[] = keysToPush.map((key) => ({
      key,
      value: currentSettings[key],
    }));

    // Fail over across connected members of the profile (critical when localEnvironmentEnabled === false).
    let acceptedMember: SyncCandidate | null = null;
    for (const member of profileMembers) {
      if (await writeEntries(member, entries)) {
        acceptedMember = member;
        break;
      }
    }

    if (acceptedMember !== null) {
      const readAfter = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.readClientPrefs,
        { environmentId: acceptedMember.environmentId, input: {} },
        { reportFailure: false },
      );
      const rawPreviousShadow = await readShadow();
      const previousShadow = rawPreviousShadow ?? emptyShadow(targetProfileId);
      const baseKeys: Record<string, DesktopClientSyncShadowEntry> =
        previousShadow.profileId === targetProfileId ? { ...previousShadow.keys } : {};
      const readback = reconcileMultiWriterReadback({
        batches: [
          {
            pushed: entries,
            remoteEntries: AsyncResult.isSuccess(readAfter) ? readAfter.value.entries : null,
          },
        ],
        baseKeys,
        pendingKeys: pendingWriteKeys,
        fallbackWall: Date.now(),
      });
      if (Object.keys(readback.concurrentRemotePatch).length > 0) {
        await applySyncedClientSettingsPatch(readback.concurrentRemotePatch);
      }
      await writeShadowIfChanged(rawPreviousShadow, {
        version: 1,
        profileId: targetProfileId,
        keys: readback.nextKeys,
      });
    } else {
      for (const entry of entries) {
        if (isSharedClientSettingKey(entry.key)) {
          pendingWriteKeys.add(entry.key);
        }
      }
    }
  };

  const scheduleFlushWrites = () => {
    if (disposed || writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void enqueueSyncWork(runFlushLocalWrites);
    }, WRITE_DEBOUNCE_MS);
  };

  const handleWindowFocus = () => {
    reconcileNow(true);
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      reconcileNow(true);
    }
  };

  const unsubscribes = [
    appAtomRegistry.subscribe(clientPrefsSyncCandidatesAtom, () => {
      reconcileNow();
    }),
    subscribeClientSettingsHydration(() => {
      reconcileNow();
    }),
    subscribeLocalClientSettingsPatches((patch) => {
      let hasShared = false;
      for (const key of Object.keys(patch)) {
        if (isSharedClientSettingKey(key)) {
          pendingWriteKeys.add(key);
          hasShared = true;
        }
      }
      if (hasShared) {
        scheduleFlushWrites();
      }
    }),
  ];

  const pollTimer = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    reconcileNow(true);
  }, PULL_POLL_MS);
  if (typeof window !== "undefined") {
    window.addEventListener("focus", handleWindowFocus);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  reconcileNow();

  return () => {
    disposed = true;
    clearInterval(pollTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", handleWindowFocus);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
