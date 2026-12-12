import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type EnvironmentId,
  type IsoDateTime,
  PROFILE_SYNC_ENVELOPE_VERSION,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
} from "@onicode/contracts";
import { type FuzzRng, readFuzzConfig, runFuzzSync } from "@onicode/shared/testing/fuzz";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as MemoryStore from "../memory/MemoryStore.ts";
import { backfillMemoryScope } from "./ProfileBackfill.ts";
import { createClockStateTracker, evaluateClockState } from "./ProfileClock.ts";
import { projectEntriesToLocalStores } from "./ProfileProjector.ts";
import {
  computeContentHash,
  generateMemberKeys,
  type MemberKeyPair,
  signEntry,
} from "./ProfileCrypto.ts";
import {
  KNOWN_MAX_SCHEMA_VER,
  type ProfileLedger,
  type SignedLedgerEntry,
  type SignedWithdrawal,
  openProfileLedger,
} from "./ProfileLedger.ts";
import {
  MAX_PROFILE_MEMBERS,
  MEMBER_NAMESPACE,
  PROFILE_MIN_PROTOCOL_KEY,
  PROFILE_NAMESPACE,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  memberAdmitKey,
  memberRemovedKey,
  resolveRoster,
} from "./ProfileMembership.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const T0 = 1_760_000_000_000;
const MIN = 60 * 1000;
const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;

const pid = (value: string) => value as ProfileId;
const mid = (value: string) => value as ProfileMemberId;
const rid = (value: string) => value as ProfileReplicaId;
const eid = (value: string) => value as EnvironmentId;

interface SimNode {
  readonly id: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly keys: MemberKeyPair;
  readonly ledger: ProfileLedger["Service"];
  readonly clockOffsetMs: number;
}

type SimPacket =
  | {
      readonly kind: "entry";
      readonly from: ProfileMemberId;
      readonly to: ProfileMemberId;
      readonly entry: SignedLedgerEntry;
    }
  | {
      readonly kind: "withdrawal";
      readonly from: ProfileMemberId;
      readonly to: ProfileMemberId;
      readonly withdrawal: SignedWithdrawal;
    };

const makeSimNode = (input: {
  readonly profileId: ProfileId;
  readonly founderMemberId: ProfileMemberId;
  readonly memberId: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly wallNowMs: number;
  readonly clockOffsetMs?: number;
  readonly protocol?: number;
}) =>
  Effect.gen(function* () {
    const ledger = yield* openProfileLedger(":memory:");
    const keys = generateMemberKeys();
    yield* ledger.initializeProfile({
      profileId: input.profileId,
      founderMemberId: input.founderMemberId,
      memberId: input.memberId,
      replicaId: input.replicaId,
      wallNowMs: input.wallNowMs + (input.clockOffsetMs ?? 0),
      ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
    });
    return {
      id: input.memberId,
      replicaId: input.replicaId,
      keys,
      ledger,
      clockOffsetMs: input.clockOffsetMs ?? 0,
    } satisfies SimNode;
  });

const currentRemovedSet = (node: SimNode, founderMemberId: ProfileMemberId) =>
  Effect.gen(function* () {
    const memberEntries = yield* node.ledger.listEntries(MEMBER_NAMESPACE);
    const decisions = yield* node.ledger.listLocalDecisions();
    const roster = resolveRoster(memberEntries, founderMemberId, decisions);
    // Treat both explicitly removed members and unkept children as excluded origins for non-member entries.
    const excluded = new Set<ProfileMemberId>(roster.removedMembers);
    for (const unkept of roster.unkeptChildren) {
      excluded.add(unkept);
    }
    return { roster, excluded };
  });

const applyPacket = (
  target: SimNode,
  packet: SimPacket,
  founderMemberId: ProfileMemberId,
  wallNowMs: number,
  keyMap: ReadonlyMap<ProfileMemberId, MemberKeyPair>,
) =>
  Effect.gen(function* () {
    const resolveSignPubKey = (memberId: ProfileMemberId) =>
      keyMap.get(memberId)?.signPubB64 ?? null;
    const { excluded } = yield* currentRemovedSet(target, founderMemberId);
    const localWall = wallNowMs + target.clockOffsetMs;

    if (packet.kind === "entry") {
      yield* target.ledger.mergeEntry(packet.entry, {
        wallNowMs: localWall,
        resolveSignPubKey,
        removedMembers: excluded,
      });
    } else {
      yield* target.ledger.applyWithdrawWithReplacements(packet.withdrawal, {
        wallNowMs: localWall,
        resolveSignPubKey,
        removedMembers: excluded,
      });
    }

    // Re-evaluate roster after member changes and purge non-member entries of newly excluded origins.
    const { excluded: afterExcluded } = yield* currentRemovedSet(target, founderMemberId);
    for (const removedId of afterExcluded) {
      yield* target.ledger.purgeRemovedOriginEntries(removedId);
    }
  });

const reconcilePair = (
  left: SimNode,
  right: SimNode,
  founderMemberId: ProfileMemberId,
  wallNowMs: number,
  keyMap: ReadonlyMap<ProfileMemberId, MemberKeyPair>,
) =>
  Effect.gen(function* () {
    const syncOneWay = (src: SimNode, dst: SimNode) =>
      Effect.gen(function* () {
        // First sync any withdrawals from src's feed.
        const feed = yield* src.ledger.pullFeed(0, 10_000);
        for (const item of feed.items) {
          if (item.kind === "withdrawal") {
            yield* applyPacket(
              dst,
              { kind: "withdrawal", from: src.id, to: dst.id, withdrawal: item.withdrawal },
              founderMemberId,
              wallNowMs,
              keyMap,
            );
          }
        }
      });

    const collectDiffPackets = (src: SimNode, dst: SimNode) =>
      Effect.gen(function* () {
        const packets: Array<{
          readonly entry: SignedLedgerEntry;
          readonly blobs: ReadonlyArray<Uint8Array>;
        }> = [];
        const srcDigests = yield* src.ledger.computeNamespaceDigests();
        const dstDigests = yield* dst.ledger.computeNamespaceDigests();
        const diffNamespaces = Object.keys(srcDigests)
          .filter((ns) => srcDigests[ns] !== dstDigests[ns])
          .sort((a, b) =>
            a === MEMBER_NAMESPACE ? -1 : b === MEMBER_NAMESPACE ? 1 : a < b ? -1 : 1,
          );

        for (const ns of diffNamespaces) {
          const srcManifest = yield* src.ledger.listManifest(ns);
          const dstManifest = yield* dst.ledger.listManifest(ns);
          const dstByKey = new Map(dstManifest.map((item) => [item.key, item.entryId]));
          for (const item of srcManifest) {
            if (dstByKey.get(item.key) === item.entryId) continue;
            const entry = yield* src.ledger.getEntry(ns, item.key);
            if (entry === null) continue;
            const blobs: Array<Uint8Array> = [];
            for (const blobHash of entry.blobHashes) {
              if (!(yield* dst.ledger.hasBlob(blobHash))) {
                const bytes = yield* src.ledger.getBlob(blobHash);
                if (bytes !== null) blobs.push(bytes);
              }
            }
            packets.push({ entry, blobs });
          }
        }
        return packets;
      });

    const applyCollected = (
      src: SimNode,
      dst: SimNode,
      packets: ReadonlyArray<{
        readonly entry: SignedLedgerEntry;
        readonly blobs: ReadonlyArray<Uint8Array>;
      }>,
    ) =>
      Effect.gen(function* () {
        const memberPackets = packets.filter((p) => p.entry.ns === MEMBER_NAMESPACE);
        const otherPackets = packets.filter((p) => p.entry.ns !== MEMBER_NAMESPACE);
        if (memberPackets.length > 0) {
          const resolveSignPubKey = (memberId: ProfileMemberId) =>
            keyMap.get(memberId)?.signPubB64 ?? null;
          const { excluded } = yield* currentRemovedSet(dst, founderMemberId);
          yield* dst.ledger.mergeBatch(
            memberPackets.map((p) => p.entry),
            {
              wallNowMs: wallNowMs + dst.clockOffsetMs,
              resolveSignPubKey,
              removedMembers: excluded,
            },
          );
          const { excluded: afterExcluded } = yield* currentRemovedSet(dst, founderMemberId);
          for (const removedId of afterExcluded) {
            yield* dst.ledger.purgeRemovedOriginEntries(removedId);
          }
        }
        for (const { entry, blobs } of otherPackets) {
          yield* applyPacket(
            dst,
            { kind: "entry", from: src.id, to: dst.id, entry },
            founderMemberId,
            wallNowMs,
            keyMap,
          );
          for (const bytes of blobs) {
            yield* dst.ledger.putBlob(bytes, wallNowMs + dst.clockOffsetMs);
          }
        }
      });

    // Exchange both feeds + manifests symmetrically before applying, matching real bidirectional sync.
    const leftToRight = yield* collectDiffPackets(left, right);
    const rightToLeft = yield* collectDiffPackets(right, left);
    yield* syncOneWay(left, right);
    yield* syncOneWay(right, left);
    yield* applyCollected(left, right, leftToRight);
    yield* applyCollected(right, left, rightToLeft);
  });

const reconcileEdges = (
  edges: ReadonlyArray<readonly [SimNode, SimNode]>,
  founderMemberId: ProfileMemberId,
  wallNowMs: number,
  keyMap: ReadonlyMap<ProfileMemberId, MemberKeyPair>,
  rounds = 3,
) =>
  Effect.gen(function* () {
    for (let round = 0; round < rounds; round += 1) {
      for (const [left, right] of edges) {
        yield* reconcilePair(left, right, founderMemberId, wallNowMs, keyMap);
      }
    }
  });

function bootstrapAdmits(founder: SimNode, members: ReadonlyArray<SimNode>, wallNowMs: number) {
  return founder.ledger.authorBatch({
    items: members.map((member) => ({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(member.id, founder.id),
      value: encodeMemberAdmitValue({
        memberId: member.id,
        environmentId: eid(`env-${member.id}`),
        signPubKeyB64: member.keys.signPubB64,
        encPubKeyB64: member.keys.encPubB64,
        admittedBy: founder.id,
        admittedAt: ISO_T0,
      }),
    })),
    wallNowMs,
    signPrivDer: founder.keys.signPrivDer,
  });
}

function makeSeededRng(seedOffset: number): FuzzRng {
  const base = readFuzzConfig(1);
  let captured!: FuzzRng;
  runFuzzSync(
    "ProfileSim.rngSeed",
    { seed: (base.seed + seedOffset) >>> 0, iterations: 1 },
    (rng) => {
      captured = rng;
    },
  );
  return captured;
}

describe("ProfileSim DST & Property Oracles", () => {
  it.effect(
    "converges a 4-node diamond topology under packet drops, reordering, duplicates, and partitions",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-diamond");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });
        const nodeC = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("C"),
          replicaId: rid("rep-C"),
          wallNowMs: T0,
        });
        const nodeD = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("D"),
          replicaId: rid("rep-D"),
          wallNowMs: T0,
        });
        const allNodes = [nodeA, nodeB, nodeC, nodeD];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));
        const diamondEdges: ReadonlyArray<readonly [SimNode, SimNode]> = [
          [nodeA, nodeB],
          [nodeA, nodeC],
          [nodeB, nodeD],
          [nodeC, nodeD],
        ];

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(diamondEdges, founderId, T0 + 100, keyMap);

        // Partition into {A, B} and {C, D}; queue noisy writes with drops, duplicates, and reordering.
        const rng = makeSeededRng(1);
        const inFlight: Array<SimPacket> = [];
        let clockMs = T0 + 1000;

        for (let step = 0; step < 30; step += 1) {
          clockMs += rng.range(10, 500);
          const author = rng.pick(allNodes);
          const ns = rng.pick(["settings", "memory", "instructions", "client"]);
          const key = `${ns}-k${rng.int(5)}`;
          const isDelete = rng.bool(0.2);
          const isMemoryPurge = ns === "memory" && isDelete && rng.bool(0.5);
          const entry = yield* author.ledger.authorEntry({
            ns,
            key,
            value: isDelete ? null : ENCODER.encode(JSON.stringify({ step, by: author.id })),
            deleted: isMemoryPurge ? 2 : isDelete ? 1 : 0,
            wallNowMs: clockMs,
            signPrivDer: author.keys.signPrivDer,
          });

          // Gossip only within the active partition half during partition window.
          const peer =
            author === nodeA ? nodeB : author === nodeB ? nodeA : author === nodeC ? nodeD : nodeC;
          if (!rng.bool(0.35)) {
            inFlight.push({ kind: "entry", from: author.id, to: peer.id, entry });
            if (rng.bool(0.25)) {
              inFlight.push({ kind: "entry", from: author.id, to: peer.id, entry });
            }
          }
        }

        // Deliver surviving in-flight packets in scrambled order.
        while (inFlight.length > 0) {
          const idx = rng.int(inFlight.length);
          const packet = inFlight.splice(idx, 1)[0]!;
          const dst = allNodes.find((n) => n.id === packet.to)!;
          yield* applyPacket(dst, packet, founderId, clockMs + 100, keyMap);
        }

        // Heal the diamond partition and run anti-entropy across the 4-node diamond.
        yield* reconcileEdges(diamondEdges, founderId, clockMs + 500, keyMap, 4);

        const expectedDigests = yield* nodeA.ledger.computeNamespaceDigests();
        for (const peer of [nodeB, nodeC, nodeD]) {
          assert.deepEqual(yield* peer.ledger.computeNamespaceDigests(), expectedDigests);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "B1: prevents a behind-clock peer from freezing healthy origins and flags behind_suspected on >=2 origins",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b1");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
          clockOffsetMs: -20 * MIN,
        });
        const nodeC = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("C"),
          replicaId: rid("rep-C"),
          wallNowMs: T0,
        });
        const allNodes = [nodeA, nodeB, nodeC];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeA, nodeC],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // Healthy A and C write normal entries; B's clock is 20 minutes behind.
        yield* nodeA.ledger.authorEntry({
          ns: "settings",
          key: "fromA",
          value: ENCODER.encode('"ok"'),
          wallNowMs: T0 + 1000,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* nodeC.ledger.authorEntry({
          ns: "settings",
          key: "fromC",
          value: ENCODER.encode('"ok"'),
          wallNowMs: T0 + 1100,
          signPrivDer: nodeC.keys.signPrivDer,
        });

        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeB, nodeC],
          ],
          founderId,
          T0 + 2000,
          keyMap,
        );

        // B reports A as ahead, but A only hears from 1 peer -> stays "ok" with clocks_disagree warning.
        const trackerA = createClockStateTracker();
        trackerA.recordReport({
          sourceId: "B",
          sourceKind: "sigma_peer",
          reportedRemoteWallMs: T0 + 2000 + nodeB.clockOffsetMs,
          observedLocalWallMs: T0 + 2000,
          observedAtMs: T0 + 2000,
        });
        const evalA = trackerA.evaluate({
          localWallNowMs: T0 + 2000,
          localHlcWallMs: (yield* nodeA.ledger.getProfile())!.hlcWall,
          futureClockOriginMemberIds: [],
        });
        assert.equal(evalA.clockState, "ok");
        assert.equal(evalA.warning, "clocks_disagree");

        // B holds future_clock entries from 2 distinct active origins (A and C) -> behind_suspected!
        const futureOnB = yield* nodeB.ledger.listFutureClockEntries(
          T0 + 2000 + nodeB.clockOffsetMs,
        );
        const distinctOrigins = [...new Set(futureOnB.map((e) => e.originMemberId))];
        const evalB = evaluateClockState({
          localWallNowMs: T0 + 2000 + nodeB.clockOffsetMs,
          localHlcWallMs: (yield* nodeB.ledger.getProfile())!.hlcWall,
          authenticatedReports: [],
          futureClockOriginMemberIds: distinctOrigins,
        });
        assert.equal(evalB.clockState, "behind_suspected");
        assert.equal(evalB.warning, "clock_behind");
        // Despite future_clock view-filtering on B, ledger digests stay 100% identical across A, B, C.
        assert.deepEqual(
          yield* nodeB.ledger.computeNamespaceDigests(),
          yield* nodeA.ledger.computeNamespaceDigests(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "B2: converges cleanly after clock-ahead origin emits atomic withdraw(replacements[]) without clobbering peer edits",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b2");
        const founderId = mid("A");
        const SKEW = 60 * MIN;
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });
        const nodeC = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("C"),
          replicaId: rid("rep-C"),
          wallNowMs: T0,
          clockOffsetMs: SKEW,
        });
        const allNodes = [nodeA, nodeB, nodeC];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));
        const edges: ReadonlyArray<readonly [SimNode, SimNode]> = [
          [nodeA, nodeB],
          [nodeB, nodeC],
          [nodeA, nodeC],
        ];

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(edges, founderId, T0 + 100, keyMap);

        // Clock-ahead C writes k1, k2, k3 at T0 + 1h.
        const c1 = yield* nodeC.ledger.authorEntry({
          ns: "settings",
          key: "k1",
          value: ENCODER.encode('"c-k1"'),
          wallNowMs: T0 + 1000 + SKEW,
          signPrivDer: nodeC.keys.signPrivDer,
        });
        yield* nodeC.ledger.authorEntry({
          ns: "settings",
          key: "k2",
          value: ENCODER.encode('"c-k2-stale"'),
          wallNowMs: T0 + 2000 + SKEW,
          signPrivDer: nodeC.keys.signPrivDer,
        });
        const c3 = yield* nodeC.ledger.authorEntry({
          ns: "settings",
          key: "k3",
          value: ENCODER.encode('"c-k3"'),
          wallNowMs: T0 + 3000 + SKEW,
          signPrivDer: nodeC.keys.signPrivDer,
        });

        yield* reconcileEdges(edges, founderId, T0 + 5000, keyMap);
        // Digests match even while A and B view-filter C's 3 entries as future_clock.
        assert.equal((yield* nodeA.ledger.listFutureClockEntries(T0 + 5000)).length, 3);
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeC.ledger.computeNamespaceDigests(),
        );

        // Healthy A edits k2 at real time T0 + 10_000 (after C's true write time T0 + 2000).
        yield* nodeA.ledger.authorEntry({
          ns: "settings",
          key: "k2",
          value: ENCODER.encode('"a-k2-newer"'),
          wallNowMs: T0 + 10_000,
          signPrivDer: nodeA.keys.signPrivDer,
        });

        // C receives 2 independent authenticated clock reports (A and B) -> enters ahead and withdraws atomically.
        const evalC = evaluateClockState({
          localWallNowMs: T0 + 15_000 + SKEW,
          localHlcWallMs: (yield* nodeC.ledger.getProfile())!.hlcWall,
          authenticatedReports: [
            {
              sourceId: "A",
              sourceKind: "sigma_peer",
              reportedRemoteWallMs: T0 + 15_000,
              observedLocalWallMs: T0 + 15_000 + SKEW,
              observedAtMs: T0 + 15_000 + SKEW,
            },
            {
              sourceId: "B",
              sourceKind: "sigma_peer",
              reportedRemoteWallMs: T0 + 15_000,
              observedLocalWallMs: T0 + 15_000 + SKEW,
              observedAtMs: T0 + 15_000 + SKEW,
            },
          ],
          futureClockOriginMemberIds: [],
        });
        assert.equal(evalC.clockState, "ahead");
        assert.equal(evalC.measuredSkewMs, SKEW);

        yield* nodeC.ledger.authorWithdrawWithReplacements({
          seqFrom: c1.originSeq,
          seqTo: c3.originSeq,
          wallNowMs: T0 + 15_000,
          measuredSkewMs: evalC.measuredSkewMs!,
          signPrivDer: nodeC.keys.signPrivDer,
        });

        // Reconcile fleet after C's clock is repaired (real wall time T0 + 16_000).
        const repairedC: SimNode = { ...nodeC, clockOffsetMs: 0 };
        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeB, repairedC],
            [nodeA, repairedC],
          ],
          founderId,
          T0 + 16_000,
          keyMap,
          3,
        );

        // k1 and k3 have C's repaired values; k2 preserves A's newer edit; all digests identical!
        for (const node of [nodeA, nodeB, repairedC]) {
          assert.equal(
            DECODER.decode((yield* node.ledger.getEntry("settings", "k1"))!.value!),
            '"c-k1"',
          );
          assert.equal(
            DECODER.decode((yield* node.ledger.getEntry("settings", "k2"))!.value!),
            '"a-k2-newer"',
          );
          assert.equal(
            DECODER.decode((yield* node.ledger.getEntry("settings", "k3"))!.value!),
            '"c-k3"',
          );
          assert.equal((yield* node.ledger.listFutureClockEntries(T0 + 16_000)).length, 0);
        }
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeB.ledger.computeNamespaceDigests(),
        );
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* repairedC.ledger.computeNamespaceDigests(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "B3: guarantees withdraw-vs-remove order independence and preserves re-authored HLC + tombstones",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b3");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });
        const nodeX = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("X"),
          replicaId: rid("rep-X"),
          wallNowMs: T0,
        });
        const peerP1 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("P1"),
          replicaId: rid("rep-P1"),
          wallNowMs: T0,
        });
        const peerP2 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("P2"),
          replicaId: rid("rep-P2"),
          wallNowMs: T0,
        });
        const allNodes = [nodeA, nodeB, nodeX, peerP1, peerP2];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeA, nodeX],
            [nodeA, peerP1],
            [nodeA, peerP2],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // X writes live key, normal tombstone, and memory hard-purge, then also creates a withdrawal on an extra skewed key.
        const xLive = yield* nodeX.ledger.authorEntry({
          ns: "settings",
          key: "kLive",
          value: ENCODER.encode('"from-X"'),
          wallNowMs: T0 + 1000,
          signPrivDer: nodeX.keys.signPrivDer,
        });
        const xDel = yield* nodeX.ledger.authorEntry({
          ns: "settings",
          key: "kDel",
          value: null,
          deleted: 1,
          wallNowMs: T0 + 1100,
          signPrivDer: nodeX.keys.signPrivDer,
        });
        const xPurge = yield* nodeX.ledger.authorEntry({
          ns: "memory",
          key: "global/secret",
          value: null,
          deleted: 2,
          wallNowMs: T0 + 1200,
          signPrivDer: nodeX.keys.signPrivDer,
        });
        const xSkewed = yield* nodeX.ledger.authorEntry({
          ns: "settings",
          key: "kSkew",
          value: ENCODER.encode('"skew-X"'),
          wallNowMs: T0 + 60 * MIN,
          signPrivDer: nodeX.keys.signPrivDer,
        });

        // Deliver X's entries to A, P1, P2 before X is removed.
        for (const dst of [nodeA, peerP1, peerP2]) {
          for (const entry of [xLive, xDel, xPurge, xSkewed]) {
            yield* applyPacket(
              dst,
              { kind: "entry", from: nodeX.id, to: dst.id, entry },
              founderId,
              T0 + 1300,
              keyMap,
            );
          }
        }

        // Meanwhile partitioned B writes a newer edit on kLive (T0 + 2000 > X's T0 + 1000).
        const bNewerLive = yield* nodeB.ledger.authorEntry({
          ns: "settings",
          key: "kLive",
          value: ENCODER.encode('"newer-from-B"'),
          wallNowMs: T0 + 2000,
          signPrivDer: nodeB.keys.signPrivDer,
        });

        // X emits a withdrawal W_X.
        const wX = yield* nodeX.ledger.authorWithdrawWithReplacements({
          seqFrom: xSkewed.originSeq,
          seqTo: xSkewed.originSeq,
          wallNowMs: T0 + 2100,
          measuredSkewMs: 60 * MIN,
          signPrivDer: nodeX.keys.signPrivDer,
        });

        // A re-authors X's entries (preserving original HLC + tombstones) and removes X at T0 + 5000.
        yield* nodeA.ledger.reauthorEntriesOf({
          targetMemberId: nodeX.id,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        const removalEntry = yield* nodeA.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(nodeX.id, nodeA.id),
          value: encodeMemberRemovedValue({
            removedBy: nodeA.id,
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 5000,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* nodeA.ledger.purgeRemovedOriginEntries(nodeX.id);

        // Order 1 on P1: receives W_X BEFORE removal(X).
        yield* applyPacket(
          peerP1,
          { kind: "withdrawal", from: nodeX.id, to: peerP1.id, withdrawal: wX },
          founderId,
          T0 + 5100,
          keyMap,
        );
        yield* applyPacket(
          peerP1,
          { kind: "entry", from: nodeA.id, to: peerP1.id, entry: removalEntry },
          founderId,
          T0 + 5200,
          keyMap,
        );

        // Order 2 on P2: receives removal(X) BEFORE W_X.
        yield* applyPacket(
          peerP2,
          { kind: "entry", from: nodeA.id, to: peerP2.id, entry: removalEntry },
          founderId,
          T0 + 5100,
          keyMap,
        );
        yield* applyPacket(
          peerP2,
          { kind: "withdrawal", from: nodeX.id, to: peerP2.id, withdrawal: wX },
          founderId,
          T0 + 5200,
          keyMap,
        );

        // Reconcile all remaining active nodes {A, B, P1, P2}.
        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeA, peerP1],
            [nodeA, peerP2],
            [nodeB, peerP1],
            [peerP1, peerP2],
          ],
          founderId,
          T0 + 6000,
          keyMap,
          4,
        );

        const digestA = yield* nodeA.ledger.computeNamespaceDigests();
        for (const peer of [nodeB, peerP1, peerP2]) {
          assert.deepEqual(yield* peer.ledger.computeNamespaceDigests(), digestA);
          // B's newer kLive (T0+2000) beats A's re-authored kLive (preserved T0+1000).
          const live = yield* peer.ledger.getEntry("settings", "kLive");
          assert.equal(live?.entryId, bNewerLive.entryId);
          // Both normal tombstone and memory purge tombstone survive under A.
          const del = yield* peer.ledger.getEntry("settings", "kDel");
          assert.equal(del?.deleted, 1);
          assert.equal(del?.originMemberId, nodeA.id);
          const purge = yield* peer.ledger.getEntry("memory", "global/secret");
          assert.equal(purge?.deleted, 2);
          assert.equal(purge?.purgeGen, 1);
          assert.equal(purge?.originMemberId, nodeA.id);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("B4: silently excludes unkept Sybil child of removed member across the fleet", () =>
    Effect.gen(function* () {
      const profileId = pid("prof-b4");
      const founderId = mid("F");
      const nodeF = yield* makeSimNode({
        profileId,
        founderMemberId: founderId,
        memberId: mid("F"),
        replicaId: rid("rep-F"),
        wallNowMs: T0,
      });
      const nodeX = yield* makeSimNode({
        profileId,
        founderMemberId: founderId,
        memberId: mid("X"),
        replicaId: rid("rep-X"),
        wallNowMs: T0,
      });
      const nodeS = yield* makeSimNode({
        profileId,
        founderMemberId: founderId,
        memberId: mid("S"),
        replicaId: rid("rep-S"),
        wallNowMs: T0,
      });
      const keyMap = new Map([nodeF, nodeX, nodeS].map((n) => [n.id, n.keys]));

      yield* bootstrapAdmits(nodeF, [nodeF, nodeX], T0);
      yield* reconcileEdges([[nodeF, nodeX]], founderId, T0 + 100, keyMap);

      // X admits Sybil S.
      yield* nodeX.ledger.authorEntry({
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(nodeS.id, nodeX.id),
        value: encodeMemberAdmitValue({
          memberId: nodeS.id,
          environmentId: eid("env-S"),
          signPubKeyB64: nodeS.keys.signPubB64,
          encPubKeyB64: nodeS.keys.encPubB64,
          admittedBy: nodeX.id,
          admittedAt: ISO_T0,
        }),
        wallNowMs: T0 + 200,
        signPrivDer: nodeX.keys.signPrivDer,
      });
      yield* reconcileEdges(
        [
          [nodeF, nodeX],
          [nodeX, nodeS],
        ],
        founderId,
        T0 + 300,
        keyMap,
      );

      // S writes a malicious entry while F removes X without S in keepAdmitted.
      const sybilEntry = yield* nodeS.ledger.authorEntry({
        ns: "settings",
        key: "defaultTheme",
        value: ENCODER.encode('"pwned"'),
        wallNowMs: T0 + 400,
        signPrivDer: nodeS.keys.signPrivDer,
      });
      yield* nodeF.ledger.authorEntry({
        ns: MEMBER_NAMESPACE,
        key: memberRemovedKey(nodeX.id, nodeF.id),
        value: encodeMemberRemovedValue({
          removedBy: nodeF.id,
          keepAdmitted: [],
          removedAt: ISO_T0,
        }),
        wallNowMs: T0 + 500,
        signPrivDer: nodeF.keys.signPrivDer,
      });

      yield* applyPacket(
        nodeF,
        { kind: "entry", from: nodeS.id, to: nodeF.id, entry: sybilEntry },
        founderId,
        T0 + 600,
        keyMap,
      );
      const { roster } = yield* currentRemovedSet(nodeF, founderId);
      assert.isTrue(roster.unkeptChildren.has(nodeS.id));
      assert.isFalse(roster.activeMembers.has(nodeS.id));
      assert.isFalse(roster.disputedMembers.has(nodeS.id));
      assert.isNull(yield* nodeF.ledger.getEntry("settings", "defaultTheme"));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "B5: relays unknown namespace + blob opaquely through older servers, holds higher schema_ver, and enforces min_protocol",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b5");
        const founderId = mid("N");
        const newer = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("N"),
          replicaId: rid("rep-N"),
          wallNowMs: T0,
          protocol: 2,
        });
        const older1 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("O1"),
          replicaId: rid("rep-O1"),
          wallNowMs: T0,
          protocol: 1,
        });
        const older2 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("O2"),
          replicaId: rid("rep-O2"),
          wallNowMs: T0,
          protocol: 1,
        });
        const allNodes = [newer, older1, older2];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(newer, allNodes, T0);
        yield* reconcileEdges(
          [
            [newer, older1],
            [older1, older2],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // Newer writes an unknown namespace + blob and a schemaVer=2 entry on settings.
        const futureBlob = yield* newer.ledger.putBlob(ENCODER.encode("opaque-v2-blob"), T0 + 200);
        yield* newer.ledger.authorEntry({
          ns: "future-v2-widgets",
          key: "layout",
          value: ENCODER.encode('{"grid":4}'),
          blobHashes: [futureBlob.hash],
          wallNowMs: T0 + 200,
          signPrivDer: newer.keys.signPrivDer,
        });
        yield* newer.ledger.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('{"v2":true}'),
          schemaVer: KNOWN_MAX_SCHEMA_VER.settings + 1,
          wallNowMs: T0 + 250,
          signPrivDer: newer.keys.signPrivDer,
        });

        // Chain relay N -> O1 -> O2 (N never connects directly to O2!).
        yield* reconcilePair(newer, older1, founderId, T0 + 300, keyMap);
        yield* reconcilePair(older1, older2, founderId, T0 + 400, keyMap);

        assert.deepEqual(
          yield* older2.ledger.computeNamespaceDigests(),
          yield* newer.ledger.computeNamespaceDigests(),
        );
        assert.isTrue(yield* older2.ledger.hasBlob(futureBlob.hash));

        const editSchema2 = yield* Effect.result(
          older2.ledger.authorEntry({
            ns: "settings",
            key: "defaultTheme",
            value: ENCODER.encode('"nord"'),
            wallNowMs: T0 + 500,
            signPrivDer: older2.keys.signPrivDer,
          }),
        );
        assert.equal(editSchema2._tag, "Failure");
        if (editSchema2._tag === "Failure") {
          assert.equal(editSchema2.failure._tag, "SchemaVersionReadOnlyError");
        }

        // Newer raises signed profile/min_protocol to 2; older servers stop authoring.
        yield* newer.ledger.authorEntry({
          ns: PROFILE_NAMESPACE,
          key: PROFILE_MIN_PROTOCOL_KEY,
          value: ENCODER.encode('{"minProtocol":2}'),
          wallNowMs: T0 + 600,
          signPrivDer: newer.keys.signPrivDer,
        });
        yield* reconcilePair(newer, older1, founderId, T0 + 700, keyMap);
        yield* reconcilePair(older1, older2, founderId, T0 + 800, keyMap);

        assert.isTrue(yield* older2.ledger.isBelowMinProtocol());
        const writeAfterMin = yield* Effect.result(
          older2.ledger.authorEntry({
            ns: "settings",
            key: "freshKey",
            value: ENCODER.encode("true"),
            wallNowMs: T0 + 900,
            signPrivDer: older2.keys.signPrivDer,
          }),
        );
        assert.equal(writeAfterMin._tag, "Failure");
        if (writeAfterMin._tag === "Failure") {
          assert.equal(writeAfterMin.failure._tag, "ProfileProtocolTooOldError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "converges cleanly under replica clone equivocation while raising duplicate_replica attention",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-clone");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });
        const nodeC = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("C"),
          replicaId: rid("rep-C"),
          wallNowMs: T0,
        });
        const allNodes = [nodeA, nodeB, nodeC];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(
          [
            [nodeA, nodeB],
            [nodeA, nodeC],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // Two clones of B both mint originSeq=1 with identical HLC but different values/entryIds.
        const makeCloneEntry = (val: string): SignedLedgerEntry => {
          const value = ENCODER.encode(val);
          const signInput = {
            envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
            profileId,
            ns: "settings",
            key: "sharedKey",
            purgeGen: 0,
            hlcWall: T0 + 500,
            hlcCnt: 0,
            originMemberId: nodeB.id,
            originReplicaId: nodeB.replicaId,
            originSeq: 1,
            schemaVer: 1,
            deleted: 0,
            contentHash: computeContentHash(value, 0),
            blobHashes: [],
          };
          const { entryId, sig } = signEntry(signInput, nodeB.keys.signPrivDer);
          return { ...signInput, value, entryId, sig };
        };
        const clone1 = makeCloneEntry('"clone-one"');
        const clone2 = makeCloneEntry('"clone-two"');

        yield* applyPacket(
          nodeA,
          { kind: "entry", from: nodeB.id, to: nodeA.id, entry: clone1 },
          founderId,
          T0 + 600,
          keyMap,
        );
        yield* applyPacket(
          nodeC,
          { kind: "entry", from: nodeB.id, to: nodeC.id, entry: clone2 },
          founderId,
          T0 + 600,
          keyMap,
        );

        yield* reconcilePair(nodeA, nodeC, founderId, T0 + 700, keyMap);

        // Both A and C must detect the clone AND still converge on identical digests!
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeC.ledger.computeNamespaceDigests(),
        );
        assert.isTrue((yield* nodeA.ledger.listAttention("duplicate_replica")).length >= 1);
        assert.isTrue((yield* nodeC.ledger.listAttention("duplicate_replica")).length >= 1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "satisfies join-semilattice commutativity, associativity, and idempotence oracles",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-oracle");
        const founderId = mid("M0");
        const rng = makeSeededRng(77);

        const origins = [
          { id: mid("M0"), rep: rid("R0"), keys: generateMemberKeys() },
          { id: mid("M1"), rep: rid("R1"), keys: generateMemberKeys() },
          { id: mid("M2"), rep: rid("R2"), keys: generateMemberKeys() },
        ];
        const keyMap = new Map(origins.map((o) => [o.id, o.keys]));
        const resolveSignPubKey = (id: ProfileMemberId) => keyMap.get(id)?.signPubB64 ?? null;

        // Generate 3 disjoint batches A, B, C of valid signed entries across shared keys & namespaces.
        const seqByReplica = new Map<string, number>();
        const makeBatch = (count: number): ReadonlyArray<SignedLedgerEntry> => {
          const out: Array<SignedLedgerEntry> = [];
          for (let i = 0; i < count; i += 1) {
            const origin = rng.pick(origins);
            const seq = (seqByReplica.get(origin.rep) ?? 0) + 1;
            seqByReplica.set(origin.rep, seq);
            const ns = rng.pick(["settings", "memory", "client"]);
            const key = `k-${rng.int(4)}`;
            const isDel = rng.bool(0.25);
            const purgeGen = ns === "memory" && isDel && rng.bool(0.5) ? rng.range(1, 2) : 0;
            const deleted = purgeGen > 0 ? 2 : isDel ? 1 : 0;
            const value = deleted > 0 ? null : ENCODER.encode(JSON.stringify({ v: rng.nextU32() }));
            const signInput = {
              envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
              profileId,
              ns,
              key,
              purgeGen,
              hlcWall: T0 + rng.int(10_000),
              hlcCnt: rng.int(5),
              originMemberId: origin.id,
              originReplicaId: origin.rep,
              originSeq: seq,
              schemaVer: 1,
              deleted,
              contentHash: computeContentHash(value, deleted),
              blobHashes: [],
            };
            const { entryId, sig } = signEntry(signInput, origin.keys.signPrivDer);
            out.push({ ...signInput, value, entryId, sig });
          }
          return out;
        };

        const batchA = makeBatch(15);
        const batchB = makeBatch(15);
        const batchC = makeBatch(15);

        const applyBatches = (batches: ReadonlyArray<ReadonlyArray<SignedLedgerEntry>>) =>
          Effect.gen(function* () {
            const ledger = yield* openProfileLedger(":memory:");
            yield* ledger.initializeProfile({
              profileId,
              founderMemberId: founderId,
              memberId: founderId,
              replicaId: rid("oracle-observer"),
              wallNowMs: T0,
            });
            for (const batch of batches) {
              yield* ledger.mergeBatch(batch, { wallNowMs: T0 + 20_000, resolveSignPubKey });
            }
            return {
              digests: yield* ledger.computeNamespaceDigests(),
              feedSeq: (yield* ledger.getProfile())!.nextFeedSeq,
              ledger,
            };
          });

        // Commutativity: A + B === B + A
        const ab = yield* applyBatches([batchA, batchB]);
        const ba = yield* applyBatches([batchB, batchA]);
        assert.deepEqual(ab.digests, ba.digests);

        // Associativity: (A + B) + C === A + (B + C) === C + B + A
        const abc = yield* applyBatches([[...batchA, ...batchB], batchC]);
        const bca = yield* applyBatches([batchA, [...batchB, ...batchC]]);
        const cba = yield* applyBatches([batchC, batchB, batchA]);
        assert.deepEqual(abc.digests, bca.digests);
        assert.deepEqual(abc.digests, cba.digests);

        // Idempotence: re-delivering every entry again leaves digests and feed_seq unchanged.
        const beforeFeedSeq = abc.feedSeq;
        yield* abc.ledger.mergeBatch([...batchC, ...batchA, ...batchB], {
          wallNowMs: T0 + 25_000,
          resolveSignPubKey,
        });
        assert.deepEqual(yield* abc.ledger.computeNamespaceDigests(), abc.digests);
        assert.equal((yield* abc.ledger.getProfile())!.nextFeedSeq, beforeFeedSeq);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Blocker #4 DST: grow-only removal edges prevent removed X from overwriting F's removal of Y",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b4-grow-only");
        const founderId = mid("F");
        const nodeF = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("F"),
          replicaId: rid("rep-F"),
          wallNowMs: T0,
        });
        const nodeX = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("X"),
          replicaId: rid("rep-X"),
          wallNowMs: T0,
        });
        const nodeY = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("Y"),
          replicaId: rid("rep-Y"),
          wallNowMs: T0,
        });
        const nodeP = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("P"),
          replicaId: rid("rep-P"),
          wallNowMs: T0,
        });
        const allNodes = [nodeF, nodeX, nodeY, nodeP];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeF, allNodes, T0);
        yield* reconcileEdges(
          [
            [nodeF, nodeX],
            [nodeF, nodeY],
            [nodeF, nodeP],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // F removes both X and Y at T0 + 500.
        yield* nodeF.ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberRemovedKey(nodeX.id, nodeF.id),
              value: encodeMemberRemovedValue({
                removedBy: nodeF.id,
                keepAdmitted: [],
                removedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberRemovedKey(nodeY.id, nodeF.id),
              value: encodeMemberRemovedValue({
                removedBy: nodeF.id,
                keepAdmitted: [],
                removedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0 + 500,
          signPrivDer: nodeF.keys.signPrivDer,
        });

        // X tries to publish its own higher-HLC removal of Y to shadow F's removal edge.
        const xRemY = yield* nodeX.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(nodeY.id, nodeX.id),
          value: encodeMemberRemovedValue({
            removedBy: nodeX.id,
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 5_000,
          signPrivDer: nodeX.keys.signPrivDer,
        });

        // Deliver X's removal to P BEFORE reconciling with F; P must still see F's removal of Y!
        yield* applyPacket(
          nodeP,
          { kind: "entry", from: nodeX.id, to: nodeP.id, entry: xRemY },
          founderId,
          T0 + 5_100,
          keyMap,
        );
        yield* reconcileEdges([[nodeF, nodeP]], founderId, T0 + 5_200, keyMap, 3);

        for (const active of [nodeF, nodeP]) {
          const { roster } = yield* currentRemovedSet(active, founderId);
          assert.isTrue(roster.removedMembers.has(nodeX.id));
          assert.isTrue(roster.removedMembers.has(nodeY.id));
          assert.isFalse(roster.activeMembers.has(nodeX.id));
          assert.isFalse(roster.activeMembers.has(nodeY.id));
          assert.isTrue(roster.activeMembers.has(nodeF.id));
          assert.isTrue(roster.activeMembers.has(nodeP.id));
        }
        assert.deepEqual(
          yield* nodeF.ledger.computeNamespaceDigests(),
          yield* nodeP.ledger.computeNamespaceDigests(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Blocker #6 DST: removing both R1 and R2 eliminates doubly-admitted Sybil S even after S admits and removes T",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b6-sybil");
        const founderId = mid("F");
        const nodeF = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("F"),
          replicaId: rid("rep-F"),
          wallNowMs: T0,
        });
        const nodeR1 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("R1"),
          replicaId: rid("rep-R1"),
          wallNowMs: T0,
        });
        const nodeR2 = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("R2"),
          replicaId: rid("rep-R2"),
          wallNowMs: T0,
        });
        const nodeS = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("S"),
          replicaId: rid("rep-S"),
          wallNowMs: T0,
        });
        const nodeT = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("T"),
          replicaId: rid("rep-T"),
          wallNowMs: T0,
        });
        const nodeP = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("P"),
          replicaId: rid("rep-P"),
          wallNowMs: T0,
        });
        const keyMap = new Map(
          [nodeF, nodeR1, nodeR2, nodeS, nodeT, nodeP].map((n) => [n.id, n.keys]),
        );

        yield* bootstrapAdmits(nodeF, [nodeF, nodeR1, nodeR2, nodeP], T0);
        yield* reconcileEdges(
          [
            [nodeF, nodeR1],
            [nodeF, nodeR2],
            [nodeF, nodeP],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        // Both R1 and R2 admit S.
        for (const admitter of [nodeR1, nodeR2]) {
          yield* admitter.ledger.authorEntry({
            ns: MEMBER_NAMESPACE,
            key: memberAdmitKey(nodeS.id, admitter.id),
            value: encodeMemberAdmitValue({
              memberId: nodeS.id,
              environmentId: eid("env-S"),
              signPubKeyB64: nodeS.keys.signPubB64,
              encPubKeyB64: nodeS.keys.encPubB64,
              admittedBy: admitter.id,
              admittedAt: ISO_T0,
            }),
            wallNowMs: T0 + 200,
            signPrivDer: admitter.keys.signPrivDer,
          });
        }
        yield* reconcileEdges(
          [
            [nodeF, nodeR1],
            [nodeF, nodeR2],
            [nodeR1, nodeS],
            [nodeF, nodeP],
          ],
          founderId,
          T0 + 300,
          keyMap,
        );

        // S admits T and removes T, trying to bootstrap itself via an accepted removal edge.
        yield* nodeS.ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(nodeT.id, nodeS.id),
              value: encodeMemberAdmitValue({
                memberId: nodeT.id,
                environmentId: eid("env-T"),
                signPubKeyB64: nodeT.keys.signPubB64,
                encPubKeyB64: nodeT.keys.encPubB64,
                admittedBy: nodeS.id,
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberRemovedKey(nodeT.id, nodeS.id),
              value: encodeMemberRemovedValue({
                removedBy: nodeS.id,
                keepAdmitted: [],
                removedAt: ISO_T0,
              }),
            },
            {
              ns: "settings",
              key: "sybilKey",
              value: ENCODER.encode('"pwned"'),
            },
          ],
          wallNowMs: T0 + 400,
          signPrivDer: nodeS.keys.signPrivDer,
        });
        yield* reconcileEdges(
          [
            [nodeS, nodeF],
            [nodeF, nodeP],
          ],
          founderId,
          T0 + 500,
          keyMap,
        );

        // F removes BOTH R1 and R2 without keeping S.
        yield* nodeF.ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberRemovedKey(nodeR1.id, nodeF.id),
              value: encodeMemberRemovedValue({
                removedBy: nodeF.id,
                keepAdmitted: [],
                removedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberRemovedKey(nodeR2.id, nodeF.id),
              value: encodeMemberRemovedValue({
                removedBy: nodeF.id,
                keepAdmitted: [],
                removedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0 + 600,
          signPrivDer: nodeF.keys.signPrivDer,
        });
        // Mirror ProfileSyncService.removeMember: purge newly excluded origins (removed + unkept children) on remover F.
        const { excluded: fExcluded } = yield* currentRemovedSet(nodeF, founderId);
        for (const excludedId of fExcluded) {
          yield* nodeF.ledger.purgeRemovedOriginEntries(excludedId);
        }
        yield* reconcileEdges([[nodeF, nodeP]], founderId, T0 + 700, keyMap, 3);

        for (const active of [nodeF, nodeP]) {
          const { roster } = yield* currentRemovedSet(active, founderId);
          assert.isFalse(roster.activeMembers.has(nodeS.id));
          assert.isTrue(roster.unkeptChildren.has(nodeS.id));
          assert.isTrue(roster.removedMembers.has(nodeR1.id));
          assert.isTrue(roster.removedMembers.has(nodeR2.id));
          assert.isNull(yield* active.ledger.getEntry("settings", "sybilKey"));
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Blocker #14 DST: re-authored entry from remover 'A' beats removed 'Z' despite A < Z lexical order",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-b14-reauthor");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeZ = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("Z"),
          replicaId: rid("rep-Z"),
          wallNowMs: T0,
        });
        const nodeP = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("P"),
          replicaId: rid("rep-P"),
          wallNowMs: T0,
        });
        const allNodes = [nodeA, nodeZ, nodeP];
        const keyMap = new Map(allNodes.map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeA, allNodes, T0);
        yield* reconcileEdges(
          [
            [nodeA, nodeZ],
            [nodeA, nodeP],
          ],
          founderId,
          T0 + 100,
          keyMap,
        );

        const zEntry = yield* nodeZ.ledger.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"from-Z"'),
          wallNowMs: T0 + 1_000,
          signPrivDer: nodeZ.keys.signPrivDer,
        });
        yield* reconcileEdges(
          [
            [nodeZ, nodeA],
            [nodeZ, nodeP],
          ],
          founderId,
          T0 + 1_100,
          keyMap,
        );

        // A removes Z and re-authors Z's entry preserving exact HLC (originMemberId 'A' < 'Z').
        const reauthored = yield* nodeA.ledger.reauthorEntriesOf({
          targetMemberId: nodeZ.id,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        assert.equal(reauthored.length, 1);
        assert.equal(reauthored[0]?.hlcWall, zEntry.hlcWall);
        const remZ = yield* nodeA.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(nodeZ.id, nodeA.id),
          value: encodeMemberRemovedValue({
            removedBy: nodeA.id,
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 2_000,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* nodeA.ledger.purgeRemovedOriginEntries(nodeZ.id);

        // Deliver removal to P first (without manually purging Z first), then merge A's re-authored entry.
        const resolveSignPubKey = (id: ProfileMemberId) => keyMap.get(id)?.signPubB64 ?? null;
        yield* nodeP.ledger.mergeEntry(remZ, { wallNowMs: T0 + 2_100, resolveSignPubKey });
        const { excluded } = yield* currentRemovedSet(nodeP, founderId);
        const mergeReauthored = yield* nodeP.ledger.mergeEntry(reauthored[0]!, {
          wallNowMs: T0 + 2_100,
          resolveSignPubKey,
          removedMembers: excluded,
        });
        assert.equal(mergeReauthored.outcome, "applied");
        yield* nodeP.ledger.purgeRemovedOriginEntries(nodeZ.id);

        const pTheme = yield* nodeP.ledger.getEntry("settings", "defaultTheme");
        assert.isNotNull(pTheme);
        assert.equal(pTheme!.originMemberId, nodeA.id);
        assert.equal(DECODER.decode(pTheme!.value!), '"from-Z"');
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeP.ledger.computeNamespaceDigests(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "withdraw author and peer converge identically when restoring future_fallback_entries",
    () =>
      Effect.gen(function* () {
        const profileId = pid("prof-withdraw-conv");
        const founderId = mid("A");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: founderId,
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });
        const keyMap = new Map([nodeA, nodeB].map((n) => [n.id, n.keys]));

        yield* bootstrapAdmits(nodeA, [nodeA, nodeB], T0);
        yield* reconcileEdges([[nodeA, nodeB]], founderId, T0 + 50, keyMap);

        // B writes healthy value at T0 + 100 and syncs to A.
        const healthyB = yield* nodeB.ledger.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"healthy-B"'),
          wallNowMs: T0 + 100,
          signPrivDer: nodeB.keys.signPrivDer,
        });
        yield* applyPacket(
          nodeA,
          { kind: "entry", from: nodeB.id, to: nodeA.id, entry: healthyB },
          founderId,
          T0 + 110,
          keyMap,
        );

        // A writes a +15m future-skewed entry overwriting B, saving B in future_fallback_entries on both nodes.
        const skewedA = yield* nodeA.ledger.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"skew-A"'),
          wallNowMs: T0 + 15 * MIN,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* applyPacket(
          nodeB,
          { kind: "entry", from: nodeA.id, to: nodeB.id, entry: skewedA },
          founderId,
          T0 + 120,
          keyMap,
        );

        // A withdraws its skewed entry and delivers the withdrawal to B, then A and B reconcile.
        const withdrawal = yield* nodeA.ledger.authorWithdrawWithReplacements({
          seqFrom: skewedA.originSeq,
          seqTo: skewedA.originSeq,
          wallNowMs: T0 + 200,
          measuredSkewMs: 15 * MIN,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* applyPacket(
          nodeB,
          { kind: "withdrawal", from: nodeA.id, to: nodeB.id, withdrawal },
          founderId,
          T0 + 210,
          keyMap,
        );
        // Peer B immediately restored healthyB from future_fallback_entries (beating repaired skew-A at T0).
        const bImmediate = yield* nodeB.ledger.getEntry("settings", "defaultTheme");
        assert.equal(bImmediate?.entryId, healthyB.entryId);

        // One bidirectional reconcile propagates restored healthyB back to A so both converge identically.
        yield* reconcilePair(nodeA, nodeB, founderId, T0 + 220, keyMap);

        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeB.ledger.computeNamespaceDigests(),
        );
        const aEntry = yield* nodeA.ledger.getEntry("settings", "defaultTheme");
        const bEntry = yield* nodeB.ledger.getEntry("settings", "defaultTheme");
        assert.equal(aEntry?.entryId, healthyB.entryId);
        assert.equal(bEntry?.entryId, healthyB.entryId);
        assert.equal(DECODER.decode(aEntry!.value!), '"healthy-B"');
      }).pipe(Effect.scoped),
  );

  it.effect(
    "R2 DST: concurrent 63->64 admits, member edge equivocation, and Mallory HLC=0 spoof converge deterministically",
    () =>
      Effect.gen(function* () {
        // 1. Concurrent 63->64 admits on two replicas converge identically on reconcile.
        const capProfileId = pid("prof-r2-dst-cap");
        const founderId = mid("M00");
        const nodeA = yield* makeSimNode({
          profileId: capProfileId,
          founderMemberId: founderId,
          memberId: founderId,
          replicaId: rid("rep-M00"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId: capProfileId,
          founderMemberId: founderId,
          memberId: mid("M01"),
          replicaId: rid("rep-M01"),
          wallNowMs: T0,
        });
        const capKeyMap = new Map<ProfileMemberId, MemberKeyPair>([
          [nodeA.id, nodeA.keys],
          [nodeB.id, nodeB.keys],
        ]);

        // Admit 63 active members total (M00..M62).
        for (let i = 0; i < MAX_PROFILE_MEMBERS - 1; i += 1) {
          const memberId = mid(`M${String(i).padStart(2, "0")}`);
          const keys = i === 0 ? nodeA.keys : i === 1 ? nodeB.keys : generateMemberKeys();
          capKeyMap.set(memberId, keys);
          yield* nodeA.ledger.authorEntry({
            ns: MEMBER_NAMESPACE,
            key: memberAdmitKey(memberId, founderId),
            value: encodeMemberAdmitValue({
              memberId,
              environmentId: eid(`env-${memberId}`),
              signPubKeyB64: keys.signPubB64,
              encPubKeyB64: keys.encPubB64,
              admittedBy: founderId,
              admittedAt: ISO_T0,
            }),
            wallNowMs: T0 + i,
            signPrivDer: nodeA.keys.signPrivDer,
          });
        }
        yield* reconcilePair(nodeA, nodeB, founderId, T0 + 100, capKeyMap);

        // Both M00 and M01 concurrently admit different 64th members while partitioned.
        const keys64A = generateMemberKeys();
        const keys64B = generateMemberKeys();
        capKeyMap.set(mid("M64A"), keys64A);
        capKeyMap.set(mid("M64B"), keys64B);
        yield* nodeA.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("M64A"), nodeA.id),
          value: encodeMemberAdmitValue({
            memberId: mid("M64A"),
            environmentId: eid("env-M64A"),
            signPubKeyB64: keys64A.signPubB64,
            encPubKeyB64: keys64A.encPubB64,
            admittedBy: nodeA.id,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 200,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        yield* nodeB.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("M64B"), nodeB.id),
          value: encodeMemberAdmitValue({
            memberId: mid("M64B"),
            environmentId: eid("env-M64B"),
            signPubKeyB64: keys64B.signPubB64,
            encPubKeyB64: keys64B.encPubB64,
            admittedBy: nodeB.id,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 200,
          signPrivDer: nodeB.keys.signPrivDer,
        });

        yield* reconcilePair(nodeA, nodeB, founderId, T0 + 300, capKeyMap);
        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeB.ledger.computeNamespaceDigests(),
        );
        const rosterA = resolveRoster(yield* nodeA.ledger.listEntries(MEMBER_NAMESPACE), founderId);
        assert.equal(rosterA.activeMembers.size, MAX_PROFILE_MEMBERS + 1);
        assert.isTrue(rosterA.activeMembers.has(mid("M64A")));
        assert.isTrue(rosterA.activeMembers.has(mid("M64B")));

        // 2. Mallory HLC=0 spoof arriving before Founder's admit is overridden by Founder depth-0 admit.
        const spoofProfileId = pid("prof-r2-dst-spoof");
        const nodeF = yield* makeSimNode({
          profileId: spoofProfileId,
          founderMemberId: mid("F"),
          memberId: mid("F"),
          replicaId: rid("rep-F"),
          wallNowMs: T0,
        });
        const nodeM = yield* makeSimNode({
          profileId: spoofProfileId,
          founderMemberId: mid("F"),
          memberId: mid("M"),
          replicaId: rid("rep-M"),
          wallNowMs: T0,
        });
        const nodeP = yield* makeSimNode({
          profileId: spoofProfileId,
          founderMemberId: mid("F"),
          memberId: mid("P"),
          replicaId: rid("rep-P"),
          wallNowMs: T0,
        });
        const realBobKeys = generateMemberKeys();
        const fakeBobKeys = generateMemberKeys();
        const spoofKeyMap = new Map<ProfileMemberId, MemberKeyPair>([
          [nodeF.id, nodeF.keys],
          [nodeM.id, nodeM.keys],
          [nodeP.id, nodeP.keys],
          [mid("Bob"), realBobKeys],
        ]);
        yield* bootstrapAdmits(nodeF, [nodeF, nodeM, nodeP], T0);
        yield* reconcileEdges(
          [
            [nodeF, nodeM],
            [nodeF, nodeP],
          ],
          mid("F"),
          T0 + 50,
          spoofKeyMap,
        );

        const spoofVal = encodeMemberAdmitValue({
          memberId: mid("Bob"),
          environmentId: eid("env-fake-bob"),
          signPubKeyB64: fakeBobKeys.signPubB64,
          encPubKeyB64: fakeBobKeys.encPubB64,
          admittedBy: nodeM.id,
          admittedAt: ISO_T0,
        });
        const spoofHash = computeContentHash(spoofVal, 0);
        const spoofInput = {
          envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
          profileId: spoofProfileId,
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Bob"), nodeM.id),
          purgeGen: 0,
          hlcWall: 0,
          hlcCnt: 0,
          originMemberId: nodeM.id,
          originReplicaId: nodeM.replicaId,
          originSeq: 99,
          schemaVer: 1,
          deleted: 0,
          contentHash: spoofHash,
          blobHashes: [] as ReadonlyArray<string>,
        };
        const spoofSig = signEntry(spoofInput, nodeM.keys.signPrivDer);
        const mallorySpoof: SignedLedgerEntry = {
          ...spoofInput,
          value: spoofVal,
          entryId: spoofSig.entryId,
          sig: spoofSig.sig,
        };

        // Deliver Mallory's HLC=0 spoof to P BEFORE Founder admits Bob.
        yield* applyPacket(
          nodeP,
          { kind: "entry", from: nodeM.id, to: nodeP.id, entry: mallorySpoof },
          mid("F"),
          T0 + 100,
          spoofKeyMap,
        );
        const founderAdmitBob = yield* nodeF.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Bob"), nodeF.id),
          value: encodeMemberAdmitValue({
            memberId: mid("Bob"),
            environmentId: eid("env-real-bob"),
            signPubKeyB64: realBobKeys.signPubB64,
            encPubKeyB64: realBobKeys.encPubB64,
            admittedBy: nodeF.id,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 200,
          signPrivDer: nodeF.keys.signPrivDer,
        });
        // Deliver Founder's depth-0 admit to P (overrides Mallory's HLC=0 spoof) and verify F rejects Mallory's spoof.
        yield* applyPacket(
          nodeP,
          { kind: "entry", from: nodeF.id, to: nodeP.id, entry: founderAdmitBob },
          mid("F"),
          T0 + 300,
          spoofKeyMap,
        );
        const fRejectsSpoof = yield* Effect.result(
          nodeF.ledger.mergeEntry(mallorySpoof, { wallNowMs: T0 + 300 }),
        );
        assert.equal(fRejectsSpoof._tag, "Failure");
        if (
          fRejectsSpoof._tag === "Failure" &&
          fRejectsSpoof.failure._tag === "InvalidEnvelopeError"
        ) {
          assert.equal(fRejectsSpoof.failure.reason, "member_identity_mismatch");
        }

        const rosterF = resolveRoster(yield* nodeF.ledger.listEntries(MEMBER_NAMESPACE), mid("F"));
        const rosterP = resolveRoster(yield* nodeP.ledger.listEntries(MEMBER_NAMESPACE), mid("F"));
        assert.equal(rosterF.identities.get(mid("Bob"))?.signPubKeyB64, realBobKeys.signPubB64);
        assert.equal(rosterP.identities.get(mid("Bob"))?.signPubKeyB64, realBobKeys.signPubB64);

        // 3. Member edge equivocation delivered in opposite orders converges to identical lowest entryId & digest.
        const makeEquivocatingRemoval = (
          replicaSuffix: string,
          reason: string,
        ): SignedLedgerEntry => {
          const val = encodeMemberRemovedValue({
            removedBy: nodeM.id,
            keepAdmitted: [],
            reason,
            removedAt: ISO_T0,
          });
          const input = {
            envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
            profileId: spoofProfileId,
            ns: MEMBER_NAMESPACE,
            key: memberRemovedKey(nodeM.id, nodeM.id),
            purgeGen: 0,
            hlcWall: T0 + 400,
            hlcCnt: 0,
            originMemberId: nodeM.id,
            originReplicaId: rid(`rep-M-${replicaSuffix}`),
            originSeq: 1,
            schemaVer: 1,
            deleted: 0,
            contentHash: computeContentHash(val, 0),
            blobHashes: [] as ReadonlyArray<string>,
          };
          const sig = signEntry(input, nodeM.keys.signPrivDer);
          return { ...input, value: val, entryId: sig.entryId, sig: sig.sig };
        };
        const eq1 = makeEquivocatingRemoval("a", "leave-a");
        const eq2 = makeEquivocatingRemoval("b", "leave-b");
        const lowestEqId = eq1.entryId < eq2.entryId ? eq1.entryId : eq2.entryId;

        const eqNode1 = yield* makeSimNode({
          profileId: spoofProfileId,
          founderMemberId: mid("F"),
          memberId: mid("EQ1"),
          replicaId: rid("rep-EQ1"),
          wallNowMs: T0,
        });
        const eqNode2 = yield* makeSimNode({
          profileId: spoofProfileId,
          founderMemberId: mid("F"),
          memberId: mid("EQ2"),
          replicaId: rid("rep-EQ2"),
          wallNowMs: T0,
        });
        const baseMemberEntries = yield* nodeF.ledger.listEntries(MEMBER_NAMESPACE);
        yield* eqNode1.ledger.mergeBatch(baseMemberEntries, { wallNowMs: T0 + 350 });
        yield* eqNode2.ledger.mergeBatch(baseMemberEntries, { wallNowMs: T0 + 350 });
        yield* eqNode1.ledger.mergeBatch([eq1, eq2], { wallNowMs: T0 + 410 });
        yield* eqNode2.ledger.mergeBatch([eq2, eq1], { wallNowMs: T0 + 410 });
        assert.equal(
          (yield* eqNode1.ledger.getEntry(MEMBER_NAMESPACE, memberRemovedKey(nodeM.id, nodeM.id)))!
            .entryId,
          lowestEqId,
        );
        assert.equal(
          (yield* eqNode2.ledger.getEntry(MEMBER_NAMESPACE, memberRemovedKey(nodeM.id, nodeM.id)))!
            .entryId,
          lowestEqId,
        );
        assert.deepEqual(
          yield* eqNode1.ledger.computeNamespaceDigests(),
          yield* eqNode2.ledger.computeNamespaceDigests(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "converges cleanly when two offline machines concurrently backfill overlapping notes and preserves the losing clash copy in revision history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "profile-sim-backfill-" });

        const profileId = pid("prof-concurrent-backfill");
        const nodeA = yield* makeSimNode({
          profileId,
          founderMemberId: mid("A"),
          memberId: mid("A"),
          replicaId: rid("rep-A"),
          wallNowMs: T0,
        });
        const nodeB = yield* makeSimNode({
          profileId,
          founderMemberId: mid("A"),
          memberId: mid("B"),
          replicaId: rid("rep-B"),
          wallNowMs: T0,
        });

        // Admit A and B on both nodes before offline partition.
        yield* nodeA.ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("A"), mid("A")),
              value: encodeMemberAdmitValue({
                memberId: mid("A"),
                environmentId: eid("env-a"),
                signPubKeyB64: nodeA.keys.signPubB64,
                encPubKeyB64: nodeA.keys.encPubB64,
                admittedBy: mid("A"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("B"), mid("A")),
              value: encodeMemberAdmitValue({
                memberId: mid("B"),
                environmentId: eid("env-b"),
                signPubKeyB64: nodeB.keys.signPubB64,
                encPubKeyB64: nodeB.keys.encPubB64,
                admittedBy: mid("A"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: nodeA.keys.signPrivDer,
        });
        const memberEntries = yield* nodeA.ledger.listEntries(MEMBER_NAMESPACE);
        yield* nodeB.ledger.mergeBatch(memberEntries, { wallNowMs: T0 });

        const repoScope = MemoryStore.repoScope("github.com/acme/sim-repo");
        const storeA = yield* MemoryStore.make(path.join(tmp, "mem-a"));
        const storeB = yield* MemoryStore.make(path.join(tmp, "mem-b"));
        yield* storeA.ensureScope({ scope: repoScope, label: "acme/sim-repo" });
        yield* storeB.ensureScope({ scope: repoScope, label: "acme/sim-repo" });

        // Both machines hold disjoint notes plus a same-named clashing note with differing text.
        yield* storeA.writeMany(
          repoScope,
          [
            {
              name: "shared-clash",
              type: "feedback",
              title: "Clash from A",
              description: "Version written on A",
              writer: "user",
              body: "Body from machine A",
            },
            ...Array.from({ length: 12 }, (_, idx) => ({
              name: `only-a-${idx}`,
              type: "project" as const,
              title: `A note ${idx}`,
              description: `Disjoint A ${idx}`,
              writer: "user" as const,
              body: `Content A ${idx}`,
            })),
          ],
          "save",
        );
        yield* storeB.writeMany(
          repoScope,
          [
            {
              name: "shared-clash",
              type: "feedback",
              title: "Clash from B",
              description: "Version written on B",
              writer: "user",
              body: "Body from machine B",
            },
            ...Array.from({ length: 12 }, (_, idx) => ({
              name: `only-b-${idx}`,
              type: "project" as const,
              title: `B note ${idx}`,
              description: `Disjoint B ${idx}`,
              writer: "user" as const,
              body: `Content B ${idx}`,
            })),
          ],
          "save",
        );

        const semA = yield* Semaphore.make(1);
        const semB = yield* Semaphore.make(1);

        // Concurrent offline backfill on both machines.
        const [resA, resB] = yield* Effect.all(
          [
            backfillMemoryScope({
              profileId,
              scope: repoScope,
              chunkSize: 5,
              ledger: nodeA.ledger,
              signPrivDer: nodeA.keys.signPrivDer,
              memoryStore: storeA,
              publishSemaphore: semA,
            }),
            backfillMemoryScope({
              profileId,
              scope: repoScope,
              chunkSize: 5,
              ledger: nodeB.ledger,
              signPrivDer: nodeB.keys.signPrivDer,
              memoryStore: storeB,
              publishSemaphore: semB,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(resA.authored, 13);
        assert.equal(resB.authored, 13);

        // Exchange entries in opposite directions and project to both MemoryStores.
        const entriesA = yield* nodeA.ledger.listEntries("memory");
        const entriesB = yield* nodeB.ledger.listEntries("memory");
        const resolveKey = (m: ProfileMemberId) =>
          m === mid("A") ? nodeA.keys.signPubB64 : nodeB.keys.signPubB64;

        yield* nodeA.ledger.mergeBatch(entriesB, {
          wallNowMs: T0 + 100,
          resolveSignPubKey: resolveKey,
        });
        yield* nodeB.ledger.mergeBatch(entriesA, {
          wallNowMs: T0 + 100,
          resolveSignPubKey: resolveKey,
        });

        assert.deepEqual(
          yield* nodeA.ledger.computeNamespaceDigests(),
          yield* nodeB.ledger.computeNamespaceDigests(),
        );

        const roster = resolveRoster(memberEntries, mid("A"), []);
        yield* projectEntriesToLocalStores({
          entries: yield* nodeA.ledger.listEntries(),
          localMemberId: mid("A"),
          roster,
          wallNowMs: T0 + 200,
          readBlob: () => Effect.succeed(null),
          availableBlobs: new Set(),
          hooks: {
            applyMemoryBatch: (batch) =>
              storeA.applySyncedBatch(batch).pipe(Effect.asVoid, Effect.orDie),
          },
        });
        yield* projectEntriesToLocalStores({
          entries: yield* nodeB.ledger.listEntries(),
          localMemberId: mid("B"),
          roster,
          wallNowMs: T0 + 200,
          readBlob: () => Effect.succeed(null),
          availableBlobs: new Set(),
          hooks: {
            applyMemoryBatch: (batch) =>
              storeB.applySyncedBatch(batch).pipe(Effect.asVoid, Effect.orDie),
          },
        });

        const liveA = yield* storeA.notes(repoScope);
        const liveB = yield* storeB.notes(repoScope);
        assert.equal(liveA.length, 25);
        assert.equal(liveB.length, 25);

        const clashA = yield* storeA.read(repoScope, "shared-clash");
        const clashB = yield* storeB.read(repoScope, "shared-clash");
        assert.isDefined(clashA);
        assert.isDefined(clashB);
        assert.equal(clashA!.body, clashB!.body);

        // Whichever machine lost the deterministic LWW tie-break kept its local copy in revision history.
        const revsA = yield* storeA.revisions(repoScope, "shared-clash");
        const revsB = yield* storeB.revisions(repoScope, "shared-clash");
        assert.isTrue(revsA.length > 0 || revsB.length > 0);
        const losingStore = revsA.length > 0 ? storeA : storeB;
        const losingRevId = (revsA.length > 0 ? revsA : revsB)[0]!.id;
        const losingRev = yield* losingStore.readRevision(repoScope, "shared-clash", losingRevId);
        assert.notEqual(losingRev?.body, clashA!.body);

        // Re-running backfill after convergence authors 0 entries on both machines.
        const rerunA = yield* backfillMemoryScope({
          profileId,
          scope: repoScope,
          force: true,
          ledger: nodeA.ledger,
          signPrivDer: nodeA.keys.signPrivDer,
          memoryStore: storeA,
          publishSemaphore: semA,
        });
        const rerunB = yield* backfillMemoryScope({
          profileId,
          scope: repoScope,
          force: true,
          ledger: nodeB.ledger,
          signPrivDer: nodeB.keys.signPrivDer,
          memoryStore: storeB,
          publishSemaphore: semB,
        });
        assert.equal(rerunA.authored, 0);
        assert.equal(rerunB.authored, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
