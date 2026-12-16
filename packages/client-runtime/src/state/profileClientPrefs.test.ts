import { ProfileId, ProfileMemberId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  CLIENT_PREF_MIGRATION_UNDO_WINDOW_MS,
  canonicalizeSyncedAppearance,
  mergeClientPrefSnapshots,
  reconcileClientPrefs,
  resolveSyncedAppearanceHalves,
} from "./profileClientPrefs.ts";

const PROFILE_A = ProfileId.make("prof-alpha");
const MEMBER_A = ProfileMemberId.make("mem-a");
const MEMBER_B = ProfileMemberId.make("mem-b");

describe("profileClientPrefs", () => {
  it("merges snapshots across all connected members by HLC", () => {
    const merged = mergeClientPrefSnapshots([
      {
        entries: {
          wordWrap: { value: false, hlcWall: 100, hlcCnt: 0, originMemberId: MEMBER_A },
          chatWidth: { value: "wide", hlcWall: 250, hlcCnt: 0, originMemberId: MEMBER_A },
        },
        deviceOverrides: {
          chatWidth: { value: "compact", hlcWall: 10, hlcCnt: 0, originMemberId: MEMBER_A },
        },
      },
      {
        entries: {
          wordWrap: { value: true, hlcWall: 200, hlcCnt: 0, originMemberId: MEMBER_B },
          chatWidth: { value: "comfortable", hlcWall: 150, hlcCnt: 0, originMemberId: MEMBER_B },
        },
        deviceOverrides: {
          chatWidth: { value: "wide", hlcWall: 50, hlcCnt: 0, originMemberId: MEMBER_B },
        },
      },
    ]);
    expect(merged.entries.wordWrap?.value).toBe(true);
    expect(merged.entries.chatWidth?.value).toBe("wide");
    expect(merged.deviceOverrides.chatWidth?.value).toBe("wide");
  });

  it("performs non-destructive first-join migration, seed-once, and most-private-wins", () => {
    const res = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 1_000_000,
      managedKeys: [
        "chatWidth",
        "wordWrap",
        "fontSizeInterface",
        "fontSizeCode",
        "errorReportingEnabled",
        "remoteDesktopHostEnabled",
      ],
      localValues: {
        chatWidth: "comfortable", // untouched default -> adopts remote "wide"
        wordWrap: false, // customized locally AND remote differs -> non-destructive device override
        fontSizeInterface: 14, // untouched default -> seeds once from remote 16
        fontSizeCode: 15, // already customized -> keeps local 15 without overwriting
        errorReportingEnabled: true, // remote is false -> most-private-wins applies false
        remoteDesktopHostEnabled: true, // local-only -> ignored completely
      },
      defaults: {
        chatWidth: "comfortable",
        wordWrap: true,
        fontSizeInterface: 14,
        fontSizeCode: 13,
        errorReportingEnabled: true,
        remoteDesktopHostEnabled: false,
      },
      baseline: null,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
        wordWrap: { value: true, hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
        fontSizeInterface: { value: 16, hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
        fontSizeCode: { value: 18, hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
        errorReportingEnabled: { value: false, hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
        remoteDesktopHostEnabled: {
          value: false,
          hlcWall: 500,
          hlcCnt: 0,
          originMemberId: MEMBER_A,
        },
      },
      remoteDeviceOverrides: {},
    });

    expect(res.applyToLocal).toEqual({
      chatWidth: "wide",
      fontSizeInterface: 16,
      errorReportingEnabled: false,
    });
    expect(res.writeItems).toEqual([{ key: "wordWrap", value: false, scope: "device" }]);
    expect(res.activeDeviceOverrideKeys.has("wordWrap")).toBe(true);
    expect(res.migrationRecord).not.toBeNull();
    expect(res.migrationRecord?.expiresAtMs).toBe(1_000_000 + CLIENT_PREF_MIGRATION_UNDO_WINDOW_MS);
    expect(res.migrationRecord?.conflicts).toEqual([
      { key: "wordWrap", localValue: false, sharedValue: true },
    ]);

    // Subsequent reconcile: seed-once keys never overwrite local tweaks even if remote changes,
    // while a deliberate remote re-enable of `errorReportingEnabled` propagates when local didn't
    // concurrently toggle it off.
    const next = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2_000_000,
      managedKeys: ["fontSizeInterface", "chatWidth", "errorReportingEnabled"],
      localValues: {
        fontSizeInterface: 13,
        chatWidth: "wide",
        errorReportingEnabled: false,
      },
      defaults: {
        fontSizeInterface: 14,
        chatWidth: "comfortable",
        errorReportingEnabled: true,
      },
      baseline: res.nextBaseline,
      remoteEntries: {
        fontSizeInterface: { value: 19, hlcWall: 900, hlcCnt: 0, originMemberId: MEMBER_B },
        chatWidth: { value: "compact", hlcWall: 900, hlcCnt: 0, originMemberId: MEMBER_B },
        errorReportingEnabled: { value: true, hlcWall: 900, hlcCnt: 0, originMemberId: MEMBER_B },
      },
      remoteDeviceOverrides: {},
    });
    expect(next.applyToLocal).toEqual({
      chatWidth: "compact",
      errorReportingEnabled: true,
    });
    expect(next.writeItems).toEqual([]);

    // Concurrent toggle conflict on `errorReportingEnabled`: most-private (`false`) always wins.
    const conflict = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3_000_000,
      managedKeys: ["errorReportingEnabled"],
      localValues: { errorReportingEnabled: false },
      defaults: { errorReportingEnabled: true },
      baseline: {
        errorReportingEnabled: {
          value: true,
          hlcWall: 900,
          hlcCnt: 0,
          originMemberId: MEMBER_B,
          source: "profile",
        },
      },
      remoteEntries: {
        errorReportingEnabled: { value: true, hlcWall: 1000, hlcCnt: 0, originMemberId: MEMBER_A },
      },
      remoteDeviceOverrides: {},
    });
    expect(conflict.writeItems).toEqual([
      { key: "errorReportingEnabled", value: false, scope: "profile" },
    ]);
  });

  it("compares object preferences canonically regardless of key order and never clobbers on stale HLC", () => {
    const first = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 1000,
      managedKeys: ["appearance"],
      localValues: {
        appearance: { mode: "dark", theme: "nord", halves: { dark: "nord", light: undefined } },
      },
      defaults: { appearance: { mode: "system", theme: "onicode", halves: {} } },
      baseline: null,
      remoteEntries: {
        appearance: {
          value: { halves: { dark: "nord" }, mode: "dark", theme: "nord" },
          hlcWall: 500,
          hlcCnt: 0,
          originMemberId: MEMBER_A,
        },
      },
      remoteDeviceOverrides: {},
    });
    expect(first.writeItems).toEqual([]);
    expect(first.applyToLocal).toEqual({});
    expect(first.activeDeviceOverrideKeys.size).toBe(0);

    // If a stale replica returns an older HLC with a different value, do not overwrite baseline value.
    const stale = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2000,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "wide" },
      defaults: { chatWidth: "comfortable" },
      baseline: {
        chatWidth: {
          value: "wide",
          hlcWall: 600,
          hlcCnt: 0,
          originMemberId: MEMBER_A,
          source: "profile",
        },
      },
      remoteEntries: {
        chatWidth: { value: "compact", hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_B },
      },
      remoteDeviceOverrides: {},
    });
    expect(stale.applyToLocal).toEqual({});
    expect(stale.writeItems).toEqual([]);
    expect(stale.nextBaseline.chatWidth?.value).toBe("wide");
  });

  it("resets back to shared profile value when a device override is removed remotely", () => {
    const initial = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 1000,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: null,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 100, hlcCnt: 0 },
      },
      remoteDeviceOverrides: {
        chatWidth: { value: "compact", hlcWall: 120, hlcCnt: 0 },
      },
    });
    expect(initial.activeDeviceOverrideKeys.has("chatWidth")).toBe(true);

    const afterReset = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2000,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: initial.nextBaseline,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 100, hlcCnt: 0 },
      },
      remoteDeviceOverrides: {
        chatWidth: { value: null, deleted: true, hlcWall: 200, hlcCnt: 0 },
      },
    });
    expect(afterReset.activeDeviceOverrideKeys.has("chatWidth")).toBe(false);
    expect(afterReset.applyToLocal).toEqual({ chatWidth: "wide" });

    // A lagging replica returning an older device override or no entry does NOT clobber accepted overrides.
    const laggingOlder = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2500,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: initial.nextBaseline,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 100, hlcCnt: 0 },
      },
      remoteDeviceOverrides: {
        chatWidth: { value: "wide", hlcWall: 90, hlcCnt: 0 },
      },
    });
    expect(laggingOlder.activeDeviceOverrideKeys.has("chatWidth")).toBe(true);
    expect(laggingOlder.applyToLocal).toEqual({});

    const laggingAbsent = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2600,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: initial.nextBaseline,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 100, hlcCnt: 0 },
      },
      remoteDeviceOverrides: {},
    });
    expect(laggingAbsent.activeDeviceOverrideKeys.has("chatWidth")).toBe(true);
    expect(laggingAbsent.applyToLocal).toEqual({});
    expect(laggingAbsent.writeItems).toEqual([]);

    // When a device override is explicitly cleared while no profile entry exists yet,
    // reset local to default instead of promoting the deleted override to profile scope.
    const clearedWithNoProfile = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2700,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: initial.nextBaseline,
      remoteEntries: {},
      remoteDeviceOverrides: {
        chatWidth: { value: null, deleted: true, hlcWall: 250, hlcCnt: 0 },
      },
    });
    expect(clearedWithNoProfile.activeDeviceOverrideKeys.has("chatWidth")).toBe(false);
    expect(clearedWithNoProfile.applyToLocal).toEqual({ chatWidth: "comfortable" });
    expect(clearedWithNoProfile.writeItems).toEqual([]);

    // Local edit against a lagging replica must never downgrade baseline HLC.
    const localEditOnLagging = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2800,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "compact" },
      defaults: { chatWidth: "comfortable" },
      baseline: {
        chatWidth: {
          value: "wide",
          hlcWall: 600,
          hlcCnt: 2,
          originMemberId: MEMBER_A,
          source: "profile",
        },
      },
      remoteEntries: {
        chatWidth: { value: "comfortable", hlcWall: 300, hlcCnt: 0, originMemberId: MEMBER_B },
      },
      remoteDeviceOverrides: {},
    });
    expect(localEditOnLagging.writeItems).toEqual([
      { key: "chatWidth", value: "compact", scope: "profile" },
    ]);
    expect(localEditOnLagging.nextBaseline.chatWidth?.hlcWall).toBe(600);
    expect(localEditOnLagging.nextBaseline.chatWidth?.hlcCnt).toBe(2);

    // Partial read omitting a previously accepted entry must NOT republish untouched values
    // or reset baseline HLC to 0.
    const partialReadUnchanged = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 2900,
      managedKeys: ["chatWidth", "errorReportingEnabled"],
      localValues: { chatWidth: "wide", errorReportingEnabled: false },
      defaults: { chatWidth: "comfortable", errorReportingEnabled: true },
      baseline: {
        chatWidth: {
          value: "wide",
          hlcWall: 700,
          hlcCnt: 1,
          originMemberId: MEMBER_A,
          source: "profile",
        },
        errorReportingEnabled: {
          value: false,
          hlcWall: 700,
          hlcCnt: 1,
          originMemberId: MEMBER_A,
          source: "profile",
        },
      },
      remoteEntries: {},
      remoteDeviceOverrides: {},
    });
    expect(partialReadUnchanged.writeItems).toEqual([]);
    expect(partialReadUnchanged.nextBaseline.chatWidth?.hlcWall).toBe(700);
    expect(partialReadUnchanged.nextBaseline.errorReportingEnabled?.hlcWall).toBe(700);

    // A newer remote opt-out (`false`) with higher HLC still wins over a concurrent local opt-in
    // even when the baseline already held an older `false` value.
    const newerOptOutWins = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3000,
      managedKeys: ["errorReportingEnabled"],
      localValues: { errorReportingEnabled: true },
      defaults: { errorReportingEnabled: true },
      baseline: {
        errorReportingEnabled: {
          value: false,
          hlcWall: 100,
          hlcCnt: 0,
          originMemberId: MEMBER_A,
          source: "profile",
        },
      },
      remoteEntries: {
        errorReportingEnabled: {
          value: false,
          hlcWall: 250,
          hlcCnt: 0,
          originMemberId: MEMBER_B,
        },
      },
      remoteDeviceOverrides: {},
    });
    expect(newerOptOutWins.applyToLocal).toEqual({ errorReportingEnabled: false });
    expect(newerOptOutWins.writeItems).toEqual([]);
    expect(newerOptOutWins.nextBaseline.errorReportingEnabled?.hlcWall).toBe(250);

    // Undo after first-join migration writes restored local values as device overrides and
    // records `source: "device"` in baseline so the next reconciliation emits zero profile writes.
    const joined = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3100,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "comfortable" },
      defaults: { chatWidth: "comfortable" },
      baseline: null,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
      },
      remoteDeviceOverrides: {},
    });
    expect(joined.applyToLocal).toEqual({ chatWidth: "wide" });
    expect(joined.migrationRecord?.previousLocalValues).toEqual({ chatWidth: "comfortable" });
    const postUndoBaseline = {
      ...joined.nextBaseline,
      chatWidth: {
        value: "comfortable",
        hlcWall: 500,
        hlcCnt: 0,
        source: "device" as const,
      },
    };
    const afterUndoReconcile = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3200,
      managedKeys: ["chatWidth"],
      localValues: { chatWidth: "comfortable" },
      defaults: { chatWidth: "comfortable" },
      baseline: postUndoBaseline,
      remoteEntries: {
        chatWidth: { value: "wide", hlcWall: 500, hlcCnt: 0, originMemberId: MEMBER_A },
      },
      remoteDeviceOverrides: {
        chatWidth: { value: "comfortable", hlcWall: 510, hlcCnt: 0, originMemberId: MEMBER_B },
      },
    });
    expect(afterUndoReconcile.writeItems).toEqual([]);
    expect(afterUndoReconcile.applyToLocal).toEqual({});
    expect(afterUndoReconcile.activeDeviceOverrideKeys.has("chatWidth")).toBe(true);

    // First-join opt-out preserves the full observed HLC (including originMemberId) so a lagging
    // replica returning the same old `true` does not sort above the baseline and undo the opt-out.
    const firstJoinOptOut = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3300,
      managedKeys: ["errorReportingEnabled"],
      localValues: { errorReportingEnabled: false },
      defaults: { errorReportingEnabled: true },
      baseline: null,
      remoteEntries: {
        errorReportingEnabled: {
          value: true,
          hlcWall: 100,
          hlcCnt: 0,
          originMemberId: MEMBER_B,
        },
      },
      remoteDeviceOverrides: {},
    });
    expect(firstJoinOptOut.writeItems).toEqual([
      { key: "errorReportingEnabled", value: false, scope: "profile" },
    ]);
    expect(firstJoinOptOut.nextBaseline.errorReportingEnabled?.originMemberId).toBe(MEMBER_B);

    const laggingAfterOptOut = reconcileClientPrefs({
      profileId: PROFILE_A,
      nowMs: 3400,
      managedKeys: ["errorReportingEnabled"],
      localValues: { errorReportingEnabled: false },
      defaults: { errorReportingEnabled: true },
      baseline: firstJoinOptOut.nextBaseline,
      remoteEntries: {
        errorReportingEnabled: {
          value: true,
          hlcWall: 100,
          hlcCnt: 0,
          originMemberId: MEMBER_B,
        },
      },
      remoteDeviceOverrides: {},
    });
    expect(laggingAfterOptOut.applyToLocal).toEqual({});
    expect(laggingAfterOptOut.writeItems).toEqual([]);
  });

  it("canonicalizes and round-trips appearance identically across Desktop and Mobile shapes", () => {
    const desktopBuiltIn = canonicalizeSyncedAppearance({
      mode: "dark",
      light: "dark",
      dark: "dark",
    });
    const mobileBuiltIn = canonicalizeSyncedAppearance({
      mode: "dark",
      light: "onicode",
      dark: "onicode",
    });
    const androidMaterialYou = canonicalizeSyncedAppearance({
      mode: "dark",
      light: "material-you",
      dark: "material-you",
    });
    expect(desktopBuiltIn).toEqual(mobileBuiltIn);
    expect(androidMaterialYou).toEqual(mobileBuiltIn);

    const paired = canonicalizeSyncedAppearance({
      mode: "system",
      light: "nord",
      dark: "nord",
    });
    expect(paired).toEqual({ mode: "system", theme: "nord", halves: {} });
    expect(resolveSyncedAppearanceHalves(paired)).toEqual({
      mode: "system",
      light: "nord",
      dark: "nord",
    });

    const split = canonicalizeSyncedAppearance({
      mode: "system",
      light: "light",
      dark: "midnight-rose",
    });
    expect(split).toEqual({
      mode: "system",
      theme: "midnight-rose",
      halves: { dark: "midnight-rose" },
    });
    expect(resolveSyncedAppearanceHalves(split)).toEqual({
      mode: "system",
      light: "onicode",
      dark: "midnight-rose",
    });
  });
});
