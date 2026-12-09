import {
  type EnvironmentId,
  type IsoDateTime,
  type ProfileMemberId,
  type ProfileReplicaId,
  ProfileSyncMemberAdmit,
  ProfileSyncMemberRemoved,
  ProfileSyncMemberReplica,
  ProfileSyncMemberSelf,
} from "@onicode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { parseRaw32PublicKey } from "./ProfileCrypto.ts";

export const MEMBER_NAMESPACE = "member";
export const PROFILE_NAMESPACE = "profile";
export const PROFILE_MIN_PROTOCOL_KEY = "min_protocol";

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

const decodeMemberAdmitJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProfileSyncMemberAdmit),
);
const encodeMemberAdmitJson = Schema.encodeSync(Schema.fromJsonString(ProfileSyncMemberAdmit));
const decodeMemberSelfJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProfileSyncMemberSelf),
);
const encodeMemberSelfJson = Schema.encodeSync(Schema.fromJsonString(ProfileSyncMemberSelf));
const decodeMemberReplicaJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProfileSyncMemberReplica),
);
const encodeMemberReplicaJson = Schema.encodeSync(Schema.fromJsonString(ProfileSyncMemberReplica));
const decodeMemberRemovedJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProfileSyncMemberRemoved),
);
const encodeMemberRemovedJson = Schema.encodeSync(Schema.fromJsonString(ProfileSyncMemberRemoved));

export type ParsedMemberKey =
  | {
      readonly kind: "admit";
      readonly memberId: ProfileMemberId;
      readonly admitter: ProfileMemberId;
    }
  | { readonly kind: "self"; readonly memberId: ProfileMemberId }
  | { readonly kind: "replica"; readonly memberId: ProfileMemberId }
  | { readonly kind: "removed"; readonly memberId: ProfileMemberId };

export interface RosterMemberEntry {
  readonly ns: string;
  readonly key: string;
  readonly purgeGen: number;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly originMemberId: ProfileMemberId;
  readonly originReplicaId: ProfileReplicaId;
  readonly entryId: string;
  readonly deleted: number;
  readonly value: Uint8Array | null;
}

export interface LocalRosterDecision {
  readonly kind: string;
  readonly targetId: string;
  readonly decision: string;
}

export interface MemberIdentityRecord {
  readonly memberId: ProfileMemberId;
  readonly environmentId: EnvironmentId;
  readonly signPubKeyB64: string;
  readonly encPubKeyB64: string;
  readonly admittedBy: ReadonlyArray<ProfileMemberId>;
}

export interface ResolvedRemovalRecord {
  readonly target: ProfileMemberId;
  readonly by: ProfileMemberId;
  readonly keepAdmitted: ReadonlyArray<ProfileMemberId>;
  readonly reason?: string;
  readonly removedAt: IsoDateTime;
  readonly entryId: string;
}

export interface DoubleSuccessionConflict {
  readonly memberId: ProfileMemberId;
  readonly parentReplicaId: ProfileReplicaId;
  readonly successorReplicaIds: ReadonlyArray<ProfileReplicaId>;
}

export interface ConflictingAdmitEdge {
  readonly memberId: ProfileMemberId;
  readonly admitter: ProfileMemberId;
  readonly entryId: string;
}

export interface ResolvedRoster {
  readonly founderMemberId: ProfileMemberId;
  readonly everAdmitted: ReadonlySet<ProfileMemberId>;
  readonly activeMembers: ReadonlySet<ProfileMemberId>;
  readonly removedMembers: ReadonlySet<ProfileMemberId>;
  readonly disputedMembers: ReadonlySet<ProfileMemberId>;
  readonly unkeptChildren: ReadonlySet<ProfileMemberId>;
  readonly acceptedRemovals: ReadonlyArray<ResolvedRemovalRecord>;
  readonly defeatedRemovals: ReadonlyArray<ResolvedRemovalRecord>;
  readonly disputedRemovals: ReadonlyArray<ResolvedRemovalRecord>;
  readonly identities: ReadonlyMap<ProfileMemberId, MemberIdentityRecord>;
  readonly selfRecords: ReadonlyMap<ProfileMemberId, ProfileSyncMemberSelf>;
  readonly latestReplicas: ReadonlyMap<ProfileMemberId, ProfileSyncMemberReplica>;
  readonly doubleSuccessions: ReadonlyArray<DoubleSuccessionConflict>;
  readonly conflictingAdmitEdges: ReadonlyArray<ConflictingAdmitEdge>;
}

export type MemberEntryValidationResult =
  | { readonly ok: true; readonly parsedKey: ParsedMemberKey }
  | { readonly ok: false; readonly reason: string };

export interface BootSuccessionInput {
  readonly memberId: ProfileMemberId;
  readonly localReplicaId: ProfileReplicaId | null;
  readonly localNextSeq: number;
  readonly peerObservedMaxSeq: number;
  readonly dbRebuilt: boolean;
  readonly replicaEntries: ReadonlyArray<{
    readonly memberId: ProfileMemberId;
    readonly replicaId: ProfileReplicaId;
    readonly succeeds: ProfileReplicaId | null;
  }>;
}

export interface BootSuccessionEvaluation {
  readonly needsSuccession: boolean;
  readonly reason: "db_rebuilt" | "peer_ahead" | "missing_replica" | "none";
  readonly succeedsReplicaId: ProfileReplicaId | null;
  readonly shouldRotateRelayKey: boolean;
  readonly doubleSuccessions: ReadonlyArray<DoubleSuccessionConflict>;
}

export function memberAdmitKey(memberId: ProfileMemberId, admitter: ProfileMemberId): string {
  return `${memberId}/admit/${admitter}`;
}

export function memberSelfKey(memberId: ProfileMemberId): string {
  return `${memberId}/self`;
}

export function memberReplicaKey(memberId: ProfileMemberId): string {
  return `${memberId}/replica`;
}

export function memberRemovedKey(memberId: ProfileMemberId): string {
  return `${memberId}/removed`;
}

export function encodeMemberAdmitValue(payload: ProfileSyncMemberAdmit): Uint8Array {
  return UTF8_ENCODER.encode(encodeMemberAdmitJson(payload));
}

export function encodeMemberSelfValue(payload: ProfileSyncMemberSelf): Uint8Array {
  return UTF8_ENCODER.encode(encodeMemberSelfJson(payload));
}

export function encodeMemberReplicaValue(payload: ProfileSyncMemberReplica): Uint8Array {
  return UTF8_ENCODER.encode(encodeMemberReplicaJson(payload));
}

export function encodeMemberRemovedValue(payload: ProfileSyncMemberRemoved): Uint8Array {
  return UTF8_ENCODER.encode(encodeMemberRemovedJson(payload));
}

export function decodeMemberAdmitValue(value: Uint8Array | null): ProfileSyncMemberAdmit | null {
  if (value === null) return null;
  return Option.getOrNull(decodeMemberAdmitJson(UTF8_DECODER.decode(value)));
}

export function decodeMemberSelfValue(value: Uint8Array | null): ProfileSyncMemberSelf | null {
  if (value === null) return null;
  return Option.getOrNull(decodeMemberSelfJson(UTF8_DECODER.decode(value)));
}

export function decodeMemberReplicaValue(
  value: Uint8Array | null,
): ProfileSyncMemberReplica | null {
  if (value === null) return null;
  return Option.getOrNull(decodeMemberReplicaJson(UTF8_DECODER.decode(value)));
}

export function decodeMemberRemovedValue(
  value: Uint8Array | null,
): ProfileSyncMemberRemoved | null {
  if (value === null) return null;
  return Option.getOrNull(decodeMemberRemovedJson(UTF8_DECODER.decode(value)));
}

export function parseMemberKey(key: string): ParsedMemberKey | null {
  const parts = key.split("/");
  if (parts.some((part) => part.length === 0)) {
    return null;
  }
  if (parts.length === 3 && parts[1] === "admit") {
    return {
      kind: "admit",
      memberId: parts[0] as ProfileMemberId,
      admitter: parts[2] as ProfileMemberId,
    };
  }
  if (parts.length === 2) {
    const memberId = parts[0] as ProfileMemberId;
    if (parts[1] === "self") return { kind: "self", memberId };
    if (parts[1] === "replica") return { kind: "replica", memberId };
    if (parts[1] === "removed") return { kind: "removed", memberId };
  }
  return null;
}

export function admitIdentityMatches(
  left: Pick<ProfileSyncMemberAdmit, "environmentId" | "signPubKeyB64" | "encPubKeyB64">,
  right: Pick<ProfileSyncMemberAdmit, "environmentId" | "signPubKeyB64" | "encPubKeyB64">,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.signPubKeyB64 === right.signPubKeyB64 &&
    left.encPubKeyB64 === right.encPubKeyB64
  );
}

export function validateMemberEntry(
  entry: RosterMemberEntry,
  existingAdmitForMember?: Pick<
    ProfileSyncMemberAdmit,
    "environmentId" | "signPubKeyB64" | "encPubKeyB64"
  > | null,
): MemberEntryValidationResult {
  if (entry.ns !== MEMBER_NAMESPACE) {
    return { ok: false, reason: "Entry namespace is not member." };
  }
  if (entry.purgeGen !== 0) {
    return { ok: false, reason: "Member entries must have purgeGen = 0." };
  }
  const parsedKey = parseMemberKey(entry.key);
  if (parsedKey === null) {
    return { ok: false, reason: "Unrecognized member key shape." };
  }

  switch (parsedKey.kind) {
    case "admit": {
      if (entry.deleted !== 0) {
        return { ok: false, reason: "Member admit edges are grow-only and cannot be deleted." };
      }
      if (entry.originMemberId !== parsedKey.admitter) {
        return { ok: false, reason: "Member admit edge origin must match admitter." };
      }
      const payload = decodeMemberAdmitValue(entry.value);
      if (payload === null) {
        return { ok: false, reason: "Invalid member admit payload." };
      }
      if (payload.memberId !== parsedKey.memberId || payload.admittedBy !== parsedKey.admitter) {
        return { ok: false, reason: "Member admit payload IDs do not match key." };
      }
      if (
        parseRaw32PublicKey(payload.signPubKeyB64) === null ||
        parseRaw32PublicKey(payload.encPubKeyB64) === null
      ) {
        return { ok: false, reason: "Member admit public keys must decode to 32 bytes." };
      }
      if (
        existingAdmitForMember !== undefined &&
        existingAdmitForMember !== null &&
        !admitIdentityMatches(payload, existingAdmitForMember)
      ) {
        return {
          ok: false,
          reason: "Member admit identity conflicts with an existing admit edge.",
        };
      }
      return { ok: true, parsedKey };
    }
    case "self": {
      if (entry.originMemberId !== parsedKey.memberId) {
        return { ok: false, reason: "Member self record must be authored by the member itself." };
      }
      if (entry.deleted === 0 && decodeMemberSelfValue(entry.value) === null) {
        return { ok: false, reason: "Invalid member self payload." };
      }
      return { ok: true, parsedKey };
    }
    case "replica": {
      if (entry.originMemberId !== parsedKey.memberId) {
        return {
          ok: false,
          reason: "Member replica record must be authored by the member itself.",
        };
      }
      if (entry.deleted === 0 && decodeMemberReplicaValue(entry.value) === null) {
        return { ok: false, reason: "Invalid member replica payload." };
      }
      return { ok: true, parsedKey };
    }
    case "removed": {
      if (entry.deleted !== 0) {
        return { ok: false, reason: "Member removal is terminal and cannot be deleted." };
      }
      const payload = decodeMemberRemovedValue(entry.value);
      if (payload === null) {
        return { ok: false, reason: "Invalid member removed payload." };
      }
      if (payload.removedBy !== entry.originMemberId) {
        return { ok: false, reason: "Member removal removedBy must match originMemberId." };
      }
      return { ok: true, parsedKey };
    }
  }
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function compareMemberEntries(left: RosterMemberEntry, right: RosterMemberEntry): number {
  if (left.purgeGen !== right.purgeGen) return left.purgeGen < right.purgeGen ? -1 : 1;
  if (left.hlcWall !== right.hlcWall) return left.hlcWall < right.hlcWall ? -1 : 1;
  if (left.hlcCnt !== right.hlcCnt) return left.hlcCnt < right.hlcCnt ? -1 : 1;
  return (
    compareLex(left.originMemberId, right.originMemberId) ||
    compareLex(left.originReplicaId, right.originReplicaId) ||
    compareLex(left.entryId, right.entryId)
  );
}

export function detectDoubleSuccessions(
  replicaEntries: ReadonlyArray<{
    readonly memberId: ProfileMemberId;
    readonly replicaId: ProfileReplicaId;
    readonly succeeds: ProfileReplicaId | null;
  }>,
): ReadonlyArray<DoubleSuccessionConflict> {
  const byParent = new Map<
    string,
    { memberId: ProfileMemberId; parent: ProfileReplicaId; children: Set<ProfileReplicaId> }
  >();
  for (const entry of replicaEntries) {
    if (entry.succeeds === null) continue;
    const mapKey = `${entry.memberId}\0${entry.succeeds}`;
    let group = byParent.get(mapKey);
    if (group === undefined) {
      group = {
        memberId: entry.memberId,
        parent: entry.succeeds,
        children: new Set<ProfileReplicaId>(),
      };
      byParent.set(mapKey, group);
    }
    group.children.add(entry.replicaId);
  }
  const conflicts: Array<DoubleSuccessionConflict> = [];
  for (const group of byParent.values()) {
    if (group.children.size >= 2) {
      conflicts.push({
        memberId: group.memberId,
        parentReplicaId: group.parent,
        successorReplicaIds: [...group.children].sort(compareLex),
      });
    }
  }
  return conflicts.sort(
    (left, right) =>
      compareLex(left.memberId, right.memberId) ||
      compareLex(left.parentReplicaId, right.parentReplicaId),
  );
}

function decisionMatchesRemoval(
  decision: LocalRosterDecision,
  removal: ResolvedRemovalRecord,
): boolean {
  if (decision.kind !== "mutual_removal" && decision.kind !== "disputed_removal") {
    return false;
  }
  return (
    decision.targetId === removal.entryId ||
    decision.targetId === `${removal.target}:${removal.by}` ||
    decision.targetId === removal.target
  );
}

export function resolveRoster(
  entries: ReadonlyArray<RosterMemberEntry>,
  founderMemberId: ProfileMemberId,
  localDecisions: ReadonlyArray<LocalRosterDecision> = [],
): ResolvedRoster {
  const sortedEntries = [...entries]
    .filter((entry) => entry.ns === MEMBER_NAMESPACE)
    .sort(compareMemberEntries);

  const canonicalAdmitByMember = new Map<ProfileMemberId, ProfileSyncMemberAdmit>();
  const admitEdgesByTarget = new Map<ProfileMemberId, Set<ProfileMemberId>>();
  const admitChildrenByAdmitter = new Map<ProfileMemberId, Set<ProfileMemberId>>();
  const conflictingAdmitEdges: Array<ConflictingAdmitEdge> = [];

  const selfEntries = new Map<
    ProfileMemberId,
    { entry: RosterMemberEntry; payload: ProfileSyncMemberSelf }
  >();
  const latestReplicaEntries = new Map<
    ProfileMemberId,
    { entry: RosterMemberEntry; payload: ProfileSyncMemberReplica }
  >();
  const observedReplicas: Array<{
    readonly memberId: ProfileMemberId;
    readonly replicaId: ProfileReplicaId;
    readonly succeeds: ProfileReplicaId | null;
  }> = [];
  const removalByPair = new Map<
    string,
    { entry: RosterMemberEntry; record: ResolvedRemovalRecord }
  >();

  // Pin founder's self-admit edge first if present so no non-founder edge can spoof founder keys.
  for (const entry of sortedEntries) {
    const parsed = parseMemberKey(entry.key);
    if (
      parsed !== null &&
      parsed.kind === "admit" &&
      parsed.memberId === founderMemberId &&
      parsed.admitter === founderMemberId
    ) {
      const check = validateMemberEntry(entry);
      if (check.ok) {
        const payload = decodeMemberAdmitValue(entry.value);
        if (payload !== null && !canonicalAdmitByMember.has(founderMemberId)) {
          canonicalAdmitByMember.set(founderMemberId, payload);
        }
      }
    }
  }

  for (const entry of sortedEntries) {
    const parsed = parseMemberKey(entry.key);
    if (parsed === null) continue;

    if (parsed.kind === "admit") {
      const baseCheck = validateMemberEntry(entry);
      if (!baseCheck.ok) continue;
      const payload = decodeMemberAdmitValue(entry.value);
      if (payload === null) continue;

      const canonical = canonicalAdmitByMember.get(parsed.memberId);
      if (canonical === undefined) {
        canonicalAdmitByMember.set(parsed.memberId, payload);
      } else if (!admitIdentityMatches(canonical, payload)) {
        conflictingAdmitEdges.push({
          memberId: parsed.memberId,
          admitter: parsed.admitter,
          entryId: entry.entryId,
        });
        continue;
      }

      let admitters = admitEdgesByTarget.get(parsed.memberId);
      if (admitters === undefined) {
        admitters = new Set<ProfileMemberId>();
        admitEdgesByTarget.set(parsed.memberId, admitters);
      }
      admitters.add(parsed.admitter);

      let children = admitChildrenByAdmitter.get(parsed.admitter);
      if (children === undefined) {
        children = new Set<ProfileMemberId>();
        admitChildrenByAdmitter.set(parsed.admitter, children);
      }
      children.add(parsed.memberId);
      continue;
    }

    if (parsed.kind === "self") {
      const check = validateMemberEntry(entry);
      if (!check.ok || entry.deleted !== 0) continue;
      const payload = decodeMemberSelfValue(entry.value);
      if (payload === null) continue;
      const existing = selfEntries.get(parsed.memberId);
      if (existing === undefined || compareMemberEntries(entry, existing.entry) > 0) {
        selfEntries.set(parsed.memberId, { entry, payload });
      }
      continue;
    }

    if (parsed.kind === "replica") {
      const check = validateMemberEntry(entry);
      if (!check.ok || entry.deleted !== 0) continue;
      const payload = decodeMemberReplicaValue(entry.value);
      if (payload === null) continue;
      observedReplicas.push({
        memberId: parsed.memberId,
        replicaId: payload.replicaId,
        succeeds: payload.succeeds,
      });
      const existing = latestReplicaEntries.get(parsed.memberId);
      if (existing === undefined || compareMemberEntries(entry, existing.entry) > 0) {
        latestReplicaEntries.set(parsed.memberId, { entry, payload });
      }
      continue;
    }

    if (parsed.kind === "removed") {
      const check = validateMemberEntry(entry);
      if (!check.ok) continue;
      const payload = decodeMemberRemovedValue(entry.value);
      if (payload === null) continue;
      const record: ResolvedRemovalRecord = {
        target: parsed.memberId,
        by: payload.removedBy,
        keepAdmitted: payload.keepAdmitted,
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
        removedAt: payload.removedAt,
        entryId: entry.entryId,
      };
      const pairKey = `${record.target}\0${record.by}`;
      const existing = removalByPair.get(pairKey);
      if (existing === undefined || compareMemberEntries(entry, existing.entry) > 0) {
        removalByPair.set(pairKey, { entry, record });
      }
    }
  }

  // BFS from founder along valid admit edges to compute everAdmitted.
  const everAdmitted = new Set<ProfileMemberId>([founderMemberId]);
  const bfsQueue: Array<ProfileMemberId> = [founderMemberId];
  while (bfsQueue.length > 0) {
    const current = bfsQueue.shift()!;
    const children = admitChildrenByAdmitter.get(current);
    if (children === undefined) continue;
    for (const child of children) {
      if (!everAdmitted.has(child)) {
        everAdmitted.add(child);
        bfsQueue.push(child);
      }
    }
  }

  const allRemovals = [...removalByPair.values()]
    .map((item) => item.record)
    .filter((removal) => everAdmitted.has(removal.by) && everAdmitted.has(removal.target))
    .sort(
      (left, right) =>
        compareLex(left.target, right.target) ||
        compareLex(left.by, right.by) ||
        compareLex(left.entryId, right.entryId),
    );

  const computeRoots = (
    accepted: ReadonlySet<ResolvedRemovalRecord>,
    removedSet: ReadonlySet<ProfileMemberId>,
  ): Set<ProfileMemberId> => {
    const roots = new Set<ProfileMemberId>();
    if (!removedSet.has(founderMemberId)) {
      roots.add(founderMemberId);
    }
    for (const removal of accepted) {
      if (!removedSet.has(removal.by)) {
        roots.add(removal.by);
        for (const kept of removal.keepAdmitted) {
          if (everAdmitted.has(kept) && !removedSet.has(kept)) {
            roots.add(kept);
          }
        }
      } else if (removal.by === removal.target) {
        // Voluntary self-leave (including founder retirement) preserves explicitly kept children.
        for (const kept of removal.keepAdmitted) {
          if (everAdmitted.has(kept) && !removedSet.has(kept)) {
            roots.add(kept);
          }
        }
      }
    }
    return roots;
  };

  const activeUnder = (
    accepted: ReadonlySet<ResolvedRemovalRecord>,
    blocked: ReadonlySet<ProfileMemberId> = new Set(),
  ): Set<ProfileMemberId> => {
    const removedSet = new Set<ProfileMemberId>();
    for (const removal of accepted) {
      removedSet.add(removal.target);
    }
    const roots = computeRoots(accepted, removedSet);
    const active = new Set<ProfileMemberId>();
    const queue: Array<ProfileMemberId> = [];
    for (const root of roots) {
      if (!removedSet.has(root) && !blocked.has(root) && !active.has(root)) {
        active.add(root);
        queue.push(root);
      }
    }
    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = admitChildrenByAdmitter.get(current);
      if (children === undefined) continue;
      for (const child of children) {
        if (!removedSet.has(child) && !blocked.has(child) && !active.has(child)) {
          active.add(child);
          queue.push(child);
        }
      }
    }
    return active;
  };

  const runGroundedFixpoint = (
    seedIn: ReadonlySet<ResolvedRemovalRecord>,
    seedOut: ReadonlySet<ResolvedRemovalRecord>,
  ) => {
    const accepted = new Set<ResolvedRemovalRecord>(seedIn);
    const defeated = new Set<ResolvedRemovalRecord>(seedOut);

    let changed = true;
    while (changed) {
      changed = false;
      const currentActive = activeUnder(accepted);
      for (const removal of allRemovals) {
        if (accepted.has(removal) || defeated.has(removal)) continue;
        if (!currentActive.has(removal.by)) {
          defeated.add(removal);
          changed = true;
        }
      }

      const remaining = allRemovals.filter(
        (removal) => !accepted.has(removal) && !defeated.has(removal),
      );
      const newlyAccepted: Array<ResolvedRemovalRecord> = [];
      for (const candidate of remaining) {
        let attacked = false;
        for (const attacker of remaining) {
          if (attacker === candidate) continue;
          const withAttacker = new Set<ResolvedRemovalRecord>(accepted);
          withAttacker.add(attacker);
          if (!activeUnder(withAttacker).has(candidate.by)) {
            attacked = true;
            break;
          }
        }
        if (!attacked) {
          newlyAccepted.push(candidate);
        }
      }
      if (newlyAccepted.length > 0) {
        for (const removal of newlyAccepted) {
          accepted.add(removal);
        }
        changed = true;
      }
    }

    const disputed = allRemovals.filter(
      (removal) => !accepted.has(removal) && !defeated.has(removal),
    );
    return { accepted, defeated, disputed };
  };

  const natural = runGroundedFixpoint(new Set(), new Set());
  let finalResult = natural;

  if (localDecisions.length > 0 && natural.disputed.length > 0) {
    const seedIn = new Set<ResolvedRemovalRecord>(natural.accepted);
    const seedOut = new Set<ResolvedRemovalRecord>(natural.defeated);
    let appliedAny = false;
    for (const removal of natural.disputed) {
      for (const decision of localDecisions) {
        if (!decisionMatchesRemoval(decision, removal)) continue;
        if (decision.decision === "accept") {
          seedIn.add(removal);
          appliedAny = true;
        } else if (decision.decision === "reject") {
          seedOut.add(removal);
          appliedAny = true;
        }
      }
    }
    if (appliedAny) {
      finalResult = runGroundedFixpoint(seedIn, seedOut);
    }
  }

  const removedMembers = new Set<ProfileMemberId>();
  for (const removal of finalResult.accepted) {
    removedMembers.add(removal.target);
  }

  const reachableActive = activeUnder(finalResult.accepted);
  const disputedDirectly = new Set<ProfileMemberId>();
  for (const removal of finalResult.disputed) {
    if (!removedMembers.has(removal.target)) disputedDirectly.add(removal.target);
    if (!removedMembers.has(removal.by)) disputedDirectly.add(removal.by);
  }

  const activeMembers =
    disputedDirectly.size === 0
      ? reachableActive
      : activeUnder(finalResult.accepted, disputedDirectly);

  const disputedMembers = new Set<ProfileMemberId>();
  for (const memberId of reachableActive) {
    if (!activeMembers.has(memberId)) {
      disputedMembers.add(memberId);
    }
  }

  const unkeptChildren = new Set<ProfileMemberId>();
  for (const memberId of everAdmitted) {
    if (!removedMembers.has(memberId) && !reachableActive.has(memberId)) {
      unkeptChildren.add(memberId);
    }
  }

  const identities = new Map<ProfileMemberId, MemberIdentityRecord>();
  for (const memberId of everAdmitted) {
    const admit = canonicalAdmitByMember.get(memberId);
    if (admit === undefined) continue;
    const admitters = [...(admitEdgesByTarget.get(memberId) ?? [])].sort(compareLex);
    identities.set(memberId, {
      memberId,
      environmentId: admit.environmentId,
      signPubKeyB64: admit.signPubKeyB64,
      encPubKeyB64: admit.encPubKeyB64,
      admittedBy: admitters,
    });
  }

  const selfRecords = new Map<ProfileMemberId, ProfileSyncMemberSelf>();
  for (const [memberId, item] of selfEntries) {
    selfRecords.set(memberId, item.payload);
  }

  const latestReplicas = new Map<ProfileMemberId, ProfileSyncMemberReplica>();
  for (const [memberId, item] of latestReplicaEntries) {
    latestReplicas.set(memberId, item.payload);
  }

  return {
    founderMemberId,
    everAdmitted,
    activeMembers,
    removedMembers,
    disputedMembers,
    unkeptChildren,
    acceptedRemovals: [...finalResult.accepted],
    defeatedRemovals: [...finalResult.defeated],
    disputedRemovals: finalResult.disputed,
    identities,
    selfRecords,
    latestReplicas,
    doubleSuccessions: detectDoubleSuccessions(observedReplicas),
    conflictingAdmitEdges,
  };
}

export function evaluateBootSuccession(input: BootSuccessionInput): BootSuccessionEvaluation {
  const doubleSuccessions = detectDoubleSuccessions(
    input.replicaEntries.filter((entry) => entry.memberId === input.memberId),
  );

  if (input.dbRebuilt) {
    return {
      needsSuccession: true,
      reason: "db_rebuilt",
      succeedsReplicaId: input.localReplicaId,
      shouldRotateRelayKey: true,
      doubleSuccessions,
    };
  }
  if (input.localReplicaId === null) {
    return {
      needsSuccession: true,
      reason: "missing_replica",
      succeedsReplicaId: null,
      shouldRotateRelayKey: true,
      doubleSuccessions,
    };
  }
  if (input.peerObservedMaxSeq >= input.localNextSeq) {
    return {
      needsSuccession: true,
      reason: "peer_ahead",
      succeedsReplicaId: input.localReplicaId,
      shouldRotateRelayKey: true,
      doubleSuccessions,
    };
  }
  return {
    needsSuccession: false,
    reason: "none",
    succeedsReplicaId: null,
    shouldRotateRelayKey: false,
    doubleSuccessions,
  };
}

export function buildReplicaSuccessionPayload(input: {
  readonly newReplicaId: ProfileReplicaId;
  readonly succeedsReplicaId: ProfileReplicaId | null;
  readonly createdAt: IsoDateTime;
}): ProfileSyncMemberReplica {
  return {
    replicaId: input.newReplicaId,
    succeeds: input.succeedsReplicaId,
    createdAt: input.createdAt,
  };
}
