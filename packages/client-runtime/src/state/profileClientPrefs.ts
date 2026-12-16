import {
  clientPrefScopeForKey,
  EnvironmentThemeId,
  type ClientPrefScopeKind,
  type ProfileId,
  type ProfileSyncClientPrefEntry,
  type ProfileSyncReadClientPrefsResult,
  type ProfileSyncWriteClientPrefItem,
} from "@onicode/contracts";
import { BUILT_IN_THEME_ID } from "@onicode/shared/themePalettes";
import * as Schema from "effect/Schema";

/** 24-hour window during which a user can one-click undo first-join client pref migration. */
export const CLIENT_PREF_MIGRATION_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

export type SyncedAppearanceMode = "system" | "light" | "dark";

/** Canonical portable `appearance` wire payload shared identically by Desktop and Mobile. */
export interface SyncedAppearancePreference {
  readonly mode: SyncedAppearanceMode;
  /** `BUILT_IN_THEME_ID` ("onicode") or a synced `EnvironmentThemeId`. */
  readonly theme: string;
  /** Present only when light and dark halves differ; built-in halves are omitted. */
  readonly halves: { readonly light?: string; readonly dark?: string };
}

const isEnvironmentThemeId = Schema.is(EnvironmentThemeId);

function normalizePortableThemeId(raw: unknown): string {
  if (typeof raw !== "string") return BUILT_IN_THEME_ID;
  if (
    raw === "system" ||
    raw === "light" ||
    raw === "dark" ||
    raw === "material-you" ||
    raw === BUILT_IN_THEME_ID
  ) {
    return BUILT_IN_THEME_ID;
  }
  return isEnvironmentThemeId(raw) ? raw : BUILT_IN_THEME_ID;
}

/**
 * Produces one canonical `{ mode, theme, halves }` object from `(mode, light, dark)` so Desktop
 * and Mobile emit identical JSON for every appearance combination.
 */
export function canonicalizeSyncedAppearance(input: {
  readonly mode: SyncedAppearanceMode;
  readonly light: unknown;
  readonly dark: unknown;
}): SyncedAppearancePreference {
  const light = normalizePortableThemeId(input.light);
  const dark = normalizePortableThemeId(input.dark);
  if (light === dark) {
    return {
      mode: input.mode,
      theme: light,
      halves: {},
    };
  }
  return {
    mode: input.mode,
    theme: input.mode === "light" ? light : dark,
    halves: {
      ...(light !== BUILT_IN_THEME_ID ? { light } : {}),
      ...(dark !== BUILT_IN_THEME_ID ? { dark } : {}),
    },
  };
}

/** Expands a synced `appearance` payload back into `(mode, light, dark)` portable theme ids. */
export function resolveSyncedAppearanceHalves(value: unknown): {
  readonly mode: SyncedAppearanceMode | null;
  readonly light: string | null;
  readonly dark: string | null;
} {
  if (typeof value !== "object" || value === null) {
    return { mode: null, light: null, dark: null };
  }
  const record = value as Partial<SyncedAppearancePreference>;
  const mode: SyncedAppearanceMode | null =
    record.mode === "system" || record.mode === "light" || record.mode === "dark"
      ? record.mode
      : null;
  const rawHalves =
    typeof record.halves === "object" && record.halves !== null ? record.halves : undefined;
  const hasExplicitHalves =
    rawHalves !== undefined &&
    (typeof rawHalves.light === "string" || typeof rawHalves.dark === "string");
  if (hasExplicitHalves) {
    return {
      mode,
      light: normalizePortableThemeId(rawHalves.light ?? BUILT_IN_THEME_ID),
      dark: normalizePortableThemeId(rawHalves.dark ?? BUILT_IN_THEME_ID),
    };
  }
  if (typeof record.theme === "string" && record.theme.length > 0) {
    const unified = normalizePortableThemeId(record.theme);
    return { mode, light: unified, dark: unified };
  }
  return { mode, light: null, dark: null };
}

export interface ClientPrefBaselineEntry {
  readonly value: unknown;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly originMemberId?: string;
  readonly source: "profile" | "device" | "seeded";
}

export type ClientPrefBaseline = Readonly<Record<string, ClientPrefBaselineEntry>>;

export interface ClientPrefMigrationConflict {
  readonly key: string;
  readonly localValue: unknown;
  readonly sharedValue: unknown;
}

export interface ClientPrefMigrationRecord {
  readonly profileId: ProfileId;
  readonly migratedAtMs: number;
  readonly expiresAtMs: number;
  readonly previousLocalValues: Readonly<Record<string, unknown>>;
  readonly deviceOverrideKeys: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<ClientPrefMigrationConflict>;
  readonly dismissed: boolean;
}

export function canonicalizePrefValue(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizePrefValue(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: Array<string> = [];
  for (const key of keys) {
    const entry = record[key];
    if (entry === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalizePrefValue(entry)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function clientPrefValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  try {
    return canonicalizePrefValue(left) === canonicalizePrefValue(right);
  } catch {
    return false;
  }
}

/** Deterministic HLC comparison matching server ledger ordering (`hlcWall`, `hlcCnt`, code-point `originMemberId`). */
function compareClientPrefHlc(
  left: {
    readonly hlcWall: number;
    readonly hlcCnt: number;
    readonly originMemberId?: string | undefined;
  },
  right: {
    readonly hlcWall: number;
    readonly hlcCnt: number;
    readonly originMemberId?: string | undefined;
  },
): number {
  if (left.hlcWall !== right.hlcWall) return left.hlcWall - right.hlcWall;
  if (left.hlcCnt !== right.hlcCnt) return left.hlcCnt - right.hlcCnt;
  const leftOrigin = left.originMemberId ?? "";
  const rightOrigin = right.originMemberId ?? "";
  return leftOrigin < rightOrigin ? -1 : leftOrigin > rightOrigin ? 1 : 0;
}

/**
 * Merges `readClientPrefs` snapshots across ALL connected profile members by HLC so a client
 * never drops updates that only reached a non-primary member.
 */
export function mergeClientPrefSnapshots(
  snapshots: ReadonlyArray<Pick<ProfileSyncReadClientPrefsResult, "entries" | "deviceOverrides">>,
): {
  readonly entries: Readonly<Record<string, ProfileSyncClientPrefEntry>>;
  readonly deviceOverrides: Readonly<Record<string, ProfileSyncClientPrefEntry>>;
} {
  const entries: Record<string, ProfileSyncClientPrefEntry> = {};
  const deviceOverrides: Record<string, ProfileSyncClientPrefEntry> = {};

  const mergeMap = (
    target: Record<string, ProfileSyncClientPrefEntry>,
    source: Readonly<Record<string, ProfileSyncClientPrefEntry>>,
  ) => {
    for (const [key, entry] of Object.entries(source)) {
      const existing = Object.hasOwn(target, key) ? target[key] : undefined;
      if (existing === undefined || compareClientPrefHlc(entry, existing) > 0) {
        Object.defineProperty(target, key, {
          value: entry,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  };

  for (const snapshot of snapshots) {
    mergeMap(entries, snapshot.entries);
    mergeMap(deviceOverrides, snapshot.deviceOverrides);
  }

  return { entries, deviceOverrides };
}

export interface ReconcileClientPrefsInput {
  readonly profileId: ProfileId;
  readonly nowMs: number;
  readonly managedKeys: ReadonlyArray<string>;
  readonly localValues: Readonly<Record<string, unknown>>;
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly baseline: ClientPrefBaseline | null;
  readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>>;
  readonly remoteDeviceOverrides: Readonly<Record<string, ProfileSyncClientPrefEntry>>;
  readonly scopeResolver?: (key: string) => ClientPrefScopeKind;
}

export interface ReconcileClientPrefsResult {
  readonly applyToLocal: Readonly<Record<string, unknown>>;
  readonly writeItems: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
  readonly activeDeviceOverrideKeys: ReadonlySet<string>;
  readonly nextBaseline: ClientPrefBaseline;
  readonly migrationRecord: ClientPrefMigrationRecord | null;
}

function isLiveEntry(
  entry: ProfileSyncClientPrefEntry | undefined,
): entry is ProfileSyncClientPrefEntry {
  return entry !== undefined && entry.deleted !== true;
}

/**
 * Shared 3-way reconciliation for `client-pref` (profile layer) + `client-device` (per-device
 * override layer). Supports `shared`, `seed-once`, `most-private-wins`, and non-destructive
 * first-join migration (local non-default differences become `client-device` overrides instead of
 * silently clobbering either side, accompanied by a 24h undo record).
 */
export function reconcileClientPrefs(input: ReconcileClientPrefsInput): ReconcileClientPrefsResult {
  const resolveScope = input.scopeResolver ?? clientPrefScopeForKey;
  const isFirstJoin = input.baseline === null;
  const prevBaseline = input.baseline ?? {};

  const applyToLocal: Record<string, unknown> = {};
  const writeItems: Array<ProfileSyncWriteClientPrefItem> = [];
  const activeDeviceOverrideKeys = new Set<string>();
  const nextBaseline: Record<string, ClientPrefBaselineEntry> = { ...prevBaseline };

  const migrationConflicts: Array<ClientPrefMigrationConflict> = [];
  const previousLocalValues: Record<string, unknown> = {};
  const migrationDeviceOverrideKeys: Array<string> = [];

  for (const key of input.managedKeys) {
    const scope = resolveScope(key);
    if (scope === "local") continue;

    const hasLocal = Object.hasOwn(input.localValues, key);
    if (!hasLocal) continue;
    const localValue = input.localValues[key];
    const defaultValue = Object.hasOwn(input.defaults, key) ? input.defaults[key] : undefined;
    const baseEntry = Object.hasOwn(prevBaseline, key) ? prevBaseline[key] : undefined;
    const remoteProfile = Object.hasOwn(input.remoteEntries, key)
      ? input.remoteEntries[key]
      : undefined;
    const remoteDevice = Object.hasOwn(input.remoteDeviceOverrides, key)
      ? input.remoteDeviceOverrides[key]
      : undefined;

    const liveProfile = isLiveEntry(remoteProfile) ? remoteProfile : undefined;
    const liveDevice = isLiveEntry(remoteDevice) ? remoteDevice : undefined;

    if (scope === "most-private-wins") {
      // Boolean opt-out privacy rule: `false` wins on first join and concurrent conflicts, while
      // allowing an explicit local toggle back to `true` when no concurrent remote `false` arrived.
      const localBool = typeof localValue === "boolean" ? localValue : true;
      const remoteBool =
        liveProfile !== undefined && typeof liveProfile.value === "boolean"
          ? liveProfile.value
          : undefined;
      if (isFirstJoin || baseEntry === undefined) {
        if (remoteBool === false && localBool !== false) {
          applyToLocal[key] = false;
          nextBaseline[key] = {
            value: false,
            hlcWall: liveProfile!.hlcWall,
            hlcCnt: liveProfile!.hlcCnt,
            ...(liveProfile!.originMemberId !== undefined
              ? { originMemberId: liveProfile!.originMemberId }
              : {}),
            source: "profile",
          };
        } else if (localBool === false && remoteBool !== false) {
          writeItems.push({ key, value: false, scope: "profile" });
          nextBaseline[key] = {
            value: false,
            hlcWall: liveProfile?.hlcWall ?? 0,
            hlcCnt: liveProfile?.hlcCnt ?? 0,
            ...(liveProfile?.originMemberId !== undefined
              ? { originMemberId: liveProfile.originMemberId }
              : {}),
            source: "profile",
          };
        } else if (remoteBool !== undefined) {
          if (localBool !== remoteBool) {
            applyToLocal[key] = remoteBool;
          }
          nextBaseline[key] = {
            value: remoteBool,
            hlcWall: liveProfile!.hlcWall,
            hlcCnt: liveProfile!.hlcCnt,
            ...(liveProfile!.originMemberId !== undefined
              ? { originMemberId: liveProfile!.originMemberId }
              : {}),
            source: "profile",
          };
        } else {
          if (!clientPrefValuesEqual(localBool, defaultValue)) {
            writeItems.push({ key, value: localBool, scope: "profile" });
          }
          nextBaseline[key] = { value: localBool, hlcWall: 0, hlcCnt: 0, source: "profile" };
        }
        continue;
      }

      const localChanged = !clientPrefValuesEqual(localBool, baseEntry.value);
      if (liveProfile === undefined || remoteBool === undefined) {
        if (localChanged) {
          writeItems.push({ key, value: localBool, scope: "profile" });
          nextBaseline[key] = { ...baseEntry, value: localBool, source: "profile" };
        } else {
          nextBaseline[key] = baseEntry;
        }
        continue;
      }

      const remoteAdvanced =
        compareClientPrefHlc(liveProfile, baseEntry) > 0 &&
        (!clientPrefValuesEqual(remoteBool, baseEntry.value) || remoteBool === false);
      if (remoteAdvanced && localChanged) {
        // Concurrent toggle conflict: most-private (`false`) always wins.
        const winner = localBool && remoteBool;
        if (localBool !== winner) applyToLocal[key] = winner;
        if (remoteBool !== winner) writeItems.push({ key, value: winner, scope: "profile" });
        nextBaseline[key] = {
          value: winner,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else if (remoteAdvanced) {
        if (localBool !== remoteBool) applyToLocal[key] = remoteBool;
        nextBaseline[key] = {
          value: remoteBool,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else if (localChanged) {
        const stamp = compareClientPrefHlc(liveProfile, baseEntry) >= 0 ? liveProfile : baseEntry;
        writeItems.push({ key, value: localBool, scope: "profile" });
        nextBaseline[key] = {
          value: localBool,
          hlcWall: stamp.hlcWall,
          hlcCnt: stamp.hlcCnt,
          ...(stamp.originMemberId !== undefined ? { originMemberId: stamp.originMemberId } : {}),
          source: "profile",
        };
      } else if (
        compareClientPrefHlc(liveProfile, baseEntry) > 0 &&
        clientPrefValuesEqual(remoteBool, baseEntry.value)
      ) {
        nextBaseline[key] = {
          value: remoteBool,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else {
        nextBaseline[key] = baseEntry;
      }
      continue;
    }

    if (scope === "seed-once") {
      // Already seeded on this device: never overwrite locally again.
      if (baseEntry !== undefined) {
        continue;
      }
      const localAtDefault = clientPrefValuesEqual(localValue, defaultValue);
      if (liveProfile !== undefined) {
        if (localAtDefault && !clientPrefValuesEqual(localValue, liveProfile.value)) {
          applyToLocal[key] = liveProfile.value;
          previousLocalValues[key] = localValue;
        }
        nextBaseline[key] = {
          value: localAtDefault ? liveProfile.value : localValue,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "seeded",
        };
      } else {
        if (!localAtDefault) {
          writeItems.push({ key, value: localValue, scope: "profile" });
        }
        nextBaseline[key] = {
          value: localValue,
          hlcWall: 0,
          hlcCnt: 0,
          source: "seeded",
        };
      }
      continue;
    }

    // `scope === "shared"` with Profile -> Device override layering.
    if (liveDevice !== undefined) {
      activeDeviceOverrideKeys.add(key);
      const localChangedSinceBase =
        baseEntry !== undefined && !clientPrefValuesEqual(localValue, baseEntry.value);
      const remoteDeviceCmp =
        baseEntry !== undefined && baseEntry.source === "device"
          ? compareClientPrefHlc(liveDevice, baseEntry)
          : 1;
      if (remoteDeviceCmp < 0) {
        // Stale replica returned an older device override: preserve our newer accepted baseline.
        if (localChangedSinceBase) {
          writeItems.push({ key, value: localValue, scope: "device" });
          nextBaseline[key] = { ...baseEntry!, value: localValue };
        } else {
          nextBaseline[key] = baseEntry!;
        }
      } else if (localChangedSinceBase && remoteDeviceCmp === 0) {
        writeItems.push({ key, value: localValue, scope: "device" });
        nextBaseline[key] = {
          value: localValue,
          hlcWall: liveDevice.hlcWall,
          hlcCnt: liveDevice.hlcCnt,
          ...(liveDevice.originMemberId !== undefined
            ? { originMemberId: liveDevice.originMemberId }
            : {}),
          source: "device",
        };
      } else {
        if (!clientPrefValuesEqual(localValue, liveDevice.value)) {
          applyToLocal[key] = liveDevice.value;
        }
        nextBaseline[key] = {
          value: liveDevice.value,
          hlcWall: liveDevice.hlcWall,
          hlcCnt: liveDevice.hlcCnt,
          ...(liveDevice.originMemberId !== undefined
            ? { originMemberId: liveDevice.originMemberId }
            : {}),
          source: "device",
        };
      }
      continue;
    }

    // Preserve an accepted device override until an explicit newer tombstone clears it.
    if (baseEntry?.source === "device") {
      const overrideExplicitlyCleared =
        remoteDevice?.deleted === true && compareClientPrefHlc(remoteDevice, baseEntry) > 0;
      if (!overrideExplicitlyCleared) {
        activeDeviceOverrideKeys.add(key);
        const localChangedSinceBase = !clientPrefValuesEqual(localValue, baseEntry.value);
        if (localChangedSinceBase) {
          writeItems.push({ key, value: localValue, scope: "device" });
          nextBaseline[key] = { ...baseEntry, value: localValue };
        } else {
          nextBaseline[key] = baseEntry;
        }
        continue;
      }
      if (liveProfile !== undefined) {
        if (!clientPrefValuesEqual(localValue, liveProfile.value)) {
          applyToLocal[key] = liveProfile.value;
        }
        nextBaseline[key] = {
          value: liveProfile.value,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else {
        if (defaultValue !== undefined && !clientPrefValuesEqual(localValue, defaultValue)) {
          applyToLocal[key] = defaultValue;
        }
        nextBaseline[key] = {
          value: defaultValue,
          hlcWall: 0,
          hlcCnt: 0,
          source: "profile",
        };
      }
      continue;
    }

    if (liveProfile === undefined) {
      if (baseEntry !== undefined) {
        // Lagging replica omitted a previously synced entry: preserve accepted baseline HLC
        // instead of re-publishing untouched values or resetting HLC to 0.
        const localChangedSinceBase = !clientPrefValuesEqual(localValue, baseEntry.value);
        if (localChangedSinceBase) {
          writeItems.push({ key, value: localValue, scope: "profile" });
          nextBaseline[key] = { ...baseEntry, value: localValue, source: "profile" };
        } else {
          nextBaseline[key] = baseEntry;
        }
        continue;
      }
      // No profile entry yet: publish local non-default value on first join.
      const localAtDefault = clientPrefValuesEqual(localValue, defaultValue);
      if (!localAtDefault) {
        writeItems.push({ key, value: localValue, scope: "profile" });
      }
      nextBaseline[key] = {
        value: localValue,
        hlcWall: 0,
        hlcCnt: 0,
        source: "profile",
      };
      continue;
    }

    // Both local and remote profile values exist.
    if (isFirstJoin || baseEntry === undefined) {
      if (clientPrefValuesEqual(localValue, liveProfile.value)) {
        nextBaseline[key] = {
          value: liveProfile.value,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else if (clientPrefValuesEqual(localValue, defaultValue)) {
        // Local is untouched default: adopt shared profile value seamlessly.
        applyToLocal[key] = liveProfile.value;
        previousLocalValues[key] = localValue;
        nextBaseline[key] = {
          value: liveProfile.value,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          ...(liveProfile.originMemberId !== undefined
            ? { originMemberId: liveProfile.originMemberId }
            : {}),
          source: "profile",
        };
      } else {
        // Both local and profile are customized: preserve local as non-destructive `client-device` override.
        activeDeviceOverrideKeys.add(key);
        migrationDeviceOverrideKeys.push(key);
        previousLocalValues[key] = localValue;
        migrationConflicts.push({
          key,
          localValue,
          sharedValue: liveProfile.value,
        });
        writeItems.push({ key, value: localValue, scope: "device" });
        nextBaseline[key] = {
          value: localValue,
          hlcWall: liveProfile.hlcWall,
          hlcCnt: liveProfile.hlcCnt,
          source: "device",
        };
      }
      continue;
    }

    const remoteAdvanced =
      compareClientPrefHlc(liveProfile, baseEntry) > 0 &&
      !clientPrefValuesEqual(liveProfile.value, baseEntry.value);
    const localChanged = !clientPrefValuesEqual(localValue, baseEntry.value);

    if (remoteAdvanced) {
      if (!clientPrefValuesEqual(localValue, liveProfile.value)) {
        applyToLocal[key] = liveProfile.value;
      }
      nextBaseline[key] = {
        value: liveProfile.value,
        hlcWall: liveProfile.hlcWall,
        hlcCnt: liveProfile.hlcCnt,
        ...(liveProfile.originMemberId !== undefined
          ? { originMemberId: liveProfile.originMemberId }
          : {}),
        source: "profile",
      };
    } else if (localChanged) {
      const stamp = compareClientPrefHlc(liveProfile, baseEntry) >= 0 ? liveProfile : baseEntry;
      writeItems.push({ key, value: localValue, scope: "profile" });
      nextBaseline[key] = {
        value: localValue,
        hlcWall: stamp.hlcWall,
        hlcCnt: stamp.hlcCnt,
        ...(stamp.originMemberId !== undefined ? { originMemberId: stamp.originMemberId } : {}),
        source: "profile",
      };
    } else if (
      compareClientPrefHlc(liveProfile, baseEntry) > 0 &&
      clientPrefValuesEqual(liveProfile.value, baseEntry.value)
    ) {
      nextBaseline[key] = {
        value: liveProfile.value,
        hlcWall: liveProfile.hlcWall,
        hlcCnt: liveProfile.hlcCnt,
        ...(liveProfile.originMemberId !== undefined
          ? { originMemberId: liveProfile.originMemberId }
          : {}),
        source: "profile",
      };
    } else {
      // Do not overwrite `baseEntry.value` with an unapplied remote value when HLC did not advance.
      nextBaseline[key] = baseEntry;
    }
  }

  const migrationRecord: ClientPrefMigrationRecord | null =
    isFirstJoin && (migrationConflicts.length > 0 || Object.keys(previousLocalValues).length > 0)
      ? {
          profileId: input.profileId,
          migratedAtMs: input.nowMs,
          expiresAtMs: input.nowMs + CLIENT_PREF_MIGRATION_UNDO_WINDOW_MS,
          previousLocalValues,
          deviceOverrideKeys: migrationDeviceOverrideKeys,
          conflicts: migrationConflicts,
          dismissed: false,
        }
      : null;

  return {
    applyToLocal,
    writeItems,
    activeDeviceOverrideKeys,
    nextBaseline,
    migrationRecord,
  };
}
