import {
  type EnvironmentId,
  type IsoDateTime,
  type ProfileMemberId,
  type ProfileReplicaId,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { generateMemberKeys, type MemberKeyPair } from "./ProfileCrypto.ts";
import {
  MAX_ADMITS_PER_ADMITTER,
  MAX_PROFILE_MEMBERS,
  MEMBER_NAMESPACE,
  type RosterMemberEntry,
  admitCanonicalMatches,
  buildReplicaSuccessionPayload,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  encodeMemberReplicaValue,
  encodeMemberSelfValue,
  evaluateBootSuccession,
  memberAdmitKey,
  memberRemovedKey,
  memberReplicaKey,
  memberSelfKey,
  parseMemberKey,
  removedCanonicalMatches,
  resolveRoster,
  validateMemberEntry,
} from "./ProfileMembership.ts";

const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;
const T0 = 1_760_000_000_000;

const mid = (name: string) => name as ProfileMemberId;
const rid = (name: string) => name as ProfileReplicaId;
const eid = (name: string) => name as EnvironmentId;

function makeKeyDirectory(names: ReadonlyArray<string>): ReadonlyMap<string, MemberKeyPair> {
  const map = new Map<string, MemberKeyPair>();
  for (const name of names) {
    map.set(name, generateMemberKeys());
  }
  return map;
}

function makeAdmitEntry(
  target: string,
  admitter: string,
  keys: ReadonlyMap<string, MemberKeyPair>,
  seq: number,
  overrideIdentity?: { env?: string; signPubKeyB64?: string; encPubKeyB64?: string },
): RosterMemberEntry {
  const targetKeys = keys.get(target)!;
  const value = encodeMemberAdmitValue({
    memberId: mid(target),
    environmentId: eid(overrideIdentity?.env ?? `env-${target}`),
    signPubKeyB64: overrideIdentity?.signPubKeyB64 ?? targetKeys.signPubB64,
    encPubKeyB64: overrideIdentity?.encPubKeyB64 ?? targetKeys.encPubB64,
    admittedBy: mid(admitter),
    admittedAt: ISO_T0,
  });
  return {
    ns: MEMBER_NAMESPACE,
    key: memberAdmitKey(mid(target), mid(admitter)),
    purgeGen: 0,
    hlcWall: T0 + seq,
    hlcCnt: 0,
    originMemberId: mid(admitter),
    originReplicaId: rid(`rep-${admitter}`),
    entryId: `entry-admit-${target}-by-${admitter}-${seq}`,
    deleted: 0,
    value,
  };
}

function makeRemovalEntry(
  target: string,
  by: string,
  keepAdmitted: ReadonlyArray<string>,
  seq: number,
): RosterMemberEntry {
  const value = encodeMemberRemovedValue({
    removedBy: mid(by),
    keepAdmitted: keepAdmitted.map(mid),
    removedAt: ISO_T0,
  });
  return {
    ns: MEMBER_NAMESPACE,
    key: memberRemovedKey(mid(target), mid(by)),
    purgeGen: 0,
    hlcWall: T0 + 1000 + seq,
    hlcCnt: 0,
    originMemberId: mid(by),
    originReplicaId: rid(`rep-${by}`),
    entryId: `entry-rm-${target}-by-${by}-${seq}`,
    deleted: 0,
    value,
  };
}

function makeReplicaEntry(
  member: string,
  replicaId: string,
  succeeds: string | null,
  seq: number,
): RosterMemberEntry {
  return {
    ns: MEMBER_NAMESPACE,
    key: memberReplicaKey(mid(member)),
    purgeGen: 0,
    hlcWall: T0 + 500 + seq,
    hlcCnt: 0,
    originMemberId: mid(member),
    originReplicaId: rid(replicaId),
    entryId: `entry-replica-${member}-${replicaId}-${seq}`,
    deleted: 0,
    value: encodeMemberReplicaValue(
      buildReplicaSuccessionPayload({
        newReplicaId: rid(replicaId),
        succeedsReplicaId: succeeds !== null ? rid(succeeds) : null,
        createdAt: ISO_T0,
      }),
    ),
  };
}

const toSorted = (set: ReadonlySet<string>): ReadonlyArray<string> => [...set].sort();

describe("ProfileMembership", () => {
  it("parses and validates all 4 member key shapes and rejects grow-only admit identity mismatches", () => {
    const keys = makeKeyDirectory(["F", "A", "B"]);

    expect(parseMemberKey(memberAdmitKey(mid("A"), mid("F")))).toEqual({
      kind: "admit",
      memberId: "A",
      admitter: "F",
    });
    expect(parseMemberKey(memberSelfKey(mid("A")))).toEqual({ kind: "self", memberId: "A" });
    expect(parseMemberKey(memberReplicaKey(mid("A")))).toEqual({ kind: "replica", memberId: "A" });
    expect(parseMemberKey(memberRemovedKey(mid("A"), mid("F")))).toEqual({
      kind: "removed",
      memberId: "A",
      remover: "F",
    });
    // Legacy 2-segment member/<id>/removed keys are rejected in favor of 3-segment member/<target>/removed/<remover>.
    expect(parseMemberKey("A/removed")).toBeNull();
    expect(parseMemberKey("invalid/shape/extra/seg")).toBeNull();
    expect(parseMemberKey("A/unknown")).toBeNull();

    const validAdmit = makeAdmitEntry("A", "F", keys, 1);
    expect(validateMemberEntry(validAdmit).ok).toBe(true);

    // Wrong origin on admit edge must fail.
    expect(validateMemberEntry({ ...validAdmit, originMemberId: mid("B") }).ok).toBe(false);
    // Deleted admit edge must fail (grow-only).
    expect(validateMemberEntry({ ...validAdmit, deleted: 1, value: null }).ok).toBe(false);

    // Second admit edge for A with mismatched keys must fail byte-for-byte identity check.
    const existingPayload = {
      environmentId: eid("env-A"),
      signPubKeyB64: keys.get("A")!.signPubB64,
      encPubKeyB64: keys.get("A")!.encPubB64,
    };
    const conflictingAdmit = makeAdmitEntry("A", "B", keys, 2, {
      signPubKeyB64: keys.get("B")!.signPubB64,
    });
    expect(validateMemberEntry(conflictingAdmit, existingPayload).ok).toBe(false);

    // Member self record must be authored by self.
    const validSelf: RosterMemberEntry = {
      ns: MEMBER_NAMESPACE,
      key: memberSelfKey(mid("A")),
      purgeGen: 0,
      hlcWall: T0,
      hlcCnt: 0,
      originMemberId: mid("A"),
      originReplicaId: rid("rep-A"),
      entryId: "self-A",
      deleted: 0,
      value: encodeMemberSelfValue({
        label: "mac-mini",
        platform: { os: "darwin", arch: "arm64" },
        alwaysOn: true,
        origins: ["https://mac-mini.tail.ts.net:3773"],
      }),
    };
    expect(validateMemberEntry(validSelf).ok).toBe(true);
    expect(validateMemberEntry({ ...validSelf, originMemberId: mid("F") }).ok).toBe(false);

    // Removed record must match originMemberId === remover === removedBy.
    const validRemoval = makeRemovalEntry("A", "F", [], 1);
    expect(validateMemberEntry(validRemoval).ok).toBe(true);
    const badRemovalOrigin = {
      ...validRemoval,
      originMemberId: mid("B"),
    };
    expect(validateMemberEntry(badRemovalOrigin).ok).toBe(false);
    const badRemovalPayload = {
      ...validRemoval,
      value: encodeMemberRemovedValue({
        removedBy: mid("B"),
        keepAdmitted: [],
        removedAt: ISO_T0,
      }),
    };
    expect(validateMemberEntry(badRemovalPayload).ok).toBe(false);
    // Identity-only admit/removed canonical equality ignores timestamps (admittedAt/removedAt).
    expect(
      admitCanonicalMatches(
        {
          memberId: mid("A"),
          environmentId: eid("env-A"),
          signPubKeyB64: keys.get("A")!.signPubB64,
          encPubKeyB64: keys.get("A")!.encPubB64,
          admittedBy: mid("F"),
          admittedAt: ISO_T0,
        },
        {
          memberId: mid("A"),
          environmentId: eid("env-A"),
          signPubKeyB64: keys.get("A")!.signPubB64,
          encPubKeyB64: keys.get("A")!.encPubB64,
          admittedBy: mid("F"),
          admittedAt: "2026-10-16T00:00:00.000Z" as IsoDateTime,
        },
      ),
    ).toBe(true);
    expect(
      removedCanonicalMatches(
        {
          removedBy: mid("F"),
          keepAdmitted: [mid("B"), mid("A")],
          removedAt: ISO_T0,
        },
        {
          removedBy: mid("F"),
          keepAdmitted: [mid("A"), mid("B")],
          removedAt: "2026-10-16T00:00:00.000Z" as IsoDateTime,
        },
      ),
    ).toBe(true);
    expect(
      removedCanonicalMatches(
        {
          removedBy: mid("F"),
          keepAdmitted: [mid("A")],
          removedAt: ISO_T0,
        },
        {
          removedBy: mid("F"),
          keepAdmitted: [mid("B")],
          removedAt: ISO_T0,
        },
      ),
    ).toBe(false);
  });

  it("Case 1: handles 2-node founder retirement (both peer removal and voluntary self-leave)", () => {
    const keys = makeKeyDirectory(["F", "A"]);
    const baseAdmits = [makeAdmitEntry("F", "F", keys, 1), makeAdmitEntry("A", "F", keys, 2)];

    const peerRemoved = resolveRoster([...baseAdmits, makeRemovalEntry("F", "A", [], 3)], mid("F"));
    expect(toSorted(peerRemoved.activeMembers)).toEqual(["A"]);
    expect(toSorted(peerRemoved.removedMembers)).toEqual(["F"]);
    expect(peerRemoved.disputedRemovals).toHaveLength(0);

    const selfLeave = resolveRoster(
      [...baseAdmits, makeRemovalEntry("F", "F", ["A"], 3)],
      mid("F"),
    );
    expect(toSorted(selfLeave.activeMembers)).toEqual(["A"]);
    expect(toSorted(selfLeave.removedMembers)).toEqual(["F"]);
    expect(selfLeave.disputedRemovals).toHaveLength(0);
  });

  it("Case 2: defeats Sybil removal and silently excludes unkept child", () => {
    const keys = makeKeyDirectory(["F", "A", "X", "S"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("X", "F", keys, 3),
      makeAdmitEntry("S", "X", keys, 4),
      makeRemovalEntry("X", "F", [], 5),
      makeRemovalEntry("A", "S", [], 6),
    ];

    const forward = resolveRoster(entries, mid("F"));
    const reversed = resolveRoster([...entries].reverse(), mid("F"));

    for (const roster of [forward, reversed]) {
      expect(toSorted(roster.activeMembers)).toEqual(["A", "F"]);
      expect(toSorted(roster.removedMembers)).toEqual(["X"]);
      expect(toSorted(roster.unkeptChildren)).toEqual(["S"]);
      expect(roster.disputedRemovals).toHaveLength(0);
      expect(roster.defeatedRemovals.map((r) => `${r.by}->${r.target}`)).toEqual(["S->A"]);
    }
  });

  it("Case 3: suspends collateral X->B during 2-cycle A<->X and resolves via local_decisions", () => {
    const keys = makeKeyDirectory(["F", "A", "X", "B"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("X", "F", keys, 3),
      makeAdmitEntry("B", "F", keys, 4),
      makeRemovalEntry("X", "A", [], 5),
      makeRemovalEntry("A", "X", [], 6),
      makeRemovalEntry("B", "X", [], 7),
    ];

    const disputed = resolveRoster(entries, mid("F"));
    expect(toSorted(disputed.activeMembers)).toEqual(["F"]);
    expect(toSorted(disputed.removedMembers)).toEqual([]);
    expect(toSorted(disputed.disputedMembers)).toEqual(["A", "B", "X"]);
    expect(disputed.disputedRemovals.map((r) => `${r.by}->${r.target}`).sort()).toEqual([
      "A->X",
      "X->A",
      "X->B",
    ]);

    // Local decision accepting A->X automatically defeats X->A AND collateral X->B.
    const resolvedForA = resolveRoster(entries, mid("F"), [
      { kind: "mutual_removal", targetId: "X:A", decision: "accept" },
    ]);
    expect(toSorted(resolvedForA.activeMembers)).toEqual(["A", "B", "F"]);
    expect(toSorted(resolvedForA.removedMembers)).toEqual(["X"]);
    expect(resolvedForA.disputedRemovals).toHaveLength(0);

    // Local decision accepting X->A defeats A->X and lets X->B proceed.
    const resolvedForX = resolveRoster(entries, mid("F"), [
      { kind: "mutual_removal", targetId: "A:X", decision: "accept" },
    ]);
    expect(toSorted(resolvedForX.activeMembers)).toEqual(["F", "X"]);
    expect(toSorted(resolvedForX.removedMembers)).toEqual(["A", "B"]);
    expect(resolvedForX.disputedRemovals).toHaveLength(0);
  });

  it("Case 4: neutralizes both top-level Sybil cycle and subordinate Sybil cycle", () => {
    const keys = makeKeyDirectory(["F", "A", "X", "S1", "S2"]);
    const baseAdmits = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("X", "F", keys, 3),
      makeAdmitEntry("S1", "X", keys, 4),
      makeAdmitEntry("S2", "X", keys, 5),
    ];

    // Top-level Sybil cycle (A->X, S1->A, S2->F): all disputed, none succeed silently.
    const topCycle = resolveRoster(
      [
        ...baseAdmits,
        makeRemovalEntry("X", "A", [], 6),
        makeRemovalEntry("A", "S1", [], 7),
        makeRemovalEntry("F", "S2", [], 8),
      ],
      mid("F"),
    );
    expect(toSorted(topCycle.removedMembers)).toEqual([]);
    expect(topCycle.disputedRemovals).toHaveLength(3);

    // Subordinate Sybil cycle (S1<->S2) under F->X is cleanly defeated once X is removed.
    const subCycle = resolveRoster(
      [
        ...baseAdmits,
        makeRemovalEntry("X", "F", [], 6),
        makeRemovalEntry("S2", "S1", [], 7),
        makeRemovalEntry("S1", "S2", [], 8),
      ],
      mid("F"),
    );
    expect(toSorted(subCycle.activeMembers)).toEqual(["A", "F"]);
    expect(toSorted(subCycle.removedMembers)).toEqual(["X"]);
    expect(toSorted(subCycle.unkeptChildren)).toEqual(["S1", "S2"]);
    expect(subCycle.disputedRemovals).toHaveLength(0);
  });

  it("Case 5: holds 3-cycle A->B->C->A in dispute independent of arrival order", () => {
    const keys = makeKeyDirectory(["F", "A", "B", "C"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("B", "F", keys, 3),
      makeAdmitEntry("C", "F", keys, 4),
      makeRemovalEntry("B", "A", [], 5),
      makeRemovalEntry("C", "B", [], 6),
      makeRemovalEntry("A", "C", [], 7),
    ];

    const order1 = resolveRoster(entries, mid("F"));
    const order2 = resolveRoster([...entries].reverse(), mid("F"));
    for (const roster of [order1, order2]) {
      expect(toSorted(roster.activeMembers)).toEqual(["F"]);
      expect(toSorted(roster.removedMembers)).toEqual([]);
      expect(toSorted(roster.disputedMembers)).toEqual(["A", "B", "C"]);
      expect(roster.disputedRemovals).toHaveLength(3);
    }
  });

  it("Case 6: handles retired founder + mutual removal between surviving members", () => {
    const keys = makeKeyDirectory(["F", "A", "B", "C"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("B", "F", keys, 3),
      makeAdmitEntry("C", "F", keys, 4),
      makeRemovalEntry("F", "F", ["A", "B", "C"], 5),
      makeRemovalEntry("B", "A", [], 6),
      makeRemovalEntry("A", "B", [], 7),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(toSorted(roster.removedMembers)).toEqual(["F"]);
    expect(toSorted(roster.activeMembers)).toEqual(["C"]);
    expect(toSorted(roster.disputedMembers)).toEqual(["A", "B"]);
    expect(roster.disputedRemovals.map((r) => `${r.by}->${r.target}`).sort()).toEqual([
      "A->B",
      "B->A",
    ]);
  });

  it("Case 7: handles retired founder + Sybil attack cleanly", () => {
    const keys = makeKeyDirectory(["F", "A", "B", "X", "S"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("B", "A", keys, 3),
      makeAdmitEntry("X", "F", keys, 4),
      makeAdmitEntry("S", "X", keys, 5),
      makeRemovalEntry("F", "F", ["A", "X"], 6),
      makeRemovalEntry("X", "A", [], 7),
      makeRemovalEntry("B", "S", [], 8),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(toSorted(roster.removedMembers)).toEqual(["F", "X"]);
    expect(toSorted(roster.activeMembers)).toEqual(["A", "B"]);
    expect(toSorted(roster.unkeptChildren)).toEqual(["S"]);
    expect(roster.disputedRemovals).toHaveLength(0);
  });

  it("preserves child endorsed by a second active admitter via grow-only admit edges", () => {
    const keys = makeKeyDirectory(["F", "A", "X", "Y", "Z"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("X", "F", keys, 3),
      makeAdmitEntry("Y", "X", keys, 4),
      makeAdmitEntry("Y", "A", keys, 5),
      makeAdmitEntry("Z", "X", keys, 6),
      makeRemovalEntry("X", "F", [], 7),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(toSorted(roster.activeMembers)).toEqual(["A", "F", "Y"]);
    expect(toSorted(roster.unkeptChildren)).toEqual(["Z"]);
    expect(roster.identities.get(mid("Y"))?.admittedBy).toEqual(["A", "X"]);
  });

  it("flags conflicting admit edges and double replica successions, and evaluates boot succession", () => {
    const keys = makeKeyDirectory(["F", "A", "B"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("A", "F", keys, 2),
      makeAdmitEntry("B", "F", keys, 3),
      makeAdmitEntry("A", "B", keys, 4, { signPubKeyB64: keys.get("B")!.signPubB64 }),
      makeReplicaEntry("A", "R2", "R1", 5),
      makeReplicaEntry("A", "R3", "R1", 6),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(roster.conflictingAdmitEdges).toHaveLength(1);
    expect(roster.doubleSuccessions).toEqual([
      {
        memberId: "A",
        parentReplicaId: "R1",
        successorReplicaIds: ["R2", "R3"],
      },
    ]);

    const peerAhead = evaluateBootSuccession({
      memberId: mid("A"),
      localReplicaId: rid("R1"),
      localNextSeq: 10,
      peerObservedMaxSeq: 12,
      dbRebuilt: false,
      replicaEntries: [
        { memberId: mid("A"), replicaId: rid("R2"), succeeds: rid("R1") },
        { memberId: mid("A"), replicaId: rid("R3"), succeeds: rid("R1") },
      ],
    });
    expect(peerAhead.needsSuccession).toBe(true);
    expect(peerAhead.reason).toBe("peer_ahead");
    expect(peerAhead.succeedsReplicaId).toBe("R1");
    expect(peerAhead.shouldRotateRelayKey).toBe(true);
    expect(peerAhead.doubleSuccessions).toHaveLength(1);

    const healthy = evaluateBootSuccession({
      memberId: mid("A"),
      localReplicaId: rid("R2"),
      localNextSeq: 10,
      peerObservedMaxSeq: 9,
      dbRebuilt: false,
      replicaEntries: [{ memberId: mid("A"), replicaId: rid("R2"), succeeds: rid("R1") }],
    });
    expect(healthy.needsSuccession).toBe(false);
    expect(healthy.doubleSuccessions).toHaveLength(0);
  });

  it("Blocker #4: keeps grow-only per-remover removal edges so removed X cannot undo F's removal of Y", () => {
    const keys = makeKeyDirectory(["F", "X", "Y"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("X", "F", keys, 2),
      makeAdmitEntry("Y", "F", keys, 3),
      makeRemovalEntry("X", "F", [], 4),
      makeRemovalEntry("Y", "F", [], 5),
      // X writes a higher-HLC removal of Y under its own key slot; F's removal of Y remains intact.
      makeRemovalEntry("Y", "X", [], 99),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(toSorted(roster.activeMembers)).toEqual(["F"]);
    expect(toSorted(roster.removedMembers)).toEqual(["X", "Y"]);
    expect(roster.acceptedRemovals.map((r) => `${r.by}->${r.target}`).sort()).toEqual([
      "F->X",
      "F->Y",
    ]);
    expect(roster.defeatedRemovals.map((r) => `${r.by}->${r.target}`)).toEqual(["X->Y"]);
  });

  it("Blocker #6: prevents Sybil S endorsed by R1 and R2 from surviving or removing T when F removes R1 and R2", () => {
    const keys = makeKeyDirectory(["F", "R1", "R2", "S", "T", "U"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("R1", "F", keys, 2),
      makeAdmitEntry("R2", "F", keys, 3),
      makeAdmitEntry("S", "R1", keys, 4),
      makeAdmitEntry("S", "R2", keys, 5),
      makeAdmitEntry("T", "S", keys, 6),
      makeAdmitEntry("U", "F", keys, 7),
      // S tries to stay alive by removing T (and targeting active U) while F removes both R1 and R2.
      makeRemovalEntry("T", "S", [], 8),
      makeRemovalEntry("U", "S", [], 9),
      makeRemovalEntry("R1", "F", [], 10),
      makeRemovalEntry("R2", "F", [], 11),
    ];

    for (const ordered of [entries, [...entries].reverse()]) {
      const roster = resolveRoster(ordered, mid("F"));
      expect(toSorted(roster.activeMembers)).toEqual(["F", "U"]);
      expect(toSorted(roster.removedMembers)).toEqual(["R1", "R2"]);
      expect(toSorted(roster.unkeptChildren)).toEqual(["S", "T"]);
      expect(roster.disputedRemovals).toHaveLength(0);
      expect(roster.defeatedRemovals.map((r) => `${r.by}->${r.target}`).sort()).toEqual([
        "S->T",
        "S->U",
      ]);
    }
  });

  it("Blocker #7: ignores removed admitter's conflicting keys once an active admitter endorses M", () => {
    const keys = makeKeyDirectory(["F", "X", "M", "FAKE"]);
    const entries = [
      makeAdmitEntry("F", "F", keys, 1),
      makeAdmitEntry("X", "F", keys, 2),
      // Removed X published an earlier fake admit for M before F admitted M with real keys.
      makeAdmitEntry("M", "X", keys, 3, {
        signPubKeyB64: keys.get("FAKE")!.signPubB64,
        encPubKeyB64: keys.get("FAKE")!.encPubB64,
      }),
      makeRemovalEntry("X", "F", [], 4),
      makeAdmitEntry("M", "F", keys, 5),
    ];

    const roster = resolveRoster(entries, mid("F"));
    expect(toSorted(roster.activeMembers)).toEqual(["F", "M"]);
    expect(roster.identities.get(mid("M"))?.signPubKeyB64).toBe(keys.get("M")!.signPubB64);
    expect(roster.identities.get(mid("M"))?.admittedBy).toEqual(["F"]);
    expect(roster.conflictingAdmitEdges).toHaveLength(1);
    expect(roster.conflictingAdmitEdges[0]?.admitter).toBe("X");
  });

  it("Blocker #20 / R2 Blocker #5: caps per-admitter edges deterministically and resolves 64+ node graphs across orderings", () => {
    const names = [
      "F",
      ...Array.from(
        { length: MAX_ADMITS_PER_ADMITTER + 12 },
        (_, i) => `M${String(i).padStart(3, "0")}`,
      ),
    ];
    const keys = makeKeyDirectory(names);
    const entries: Array<RosterMemberEntry> = [makeAdmitEntry("F", "F", keys, 1)];
    for (let i = 1; i < names.length; i += 1) {
      entries.push(makeAdmitEntry(names[i]!, "F", keys, i + 1));
    }
    // Add adversarial mutual removals across admitted members.
    for (let i = 1; i <= 30; i += 2) {
      entries.push(makeRemovalEntry(names[i + 1]!, names[i]!, [], 500 + i));
      entries.push(makeRemovalEntry(names[i]!, names[i + 1]!, [], 500 + i + 1));
    }

    const roster = resolveRoster(entries, mid("F"));

    // Founder self-admit + remaining capped admits stay bounded at MAX_ADMITS_PER_ADMITTER.
    expect(roster.everAdmitted.size).toBe(MAX_ADMITS_PER_ADMITTER);
    expect(roster.activeMembers.has(mid("F"))).toBe(true);
    expect(roster.activeMembers.size).toBeGreaterThan(MAX_PROFILE_MEMBERS);
    expect(roster.disputedRemovals.length).toBeGreaterThan(0);
    // Repeated evaluation on reversed entry order produces the identical roster.
    const reversedRoster = resolveRoster([...entries].reverse(), mid("F"));
    expect([...reversedRoster.activeMembers].sort()).toEqual([...roster.activeMembers].sort());
    expect([...reversedRoster.everAdmitted].sort()).toEqual([...roster.everAdmitted].sort());
  });

  it("R2 Blocker #8: pins member identity by founder BFS path depth, defeating HLC=0 Mallory spoof", () => {
    const keys = makeKeyDirectory(["F", "Mallory", "Bob", "Spoof"]);
    const founderAdmitF = makeAdmitEntry("F", "F", keys, 1);
    const founderAdmitMallory = makeAdmitEntry("Mallory", "F", keys, 2);
    // Mallory (depth 1) forges a spoofed admit for Bob at HLC=0 with lowest entryId.
    const mallorySpoofBob: RosterMemberEntry = {
      ...makeAdmitEntry("Bob", "Mallory", keys, 3, {
        env: "env-spoof",
        signPubKeyB64: keys.get("Spoof")!.signPubB64,
        encPubKeyB64: keys.get("Spoof")!.encPubB64,
      }),
      hlcWall: 0,
      hlcCnt: 0,
      entryId: "0000-mallory-spoof",
    };
    // Founder (depth 0) legitimately admits Bob at a much higher HLC and entryId.
    const founderAdmitBob: RosterMemberEntry = {
      ...makeAdmitEntry("Bob", "F", keys, 9999),
      entryId: "zzzz-founder-real",
    };

    const forward = resolveRoster(
      [founderAdmitF, founderAdmitMallory, mallorySpoofBob, founderAdmitBob],
      mid("F"),
    );
    const reversed = resolveRoster(
      [founderAdmitBob, mallorySpoofBob, founderAdmitMallory, founderAdmitF],
      mid("F"),
    );

    for (const roster of [forward, reversed]) {
      expect(roster.memberDepth.get(mid("F"))).toBe(0);
      expect(roster.memberDepth.get(mid("Mallory"))).toBe(1);
      expect(roster.memberDepth.get(mid("Bob"))).toBe(1);
      expect(roster.identities.get(mid("Bob"))?.signPubKeyB64).toBe(keys.get("Bob")!.signPubB64);
      expect(roster.identities.get(mid("Bob"))?.admittedBy).toEqual(["F"]);
      expect(roster.conflictingAdmitEdges).toHaveLength(1);
      expect(roster.conflictingAdmitEdges[0]?.admitter).toBe("Mallory");
    }
  });
});
