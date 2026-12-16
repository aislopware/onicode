import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
  type ProfileSyncMemberSummary,
  type ProfileSyncStatus,
} from "@onicode/contracts";

import {
  computeFleetDriftSummary,
  createPendingAlwaysOnStore,
  deriveProfileSyncHealth,
  describeSyncKey,
  discoverUnaddedProfilePeers,
  hasMachineOverrideForServerKeys,
  inferMemberTransport,
  isEncryptedVoucherOrigin,
  isMemberReachable,
  machineOverrideMatchesServerSettingKey,
  memberTransportDisplayKind,
  resolveMemberAlwaysOnState,
  selectProfileGatewayEnvironmentId,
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

  it("hides misleading pipe badges on mobile and summarizes fleet drift & peer discovery", () => {
    expect(describeSyncKey("theme-css", "midnight")).toBe("Theme CSS: midnight");
    expect(describeSyncKey("workflow", "nightly")).toBe("Workflow: nightly");

    expect(
      memberTransportDisplayKind(
        { connected: false, origins: [], transport: "offline" },
        { relayEnabled: false, connectedToApp: true, canPipeBetweenPeers: false },
      ),
    ).toBe("offline");
    expect(
      memberTransportDisplayKind(
        { connected: false, origins: [], transport: "offline" },
        { relayEnabled: false, connectedToApp: true, canPipeBetweenPeers: true },
      ),
    ).toBe("pipe");
    expect(
      memberTransportDisplayKind(
        { connected: true, origins: [], transport: "pipe" },
        { relayEnabled: true, connectedToApp: true, canPipeBetweenPeers: false },
      ),
    ).toBe("relay");

    const drift = computeFleetDriftSummary([
      {
        memberId: ProfileMemberId.make("m1"),
        environmentId: EnvironmentId.make("env-1"),
        label: "Mac mini",
        updatedAt: "2026-12-16T00:00:00.000Z",
        settingsHashes: { "settings/favorites": "aaa", "settings/wordWrap": "bbb" },
        machineOverrides: [],
        providers: [{ instanceId: "claudeAgent", desiredEnabled: true, availability: "ready" }],
      },
      {
        memberId: ProfileMemberId.make("m2"),
        environmentId: EnvironmentId.make("env-2"),
        label: "MacBook Pro",
        updatedAt: "2026-12-16T00:00:00.000Z",
        settingsHashes: { "settings/favorites": "ccc", "settings/wordWrap": "bbb" },
        machineOverrides: [{ ns: "settings", key: "defaultAutoPull" }],
        providers: [
          { instanceId: "claudeAgent", desiredEnabled: true, availability: "needs_sign_in" },
        ],
      },
    ]);
    expect(drift.isFullyAligned).toBe(false);
    expect(drift.divergedKeys.map((k) => k.key)).toEqual(["settings/favorites"]);
    expect(drift.membersWithOverrides).toHaveLength(1);
    expect(drift.providerReadiness[0]?.hasMismatch).toBe(true);

    const discovered = discoverUnaddedProfilePeers({
      members: [
        makeMember({
          memberId: ProfileMemberId.make("m1"),
          environmentId: EnvironmentId.make("env-1"),
          isSelf: true,
          origins: ["https://mini.ts.net"],
        }),
        makeMember({
          memberId: ProfileMemberId.make("m2"),
          environmentId: EnvironmentId.make("env-2"),
          label: "MacBook Pro",
          origins: ["http://192.168.1.9:3773", "https://mbp.ts.net"],
          connected: true,
        }),
        makeMember({
          memberId: ProfileMemberId.make("m3"),
          environmentId: EnvironmentId.make("env-3"),
          label: "Already Added",
          origins: ["https://added.ts.net"],
        }),
      ],
      savedEnvironmentIds: new Set([EnvironmentId.make("env-3")]),
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.preferredOrigin).toBe("https://mbp.ts.net");

    expect(
      selectProfileGatewayEnvironmentId({
        localEnvironmentId: null,
        connectedEnvironmentIds: [EnvironmentId.make("env-b"), EnvironmentId.make("env-a")],
        profileMemberEnvironmentIds: new Set([EnvironmentId.make("env-b")]),
      }),
    ).toBe(EnvironmentId.make("env-b"));

    // Desktop never pulls profile themes/defaults from arbitrary unjoined remote hosts.
    expect(
      selectProfileGatewayEnvironmentId({
        localEnvironmentId: null,
        connectedEnvironmentIds: [EnvironmentId.make("env-remote")],
        profileMemberEnvironmentIds: new Set(),
      }),
    ).toBeNull();
    expect(
      selectProfileGatewayEnvironmentId({
        localEnvironmentId: null,
        connectedEnvironmentIds: [EnvironmentId.make("env-remote")],
        profileMemberEnvironmentIds: new Set(),
        allowUnjoinedFallback: true,
      }),
    ).toBe(EnvironmentId.make("env-remote"));
  });

  it("rejects loopback, link-local, credentialed, and non-http origins when ranking peer routes", () => {
    const discovered = discoverUnaddedProfilePeers({
      members: [
        makeMember({
          memberId: ProfileMemberId.make("m2"),
          environmentId: EnvironmentId.make("env-2"),
          label: "Remote",
          origins: [
            "http://127.0.0.1:3773",
            "http://localhost:3773",
            "http://169.254.169.254/latest",
            "http://[::ffff:127.0.0.1]:3773",
            "http://[::ffff:169.254.169.254]",
            "http://[::ffff:0.0.0.0]:3773",
            "https://user:pass@evil.ts.net",
            "ws://192.168.1.20:3773",
            "wss://remote.ts.net",
          ],
          connected: true,
        }),
      ],
      savedEnvironmentIds: new Set(),
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.origins).toEqual(["https://remote.ts.net", "http://192.168.1.20:3773"]);

    // Plaintext HTTP peers stay visible for manual discovery, but voucher redemption requires TLS.
    expect(isEncryptedVoucherOrigin("https://remote.ts.net")).toBe(true);
    expect(isEncryptedVoucherOrigin("wss://remote.ts.net")).toBe(true);
    expect(isEncryptedVoucherOrigin("http://192.168.1.20:3773")).toBe(false);
    expect(isEncryptedVoucherOrigin("http://100.64.0.10:3773")).toBe(false);
    expect(isEncryptedVoucherOrigin("https://user:pass@remote.ts.net")).toBe(false);
    expect(isEncryptedVoucherOrigin("https://127.0.0.1:8443")).toBe(false);
  });

  it("resolves Always-on toggle target, identity match, authoritative peer state, and optimistic fallback", () => {
    const profileA = ProfileId.make("prof-a");
    const profileB = ProfileId.make("prof-b");
    const selfEnvId = EnvironmentId.make("env-self");
    const peerEnvId = EnvironmentId.make("env-peer");
    const peerMemberId = ProfileMemberId.make("mem-peer");
    const otherMemberId = ProfileMemberId.make("mem-rejoined");
    const peer = makeMember({
      memberId: peerMemberId,
      environmentId: peerEnvId,
      alwaysOn: true,
      isSelf: false,
    });
    const peerStatusMatch = {
      enabled: true,
      profileId: profileA,
      profileName: "Personal",
      memberId: peerMemberId,
      replicaId: null,
      clockState: "ok",
      memberCount: 2,
      connectedPeerCount: 1,
      pendingApprovalCount: 0,
      attentionCount: 0,
      tombstoneCount: 0,
      blobBytes: 0,
      relay: null,
      lastReconciledAt: null,
    } satisfies ProfileSyncStatus;

    // Connected peer with matching status prefers its own self-record alwaysOn over lagging host copy.
    const fromPeerSelf = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      peerStatusByEnvironmentId: new Map([[peerEnvId, peerStatusMatch]]),
      selfAlwaysOnByMemberId: new Map([[peerMemberId, false]]),
    });
    expect(fromPeerSelf).toEqual({
      targetEnvironmentId: peerEnvId,
      targetConnected: true,
      memberIdentityMismatch: false,
      authoritativeAlwaysOn: false,
      effectiveAlwaysOn: false,
    });

    // Optimistic override applies while authoritative state still equals previousValue, then yields.
    const token = Symbol("toggle");
    const whileLagging = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      peerStatusByEnvironmentId: new Map([[peerEnvId, peerStatusMatch]]),
      pendingOverride: { value: false, previousValue: true, token },
    });
    expect(whileLagging.effectiveAlwaysOn).toBe(false);

    const onceConverged = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: { ...peer, alwaysOn: false },
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      peerStatusByEnvironmentId: new Map([[peerEnvId, peerStatusMatch]]),
      pendingOverride: { value: false, previousValue: true, token },
    });
    expect(onceConverged.effectiveAlwaysOn).toBe(false);

    // Mismatched memberId or profileId disables toggling and ignores mismatched peer self state.
    const mismatchedMember = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      peerStatusByEnvironmentId: new Map([
        [peerEnvId, { ...peerStatusMatch, memberId: otherMemberId }],
      ]),
      selfAlwaysOnByMemberId: new Map([[peerMemberId, false]]),
    });
    expect(mismatchedMember.targetConnected).toBe(false);
    expect(mismatchedMember.memberIdentityMismatch).toBe(true);
    expect(mismatchedMember.authoritativeAlwaysOn).toBe(true);

    const mismatchedProfile = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      peerStatusByEnvironmentId: new Map([
        [peerEnvId, { ...peerStatusMatch, profileId: profileB }],
      ]),
    });
    expect(mismatchedProfile.targetConnected).toBe(false);
    expect(mismatchedProfile.memberIdentityMismatch).toBe(true);

    // Disconnected peer cannot be toggled and ignores selfAlwaysOnByMemberId.
    const disconnected = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId]),
      peerStatusByEnvironmentId: new Map([[peerEnvId, peerStatusMatch]]),
      selfAlwaysOnByMemberId: new Map([[peerMemberId, false]]),
    });
    expect(disconnected.targetConnected).toBe(false);
    expect(disconnected.memberIdentityMismatch).toBe(false);
    expect(disconnected.authoritativeAlwaysOn).toBe(true);

    // Unloaded peer status does not trust selfAlwaysOnByMemberId until status confirms profile/member.
    const unloadedPeerStatus = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: peer,
      connectedEnvironmentIds: new Set([selfEnvId, peerEnvId]),
      selfAlwaysOnByMemberId: new Map([[peerMemberId, false]]),
    });
    expect(unloadedPeerStatus.authoritativeAlwaysOn).toBe(true);

    // Self row never reads peer selfAlwaysOnByMemberId map.
    const selfRow = resolveMemberAlwaysOnState({
      activeEnvironmentId: selfEnvId,
      activeProfileId: profileA,
      member: { ...peer, isSelf: true, environmentId: selfEnvId, alwaysOn: true },
      connectedEnvironmentIds: new Set([selfEnvId]),
      selfAlwaysOnByMemberId: new Map([[peerMemberId, false]]),
    });
    expect(selfRow.authoritativeAlwaysOn).toBe(true);
  });

  it("clears converged optimistic alwaysOn overrides without resurrection and guards post-unmount timers", () => {
    vi.useFakeTimers();
    try {
      const store = createPendingAlwaysOnStore();
      const memberId = ProfileMemberId.make("mem-peer");
      let notifications = 0;
      const unsubscribe = store.subscribe(() => {
        notifications += 1;
      });

      store.set(memberId, false, true, 30_000);
      const pending = store.getSnapshot().get(memberId);
      expect(pending?.value).toBe(false);
      expect(pending?.previousValue).toBe(true);
      expect(notifications).toBe(1);

      // Mismatched token does not clear the active override.
      store.clearMatching([[memberId, Symbol("stale")]]);
      expect(store.getSnapshot().has(memberId)).toBe(true);

      // Matching token clears the override and cancels its fallback timer so a remote flip
      // back to previousValue within 30s cannot resurrect it.
      store.clearMatching([[memberId, pending!.token]]);
      expect(store.getSnapshot().has(memberId)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // Fallback timer expires stale overrides that never converge.
      store.set(memberId, false, true, 30_000);
      expect(store.getSnapshot().has(memberId)).toBe(true);
      vi.advanceTimersByTime(30_000);
      expect(store.getSnapshot().has(memberId)).toBe(false);

      // dispose() cancels timers and prevents in-flight callbacks from scheduling leaked timers;
      // activate() restores the store for React StrictMode remounts.
      store.set(memberId, false, true, 30_000);
      expect(vi.getTimerCount()).toBe(1);
      store.dispose();
      expect(vi.getTimerCount()).toBe(0);
      store.set(memberId, true, false, 30_000);
      expect(vi.getTimerCount()).toBe(0);
      store.activate();
      store.set(memberId, true, false, 30_000);
      expect(vi.getTimerCount()).toBe(1);
      store.dispose();
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});
