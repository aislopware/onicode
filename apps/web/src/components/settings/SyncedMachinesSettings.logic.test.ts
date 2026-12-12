import {
  EnvironmentId,
  ProfileMemberId,
  ProfileReplicaId,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveProfileSyncBannerState,
  deriveProfileSyncHealth,
  groupPendingApprovalsAcrossMachines,
  humanizeMachineOverrideKey,
} from "./SyncedMachinesSettings.logic";

describe("SyncedMachinesSettings.logic", () => {
  it("reports piped / recently synced peers as reachable instead of false 0/1 offline", () => {
    const now = Date.parse("2026-12-12T10:00:00.000Z");
    const envSelf = EnvironmentId.make("env-mini");
    const envPeer = EnvironmentId.make("env-mbp");
    const members: ReadonlyArray<ProfileSyncMemberSummary> = [
      {
        memberId: ProfileMemberId.make("mem-1"),
        environmentId: envSelf,
        replicaId: ProfileReplicaId.make("rep-1"),
        label: "Mac mini",
        alwaysOn: true,
        origins: [],
        status: "active",
        isSelf: true,
        admittedBy: [],
        connected: true,
        lastSyncedAt: "2026-12-12T09:59:00.000Z",
      },
      {
        memberId: ProfileMemberId.make("mem-2"),
        environmentId: envPeer,
        replicaId: ProfileReplicaId.make("rep-2"),
        label: "MacBook Pro",
        alwaysOn: false,
        origins: [],
        status: "active",
        isSelf: false,
        admittedBy: [],
        connected: false,
        transport: "pipe",
        lastSyncedAt: "2026-12-12T09:58:00.000Z",
      },
    ];

    const health = deriveProfileSyncHealth(
      {
        memberCount: 2,
        connectedPeerCount: 0,
        relay: null,
        lastReconciledAt: "2026-12-12T09:58:00.000Z",
      },
      members,
      new Set([envSelf]),
      now,
    );
    expect(health.activeMemberCount).toBe(2);
    expect(health.totalPeerCount).toBe(1);
    expect(health.reachablePeerCount).toBe(1);
    expect(health.allPeersReachable).toBe(true);
  });

  it("humanizes internal override namespace/key pairs cleanly", () => {
    expect(humanizeMachineOverrideKey("settings", "ghqCloneLayout")).toBe("Ghq clone layout");
    expect(humanizeMachineOverrideKey("mcp-switch", "linear")).toBe("MCP server: linear");
    expect(humanizeMachineOverrideKey("provider", "claude-main")).toBe("Provider: claude-main");
  });

  it("groups identical pending approvals across machines into one card", () => {
    const approval: ProfileSyncPendingApproval = {
      ns: "mcp",
      key: "linear",
      execHash: "hash-1",
      originMemberId: ProfileMemberId.make("mem-1"),
      originLabel: "Mac mini",
      summary: "Linear MCP",
      detail: "",
      targetUrls: ["https://mcp.linear.app/sse"],
      secretNames: [],
      warnings: [],
      isUpdate: false,
      canAutoAcceptUpdates: false,
      requiredScopes: ["settings:write"],
      updatedAt: "2026-12-12T09:00:00.000Z",
    };

    const grouped = groupPendingApprovalsAcrossMachines([
      { environmentId: EnvironmentId.make("env-1"), label: "Mac mini", approvals: [approval] },
      { environmentId: EnvironmentId.make("env-2"), label: "MacBook Pro", approvals: [approval] },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.machines.map((m) => m.label)).toEqual(["Mac mini", "MacBook Pro"]);
  });

  it("distinguishes disconnected_peers, recently synced peers, and relay_unusable banner states", () => {
    const now = Date.parse("2026-12-12T10:00:00.000Z");
    const envSelf = EnvironmentId.make("env-self");
    const envPeer = EnvironmentId.make("env-peer");
    const staleMembers: ReadonlyArray<ProfileSyncMemberSummary> = [
      {
        memberId: ProfileMemberId.make("mem-1"),
        environmentId: envSelf,
        replicaId: ProfileReplicaId.make("rep-1"),
        label: "Workstation",
        alwaysOn: true,
        origins: [],
        status: "active",
        isSelf: true,
        admittedBy: [],
        connected: true,
        lastSyncedAt: "2026-12-12T09:59:00.000Z",
      },
      {
        memberId: ProfileMemberId.make("mem-2"),
        environmentId: envPeer,
        replicaId: ProfileReplicaId.make("rep-2"),
        label: "Laptop",
        alwaysOn: false,
        origins: [],
        status: "active",
        isSelf: false,
        admittedBy: [],
        connected: false,
        transport: "offline",
        lastSyncedAt: "2026-12-12T08:00:00.000Z",
      },
    ];

    expect(
      deriveProfileSyncBannerState(
        { memberCount: 2, connectedPeerCount: 0, relay: null, lastReconciledAt: null },
        staleMembers,
        new Set([envSelf]),
        now,
      ),
    ).toBe("disconnected_peers");

    // A recently synced peer suppresses the disconnected banner to avoid flicker between reconciles.
    expect(
      deriveProfileSyncBannerState(
        { memberCount: 2, connectedPeerCount: 0, relay: null, lastReconciledAt: null },
        [staleMembers[0]!, { ...staleMembers[1]!, lastSyncedAt: "2026-12-12T09:55:00.000Z" }],
        new Set([envSelf]),
        now,
      ),
    ).toBe("none");

    // S3 relay configured (enabled: true) but unusable (e.g. missing credentials/approval).
    expect(
      deriveProfileSyncBannerState(
        {
          memberCount: 2,
          connectedPeerCount: 0,
          relay: {
            kind: "s3",
            enabled: true,
            lastSyncedAt: null,
            endpoint: "https://s3.example.com",
            bucket: "b",
            region: "auto",
          },
          relayUsable: false,
          lastReconciledAt: null,
        },
        staleMembers,
        new Set([envSelf]),
        now,
      ),
    ).toBe("relay_unusable");

    // Disabled relay (enabled: false) counts as no active relay -> still shows disconnected_peers.
    expect(
      deriveProfileSyncBannerState(
        {
          memberCount: 2,
          connectedPeerCount: 0,
          relay: {
            kind: "folder",
            enabled: false,
            lastSyncedAt: null,
          },
          lastReconciledAt: null,
        },
        staleMembers,
        new Set([envSelf]),
        now,
      ),
    ).toBe("disconnected_peers");

    // Unusable relay does NOT count peers as reachable in sync health.
    const health = deriveProfileSyncHealth(
      {
        memberCount: 2,
        connectedPeerCount: 0,
        relay: { kind: "s3", enabled: true, lastSyncedAt: null },
        relayUsable: false,
        lastReconciledAt: null,
      },
      staleMembers,
      new Set([envSelf]),
      now,
    );
    expect(health.allPeersReachable).toBe(false);
    expect(health.reachablePeerCount).toBe(0);
  });
});
