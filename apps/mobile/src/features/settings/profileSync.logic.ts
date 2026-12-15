import {
  INSTRUCTIONS_WARN_BYTES,
  instructionsByteLength,
  type EnvironmentId,
  type ProfileId,
  type ProfileMemberId,
  type ProfileSyncApproveInput,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
} from "@onicode/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@onicode/shared/hostClassification";
import { mSource, msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import type { MessageResolver } from "../../i18n/messages";

/** Antigravity drops instructions beyond 24,000 bytes; warn before crossing it. */
export const ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES = 24_000;

export type BitwardenUnlockTransportResult =
  | { readonly allowed: true; readonly transport: "tls" | "loopback" | "tailscale" | "ssh" }
  | { readonly allowed: false; readonly reason: "insecure_plaintext_lan" | "unknown_transport" };

export interface BitwardenUnlockTransportInput {
  readonly url?: string | null;
  readonly httpBaseUrl?: string | null;
  readonly wsBaseUrl?: string | null;
  readonly routeKind?:
    | "tailscale"
    | "tailnet"
    | "lan"
    | "vpn"
    | "public"
    | "loopback"
    | "ssh"
    | null;
  readonly isTailscaleNetwork?: boolean;
  readonly isSshTunnel?: boolean;
}

/**
 * Mirrors server `assertSecureBitwardenUnlockTransport`: allows HTTPS/WSS, loopback, verified
 * Tailscale routes (.ts.net, fd7a:115c:a1e0::/48, or tailscale routeKind), or SSH tunnels; blocks
 * plaintext LAN, public, and unverified 100.64.0.0/10 CGNAT HTTP/WS endpoints.
 */
export function checkBitwardenUnlockTransport(
  input: BitwardenUnlockTransportInput,
): BitwardenUnlockTransportResult {
  if (input.isSshTunnel === true || input.routeKind === "ssh") {
    return { allowed: true, transport: "ssh" };
  }
  const candidate = input.url ?? input.wsBaseUrl ?? input.httpBaseUrl;
  if (candidate === null || candidate === undefined || candidate.trim().length === 0) {
    return { allowed: false, reason: "unknown_transport" };
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { allowed: false, reason: "unknown_transport" };
  }
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    return { allowed: true, transport: "tls" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") {
    return { allowed: false, reason: "unknown_transport" };
  }
  if (isLocalLoopbackHost(parsed.hostname)) {
    return { allowed: true, transport: "loopback" };
  }
  if (
    input.isTailscaleNetwork === true ||
    input.routeKind === "tailscale" ||
    input.routeKind === "tailnet" ||
    isTailnetHost(parsed.hostname)
  ) {
    return { allowed: true, transport: "tailscale" };
  }
  return { allowed: false, reason: "insecure_plaintext_lan" };
}

/**
 * Auto-accept (`unslop`) opt-in is strictly restricted to updates of previously approved skills
 * where the server permits auto-accept; never offered on first install or other namespaces.
 */
export function canOfferSkillAutoAccept(
  approval: Pick<ProfileSyncPendingApproval, "ns" | "isUpdate" | "canAutoAcceptUpdates">,
): boolean {
  return (
    approval.ns === "skill" && approval.isUpdate === true && approval.canAutoAcceptUpdates === true
  );
}

export interface ApprovalPeerCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly profileId: ProfileId | null;
  readonly connected: boolean;
  readonly canApprove: boolean;
  readonly pendingApprovals: ReadonlyArray<ProfileSyncPendingApproval>;
}

export interface EligibleApprovalPeer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface ApprovalFanOutTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly input: ProfileSyncApproveInput;
}

/**
 * Finds other connected peers in the same profile that have the exact same pending Class B item
 * and `execHash` waiting for local approval, and where this session holds approval permission.
 */
export function matchingApprovalPeers(params: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly primaryProfileId: ProfileId | null;
  readonly approval: Pick<ProfileSyncPendingApproval, "ns" | "key" | "execHash">;
  readonly peers: ReadonlyArray<ApprovalPeerCandidate>;
}): ReadonlyArray<EligibleApprovalPeer> {
  if (params.primaryProfileId === null) return [];
  const matches: EligibleApprovalPeer[] = [];
  for (const peer of params.peers) {
    if (peer.environmentId === params.primaryEnvironmentId) continue;
    if (!peer.connected || !peer.canApprove) continue;
    if (peer.profileId !== params.primaryProfileId) continue;
    const hasExactMatch = peer.pendingApprovals.some(
      (entry) =>
        entry.ns === params.approval.ns &&
        entry.key === params.approval.key &&
        entry.execHash === params.approval.execHash,
    );
    if (hasExactMatch) {
      matches.push({ environmentId: peer.environmentId, label: peer.label });
    }
  }
  return matches;
}

/**
 * Builds independent local `profileSync.approve` calls: always includes the primary environment,
 * plus only those eligible connected peers explicitly toggled on by the user.
 */
export function buildApprovalFanOutPlan(params: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly primaryLabel: string;
  readonly approval: Pick<ProfileSyncPendingApproval, "ns" | "key" | "execHash">;
  readonly eligiblePeers: ReadonlyArray<EligibleApprovalPeer>;
  readonly selectedPeerIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<ApprovalFanOutTarget> {
  const input: ProfileSyncApproveInput = {
    ns: params.approval.ns,
    key: params.approval.key,
    execHash: params.approval.execHash,
  };
  const plan: ApprovalFanOutTarget[] = [
    {
      environmentId: params.primaryEnvironmentId,
      label: params.primaryLabel,
      input,
    },
  ];
  const seen = new Set<EnvironmentId>([params.primaryEnvironmentId]);
  for (const peer of params.eligiblePeers) {
    if (seen.has(peer.environmentId)) continue;
    if (!params.selectedPeerIds.has(peer.environmentId)) continue;
    seen.add(peer.environmentId);
    plan.push({
      environmentId: peer.environmentId,
      label: peer.label,
      input,
    });
  }
  return plan;
}

export interface AdmittedChildMember {
  readonly member: ProfileSyncMemberSummary;
  readonly hasOtherActiveAdmitter: boolean;
}

/** Non-removed members whose provenance includes `targetMemberId`, for lost-laptop `keepAdmitted` review. */
export function admittedChildrenOfMember(
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  targetMemberId: ProfileMemberId,
): ReadonlyArray<AdmittedChildMember> {
  const activeOtherIds = new Set<ProfileMemberId>();
  for (const member of members) {
    if (member.memberId !== targetMemberId && member.status === "active") {
      activeOtherIds.add(member.memberId);
    }
  }
  const children: AdmittedChildMember[] = [];
  for (const member of members) {
    if (member.memberId === targetMemberId || member.status === "removed") continue;
    if (!member.admittedBy.includes(targetMemberId)) continue;
    const hasOtherActiveAdmitter = member.admittedBy.some(
      (admitterId) => admitterId !== targetMemberId && activeOtherIds.has(admitterId),
    );
    children.push({ member, hasOtherActiveAdmitter });
  }
  return children;
}

const MEMBER_STATUS_RANK: Readonly<Record<ProfileSyncMemberSummary["status"], number>> = {
  disputed: 0,
  active: 1,
  unendorsed: 2,
  removed: 3,
};

/** Hermes-safe member ordering: self first, then disputed, active (connected first), unendorsed, removed. */
export function sortProfileSyncMembers(
  members: ReadonlyArray<ProfileSyncMemberSummary>,
): ReadonlyArray<ProfileSyncMemberSummary> {
  return [...members].sort((left, right) => {
    if (left.isSelf !== right.isSelf) return left.isSelf ? -1 : 1;
    const rankDiff = MEMBER_STATUS_RANK[left.status] - MEMBER_STATUS_RANK[right.status];
    if (rankDiff !== 0) return rankDiff;
    if (left.connected !== right.connected) return left.connected ? -1 : 1;
    return left.label.localeCompare(right.label);
  });
}

export function combinedInstructionsByteBudget(
  texts: ReadonlyArray<string>,
  warnBytes: number = INSTRUCTIONS_WARN_BYTES,
): {
  readonly totalBytes: number;
  readonly overAntigravityLimit: boolean;
  readonly overWarnLimit: boolean;
} {
  let totalBytes = 0;
  for (const text of texts) {
    totalBytes += instructionsByteLength(text);
  }
  return {
    totalBytes,
    overAntigravityLimit: totalBytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
    overWarnLimit: totalBytes > warnBytes,
  };
}

export function profileSyncNamespaceLabel(ns: string, resolve: MessageResolver = mSource): string {
  switch (ns) {
    case "skill":
      return resolve(msg("Skill"));
    case "plugin":
      return resolve(msg("Plugin"));
    case "mcp":
    case "mcp-switch":
      return resolve(msg("MCP server"));
    case "workflow":
      return resolve(msg("Workflow"));
    case "provider":
    case "provider-exec":
      return resolve(msg("Provider"));
    case "theme":
    case "theme-css":
    case "theme-default":
      return resolve(msg("Theme CSS"));
    case "device-host":
      return resolve(msg("Device host"));
    case "settings-exec":
    case "repo-exec":
      return resolve(msg("Scripts & endpoints"));
    case "relay":
      return resolve(msg("Relay"));
    case "secret-provider":
      return resolve(msg("Secret provider"));
    case "text-generator":
      return resolve(msg("Text generator"));
    case "usage-source":
      return resolve(msg("Usage source"));
    case "source-control-exec":
      return resolve(msg("Source control"));
    case "schedule":
      return resolve(msg("Schedule"));
    default:
      return resolve(msg("Synced item"));
  }
}

export function profileSyncNamespaceIcon(ns: string): AppSymbolName {
  switch (ns) {
    case "skill":
      return "doc.text";
    case "plugin":
      return "cube";
    case "mcp":
    case "mcp-switch":
      return "wrench.and.screwdriver";
    case "workflow":
      return "flowchart";
    case "provider":
    case "provider-exec":
      return "person.crop.circle";
    case "theme":
    case "theme-css":
    case "theme-default":
      return "paintbrush";
    case "device-host":
      return "iphone";
    case "settings-exec":
    case "repo-exec":
      return "terminal";
    case "relay":
      return "cloud";
    case "secret-provider":
      return { ios: "lock", android: "lock" };
    case "text-generator":
      return "text.bubble";
    case "usage-source":
      return "chart.bar.xaxis";
    case "source-control-exec":
      return "arrow.triangle.branch";
    case "schedule":
      return "clock";
    default:
      return "arrow.triangle.2.circlepath";
  }
}
