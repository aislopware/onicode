import {
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
  admittedChildrenOfMember,
  buildApprovalFanOutPlan,
  canOfferSkillAutoAccept,
  checkBitwardenUnlockTransport,
  combinedInstructionsByteBudget,
  matchingApprovalPeers,
  sortProfileSyncMembers,
} from "./profileSync.logic";

const FIXED_ISO = "2026-12-09T10:00:00.000Z";

function makeApproval(
  overrides: Partial<ProfileSyncPendingApproval> = {},
): ProfileSyncPendingApproval {
  return {
    ns: "skill",
    key: "unslop",
    execHash: "sha256:abc123",
    originMemberId: ProfileMemberId.make("member-origin"),
    originLabel: "mac-mini",
    summary: "Updated SKILL.md",
    targetUrls: [],
    secretNames: [],
    warnings: [],
    isUpdate: true,
    canAutoAcceptUpdates: true,
    requiredScopes: ["providers:manage", "settings:write"],
    updatedAt: FIXED_ISO,
    ...overrides,
  };
}

function makeMember(
  overrides: Partial<ProfileSyncMemberSummary> & { readonly memberId: ProfileMemberId },
): ProfileSyncMemberSummary {
  return {
    environmentId: EnvironmentId.make(`env-${overrides.memberId}`),
    replicaId: null,
    label: String(overrides.memberId),
    alwaysOn: false,
    origins: [],
    status: "active",
    isSelf: false,
    admittedBy: [],
    connected: true,
    lastSyncedAt: FIXED_ISO,
    ...overrides,
  };
}

describe("checkBitwardenUnlockTransport", () => {
  it.each([
    { label: "HTTPS remote", input: { httpBaseUrl: "https://oni.example.com" }, transport: "tls" },
    { label: "WSS remote", input: { wsBaseUrl: "wss://oni.example.com/ws" }, transport: "tls" },
    {
      label: "Tailscale MagicDNS HTTP",
      input: { httpBaseUrl: "http://mac-mini.tail.ts.net:3773" },
      transport: "tailscale",
    },
    {
      label: "Tailscale MagicDNS WS",
      input: { wsBaseUrl: "ws://mac-mini.tail1234.ts.net:3773/ws" },
      transport: "tailscale",
    },
    {
      label: "Tailscale IPv6",
      input: { httpBaseUrl: "http://[fd7a:115c:a1e0::1]:3773" },
      transport: "tailscale",
    },
    {
      label: "CGNAT IP with explicit tailscale routeKind",
      input: { httpBaseUrl: "http://100.64.0.5:3773", routeKind: "tailscale" as const },
      transport: "tailscale",
    },
    {
      label: "CGNAT IP with explicit tailnet routeKind",
      input: { httpBaseUrl: "http://100.64.0.5:3773", routeKind: "tailnet" as const },
      transport: "tailscale",
    },
    {
      label: "Tailscale network flag",
      input: { httpBaseUrl: "http://192.168.1.50:3773", isTailscaleNetwork: true },
      transport: "tailscale",
    },
    {
      label: "Loopback IPv4",
      input: { httpBaseUrl: "http://127.0.0.1:3773" },
      transport: "loopback",
    },
    {
      label: "Loopback localhost",
      input: { httpBaseUrl: "http://localhost:3773" },
      transport: "loopback",
    },
    {
      label: "Loopback IPv6",
      input: { wsBaseUrl: "ws://[::1]:3773/ws" },
      transport: "loopback",
    },
    {
      label: "SSH tunnel flag",
      input: { isSshTunnel: true, httpBaseUrl: null },
      transport: "ssh",
    },
    {
      label: "SSH tunnel routeKind",
      input: { routeKind: "ssh" as const, httpBaseUrl: null },
      transport: "ssh",
    },
  ])("allows $label", ({ input, transport }) => {
    expect(checkBitwardenUnlockTransport(input)).toEqual({ allowed: true, transport });
  });

  it.each([
    { label: "plaintext LAN 192.168.x.x", input: { httpBaseUrl: "http://192.168.1.50:3773" } },
    { label: "plaintext LAN 10.x.x.x WS", input: { wsBaseUrl: "ws://10.0.0.5:3773/ws" } },
    { label: "plaintext LAN 172.16.x.x", input: { httpBaseUrl: "http://172.16.0.10:3773" } },
    {
      label: "unverified CGNAT 100.64.0.5 without tailscale route",
      input: { httpBaseUrl: "http://100.64.0.5:3773" },
    },
    {
      label: "unverified CGNAT 100.100.20.5 with vpn routeKind",
      input: { wsBaseUrl: "ws://100.100.20.5:3773", routeKind: "vpn" as const },
    },
    {
      label: "unverified CGNAT end 100.127.255.254",
      input: { httpBaseUrl: "http://100.127.255.254:3773" },
    },
    {
      label: "arbitrary *.localhost subdomain",
      input: { httpBaseUrl: "http://evil.localhost:3773" },
    },
    { label: "plaintext mDNS .local", input: { httpBaseUrl: "http://mac-mini.local:3773" } },
    { label: "plaintext public domain", input: { httpBaseUrl: "http://example.com:3773" } },
    { label: "plaintext public IP WS", input: { wsBaseUrl: "ws://198.51.100.10:3773/ws" } },
  ])("blocks $label", ({ input }) => {
    expect(checkBitwardenUnlockTransport(input)).toEqual({
      allowed: false,
      reason: "insecure_plaintext_lan",
    });
  });

  it("blocks missing or malformed URLs", () => {
    expect(checkBitwardenUnlockTransport({})).toEqual({
      allowed: false,
      reason: "unknown_transport",
    });
    expect(checkBitwardenUnlockTransport({ httpBaseUrl: "not a url" })).toEqual({
      allowed: false,
      reason: "unknown_transport",
    });
    expect(checkBitwardenUnlockTransport({ url: "ftp://files.example.com" })).toEqual({
      allowed: false,
      reason: "unknown_transport",
    });
  });
});

describe("canOfferSkillAutoAccept", () => {
  it("returns true only for skill updates explicitly eligible for auto-accept", () => {
    expect(
      canOfferSkillAutoAccept(
        makeApproval({ ns: "skill", isUpdate: true, canAutoAcceptUpdates: true }),
      ),
    ).toBe(true);
  });

  it("never offers auto-accept on fresh skill installs", () => {
    expect(
      canOfferSkillAutoAccept(
        makeApproval({ ns: "skill", isUpdate: false, canAutoAcceptUpdates: true }),
      ),
    ).toBe(false);
  });

  it("refuses auto-accept when policy or clock/equivocation disables it", () => {
    expect(
      canOfferSkillAutoAccept(
        makeApproval({ ns: "skill", isUpdate: true, canAutoAcceptUpdates: false }),
      ),
    ).toBe(false);
  });

  it("never offers auto-accept for non-skill namespaces", () => {
    for (const ns of ["plugin", "mcp", "workflow", "theme-css", "settings-exec"]) {
      expect(
        canOfferSkillAutoAccept(makeApproval({ ns, isUpdate: true, canAutoAcceptUpdates: true })),
      ).toBe(false);
    }
  });
});

describe("approval fan-out planning", () => {
  const profileA = ProfileId.make("profile-a");
  const profileB = ProfileId.make("profile-b");
  const primaryId = EnvironmentId.make("macbook");
  const peerMatchId = EnvironmentId.make("mac-mini");
  const peerUncheckedId = EnvironmentId.make("office-linux");
  const peerMismatchHashId = EnvironmentId.make("stale-peer");
  const peerOfflineId = EnvironmentId.make("offline-peer");
  const peerNoPermId = EnvironmentId.make("readonly-peer");
  const peerOtherProfileId = EnvironmentId.make("work-peer");

  const approval = makeApproval({ ns: "mcp", key: "github", execHash: "sha256:v2" });

  it("matches only connected, permitted same-profile peers with identical execHash", () => {
    const eligible = matchingApprovalPeers({
      primaryEnvironmentId: primaryId,
      primaryProfileId: profileA,
      approval,
      peers: [
        {
          environmentId: primaryId,
          label: "MacBook",
          profileId: profileA,
          connected: true,
          canApprove: true,
          pendingApprovals: [approval],
        },
        {
          environmentId: peerMatchId,
          label: "Mac mini",
          profileId: profileA,
          connected: true,
          canApprove: true,
          pendingApprovals: [approval],
        },
        {
          environmentId: peerUncheckedId,
          label: "Office Linux",
          profileId: profileA,
          connected: true,
          canApprove: true,
          pendingApprovals: [approval],
        },
        {
          environmentId: peerMismatchHashId,
          label: "Stale Peer",
          profileId: profileA,
          connected: true,
          canApprove: true,
          pendingApprovals: [makeApproval({ ns: "mcp", key: "github", execHash: "sha256:v1" })],
        },
        {
          environmentId: peerOfflineId,
          label: "Offline Peer",
          profileId: profileA,
          connected: false,
          canApprove: true,
          pendingApprovals: [approval],
        },
        {
          environmentId: peerNoPermId,
          label: "Read-only Peer",
          profileId: profileA,
          connected: true,
          canApprove: false,
          pendingApprovals: [approval],
        },
        {
          environmentId: peerOtherProfileId,
          label: "Work Peer",
          profileId: profileB,
          connected: true,
          canApprove: true,
          pendingApprovals: [approval],
        },
      ],
    });

    expect(eligible).toEqual([
      { environmentId: peerMatchId, label: "Mac mini" },
      { environmentId: peerUncheckedId, label: "Office Linux" },
    ]);

    const plan = buildApprovalFanOutPlan({
      primaryEnvironmentId: primaryId,
      primaryLabel: "MacBook",
      approval,
      eligiblePeers: eligible,
      selectedPeerIds: new Set([peerMatchId, peerMismatchHashId, primaryId]),
    });

    expect(plan).toEqual([
      {
        environmentId: primaryId,
        label: "MacBook",
        input: { ns: "mcp", key: "github", execHash: "sha256:v2" },
      },
      {
        environmentId: peerMatchId,
        label: "Mac mini",
        input: { ns: "mcp", key: "github", execHash: "sha256:v2" },
      },
    ]);
  });

  it("returns no fan-out peers when primary environment has no profileId", () => {
    const eligible = matchingApprovalPeers({
      primaryEnvironmentId: primaryId,
      primaryProfileId: null,
      approval,
      peers: [
        {
          environmentId: peerMatchId,
          label: "Mac mini",
          profileId: null,
          connected: true,
          canApprove: true,
          pendingApprovals: [approval],
        },
      ],
    });

    expect(eligible).toEqual([]);
  });
});

describe("lost-laptop admitted children & roster sorting", () => {
  it("lists non-removed children admitted by target and notes alternate active admitters", () => {
    const founder = ProfileMemberId.make("founder");
    const lostLaptop = ProfileMemberId.make("lost-laptop");
    const rogueChild = ProfileMemberId.make("rogue-child");
    const sharedChild = ProfileMemberId.make("shared-child");
    const oldRemoved = ProfileMemberId.make("old-removed");

    const members: ProfileSyncMemberSummary[] = [
      makeMember({ memberId: founder, label: "Mac mini", isSelf: true, status: "active" }),
      makeMember({
        memberId: lostLaptop,
        label: "Lost MacBook",
        admittedBy: [founder],
        status: "active",
      }),
      makeMember({
        memberId: rogueChild,
        label: "Unknown Device",
        admittedBy: [lostLaptop],
        status: "active",
      }),
      makeMember({
        memberId: sharedChild,
        label: "Office Desktop",
        admittedBy: [lostLaptop, founder],
        status: "active",
      }),
      makeMember({
        memberId: oldRemoved,
        label: "Old Laptop",
        admittedBy: [lostLaptop],
        status: "removed",
      }),
    ];

    const children = admittedChildrenOfMember(members, lostLaptop);
    expect(children.map((entry) => [entry.member.memberId, entry.hasOtherActiveAdmitter])).toEqual([
      [rogueChild, false],
      [sharedChild, true],
    ]);
  });

  it("sorts members with self first, then disputed, active (connected first), unendorsed, removed", () => {
    const input: ProfileSyncMemberSummary[] = [
      makeMember({ memberId: ProfileMemberId.make("m-removed"), label: "Old", status: "removed" }),
      makeMember({
        memberId: ProfileMemberId.make("m-offline"),
        label: "Offline",
        status: "active",
        connected: false,
      }),
      makeMember({
        memberId: ProfileMemberId.make("m-disputed"),
        label: "Disputed",
        status: "disputed",
      }),
      makeMember({
        memberId: ProfileMemberId.make("m-self"),
        label: "This Host",
        isSelf: true,
        status: "active",
      }),
      makeMember({
        memberId: ProfileMemberId.make("m-online"),
        label: "Online",
        status: "active",
        connected: true,
      }),
    ];

    const sorted = sortProfileSyncMembers(input);
    expect(sorted.map((member) => member.label)).toEqual([
      "This Host",
      "Disputed",
      "Online",
      "Offline",
      "Old",
    ]);
    expect(input[0]?.label).toBe("Old");
  });
});

describe("combinedInstructionsByteBudget", () => {
  it("flags Antigravity 24 KB limit and 32 KB warn limit using UTF-8 byte counts", () => {
    const below = combinedInstructionsByteBudget(["hello", "world"]);
    expect(below).toEqual({
      totalBytes: 10,
      overAntigravityLimit: false,
      overWarnLimit: false,
    });

    // Each CJK character is 3 UTF-8 bytes: 8,001 chars = 24,003 bytes.
    const cjkOverAgy = combinedInstructionsByteBudget(["中".repeat(8_001), ""]);
    expect(cjkOverAgy.totalBytes).toBe(24_003);
    expect(cjkOverAgy.totalBytes).toBeGreaterThan(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES);
    expect(cjkOverAgy.overAntigravityLimit).toBe(true);
    expect(cjkOverAgy.overWarnLimit).toBe(false);

    const overWarn = combinedInstructionsByteBudget(["a".repeat(20_000), "b".repeat(15_000)]);
    expect(overWarn.totalBytes).toBe(35_000);
    expect(overWarn.overAntigravityLimit).toBe(true);
    expect(overWarn.overWarnLimit).toBe(true);
  });
});
