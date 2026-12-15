import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProfileMemberId,
  type ProfileSyncMemberSummary,
  type ProfileSyncStatus,
} from "@onicode/contracts";

import {
  deriveProfileSyncHealth,
  hasMachineOverrideForServerKeys,
  inferMemberTransport,
  isMemberReachable,
  machineOverrideMatchesServerSettingKey,
} from "./profileSyncHealth.ts";

const makeMember = (
  overrides: Partial<ProfileSyncMemberSummary> = {},
): ProfileSyncMemberSummary => ({
  memberId: ProfileMemberId.make("member-peer"),
  environmentId: EnvironmentId.make("env-peer"),
  replicaId: null,
  label: "MacBook Pro",
  platform: { os: "darwin", arch: "arm64" },
  alwaysOn: false,
  origins: [],
  admittedBy: [],
  status: "active",
  isSelf: false,
  connected: false,
  lastSyncedAt: null,
  ...overrides,
});

const makeStatus = (
  overrides: Partial<
    Pick<
      ProfileSyncStatus,
      "memberCount" | "connectedPeerCount" | "relay" | "relayUsable" | "lastReconciledAt"
    >
  > = {},
): Pick<
  ProfileSyncStatus,
  "memberCount" | "connectedPeerCount" | "relay" | "relayUsable" | "lastReconciledAt"
> => ({
  memberCount: 2,
  connectedPeerCount: 0,
  relay: null,
  lastReconciledAt: null,
  ...overrides,
});

describe("profileSyncHealth", () => {
  it("counts recently synced piped peers as reachable rather than reporting 0/1 offline", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    const self = makeMember({
      memberId: ProfileMemberId.make("member-self"),
      environmentId: EnvironmentId.make("env-self"),
      isSelf: true,
      connected: true,
    });
    const peer = makeMember({
      connected: false,
      transport: "pipe",
      lastSyncedAt: "2026-12-15T11:59:00.000Z",
    });

    const health = deriveProfileSyncHealth(makeStatus(), [self, peer], new Set(), now);
    expect(health).toEqual({
      activeMemberCount: 2,
      reachablePeerCount: 1,
      totalPeerCount: 1,
      allPeersReachable: true,
    });
    expect(isMemberReachable(peer, new Set(), false, now)).toBe(true);
    expect(inferMemberTransport(peer, false)).toBe("pipe");
  });

  it("reports offline peers once past the recent-sync window with no relay or direct link", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    const self = makeMember({
      memberId: ProfileMemberId.make("member-self"),
      environmentId: EnvironmentId.make("env-self"),
      isSelf: true,
    });
    const antiEntropyEdgePeer = makeMember({
      connected: false,
      transport: "pipe",
      lastSyncedAt: "2026-12-15T11:43:30.000Z",
    });
    expect(isMemberReachable(antiEntropyEdgePeer, new Set(), false, now)).toBe(true);

    const stalePeer = makeMember({
      connected: false,
      lastSyncedAt: "2026-12-15T11:39:59.000Z",
    });

    const health = deriveProfileSyncHealth(makeStatus(), [self, stalePeer], new Set(), now);
    expect(health.allPeersReachable).toBe(false);
    expect(health.reachablePeerCount).toBe(0);
    expect(isMemberReachable(stalePeer, new Set(), false, now)).toBe(false);
  });

  it("matches machine override namespaces across scalar and structured server settings", () => {
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "model-favorite", key: "claudeAgent/claude-opus-5-5" },
        "favorites",
      ),
    ).toBe(true);
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "model-pref", key: "claudeAgent" },
        "providerModelPreferences",
      ),
    ).toBe(true);
    expect(machineOverrideMatchesServerSettingKey({ ns: "mcp", key: "linear" }, "mcpServers")).toBe(
      true,
    );
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "settings-exec", key: "otlpUrls" },
        "observability",
      ),
    ).toBe(true);
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "device-host", key: "ssh/mac-studio" },
        "deviceHosts",
      ),
    ).toBe(true);
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "device-host", key: "eas/expo-1" },
        "deviceHosts",
      ),
    ).toBe(false);
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "settings-exec", key: "defaultProjectScripts" },
        "defaultProjectScripts",
      ),
    ).toBe(true);
    expect(
      machineOverrideMatchesServerSettingKey({ ns: "theme-default", key: "theme" }, "defaultTheme"),
    ).toBe(true);
    expect(
      machineOverrideMatchesServerSettingKey(
        { ns: "theme-default", key: "appearance" },
        "defaultAppearance",
      ),
    ).toBe(true);
    expect(
      hasMachineOverrideForServerKeys(new Set(["model-pref/claudeAgent"]), [
        "providerModelPreferences",
      ]),
    ).toBe(true);
    expect(
      hasMachineOverrideForServerKeys(new Set(["model-pref/claudeAgent"]), ["favorites"]),
    ).toBe(false);
  });
});
