import { ProfileId, ProfileMemberId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  CLIENT_PREF_MIGRATION_UNDO_WINDOW_MS,
  mergeClientPrefSnapshots,
  reconcileClientPrefsV2,
} from "./profileClientPrefs.ts";

const PROFILE_A = ProfileId.make("prof-alpha");
const MEMBER_A = ProfileMemberId.make("mem-a");
const MEMBER_B = ProfileMemberId.make("mem-b");

describe("profileClientPrefs", () => {
  it("merges V2 snapshots across all connected members by HLC", () => {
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
    const res = reconcileClientPrefsV2({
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

    // Subsequent reconcile: seed-once keys never overwrite local tweaks even if remote changes.
    const next = reconcileClientPrefsV2({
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
    expect(next.applyToLocal).toEqual({ chatWidth: "compact" });
    expect(next.writeItems).toEqual([
      { key: "errorReportingEnabled", value: false, scope: "profile" },
    ]);
  });

  it("resets back to shared profile value when a device override is removed remotely", () => {
    const initial = reconcileClientPrefsV2({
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

    const afterReset = reconcileClientPrefsV2({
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
  });
});
