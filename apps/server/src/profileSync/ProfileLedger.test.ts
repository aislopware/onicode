// @effect-diagnostics nodeBuiltinImport:off -- Tests create isolated temp directories to verify file-backed SQLite pragmas.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  type EnvironmentId,
  type IsoDateTime,
  PROFILE_SYNC_ENVELOPE_VERSION,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import { computeContentHash, generateMemberKeys, sha256Hex, signEntry } from "./ProfileCrypto.ts";
import {
  DEFAULT_BLOB_GC_GRACE_MS,
  KNOWN_MAX_SCHEMA_VER,
  type SignedLedgerEntry,
  compareEntries,
  openProfileLedger,
} from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  PROFILE_MIN_PROTOCOL_KEY,
  PROFILE_NAMESPACE,
  buildReplicaSuccessionPayload,
  encodeMemberAdmitValue,
  encodeMemberReplicaValue,
  memberAdmitKey,
  memberReplicaKey,
} from "./ProfileMembership.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const T0 = 1_760_000_000_000;
const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;

const pid = (value: string) => value as ProfileId;
const mid = (value: string) => value as ProfileMemberId;
const rid = (value: string) => value as ProfileReplicaId;
const eid = (value: string) => value as EnvironmentId;

function makeSignedCustomEntry(input: {
  readonly profileId: ProfileId;
  readonly ns: string;
  readonly key: string;
  readonly purgeGen: number;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly originMemberId: ProfileMemberId;
  readonly originReplicaId: ProfileReplicaId;
  readonly originSeq: number;
  readonly schemaVer: number;
  readonly deleted: number;
  readonly value: Uint8Array | null;
  readonly blobHashes: ReadonlyArray<string>;
  readonly signPrivDer: Uint8Array;
}): SignedLedgerEntry {
  const contentHash = computeContentHash(input.value, input.deleted);
  const signInput = {
    envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
    profileId: input.profileId,
    ns: input.ns,
    key: input.key,
    purgeGen: input.purgeGen,
    hlcWall: input.hlcWall,
    hlcCnt: input.hlcCnt,
    originMemberId: input.originMemberId,
    originReplicaId: input.originReplicaId,
    originSeq: input.originSeq,
    schemaVer: input.schemaVer,
    deleted: input.deleted,
    contentHash,
    blobHashes: input.blobHashes,
  };
  const { entryId, sig } = signEntry(signInput, input.signPrivDer);
  return {
    ...signInput,
    value: input.value,
    entryId,
    sig,
  };
}

describe("ProfileLedger", () => {
  it.effect(
    "opens file-backed profile.sqlite with WAL, foreign_keys=ON, auto_vacuum=INCREMENTAL, and synchronous=NORMAL post-authoring",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-profile-ledger-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(tempDir, "profile.sqlite");
        const ledger = yield* openProfileLedger(dbPath);
        const keys = generateMemberKeys();

        yield* ledger.initializeProfile({
          profileId: pid("prof-disk"),
          founderMemberId: mid("member-a"),
          memberId: mid("member-a"),
          replicaId: rid("rep-a1"),
          wallNowMs: T0,
        });

        yield* ledger.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"nord"'),
          wallNowMs: T0 + 10,
          signPrivDer: keys.signPrivDer,
        });

        const pragmas = yield* ledger.getPragmas();
        assert.equal(pragmas.journalMode.toLowerCase(), "wal");
        assert.equal(pragmas.foreignKeys, 1);
        assert.equal(pragmas.autoVacuum, 2);
        // Authoring runs under FULL and restores NORMAL afterward.
        assert.equal(pragmas.synchronous, 1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces envelope invariants, total order, memory purge_gen, and rejects non-memory purge_gen",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const alice = generateMemberKeys();
        const bob = generateMemberKeys();

        yield* ledger.initializeProfile({
          profileId: pid("prof-1"),
          founderMemberId: mid("alice"),
          memberId: mid("alice"),
          replicaId: rid("rep-a"),
          wallNowMs: T0,
        });

        // Author founder self-admit and bob admit.
        yield* ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("alice"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("alice"),
                environmentId: eid("env-a"),
                signPubKeyB64: alice.signPubB64,
                encPubKeyB64: alice.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("bob"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("bob"),
                environmentId: eid("env-b"),
                signPubKeyB64: bob.signPubB64,
                encPubKeyB64: bob.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: alice.signPrivDer,
        });

        // Reject purge_gen != 0 on non-memory namespace during merge.
        const badPurgeGen = makeSignedCustomEntry({
          profileId: pid("prof-1"),
          ns: "settings",
          key: "defaultTheme",
          purgeGen: 1,
          hlcWall: T0 + 10,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"dracula"'),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        const badPurgeRes = yield* Effect.result(
          ledger.mergeEntry(badPurgeGen, { wallNowMs: T0 + 10 }),
        );
        assert.equal(badPurgeRes._tag, "Failure");
        if (badPurgeRes._tag === "Failure") {
          assert.equal(badPurgeRes.failure._tag, "InvalidEnvelopeError");
        }

        // Memory hard-purge (deleted=2) increments purgeGen and beats a higher-HLC concurrent edit at purgeGen=0.
        yield* ledger.authorEntry({
          ns: "memory",
          key: "global/secret-note",
          value: ENCODER.encode("sensitive"),
          wallNowMs: T0 + 20,
          signPrivDer: alice.signPrivDer,
        });
        const purged = yield* ledger.authorEntry({
          ns: "memory",
          key: "global/secret-note",
          value: null,
          deleted: 2,
          wallNowMs: T0 + 30,
          signPrivDer: alice.signPrivDer,
        });
        assert.equal(purged.purgeGen, 1);
        assert.equal(purged.deleted, 2);

        const concurrentEdit = makeSignedCustomEntry({
          profileId: pid("prof-1"),
          ns: "memory",
          key: "global/secret-note",
          purgeGen: 0,
          hlcWall: T0 + 9999,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: 2,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode("late-edit"),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        const editOutcome = yield* ledger.mergeEntry(concurrentEdit, { wallNowMs: T0 + 100 });
        assert.equal(editOutcome.outcome, "lost");
        assert.equal(compareEntries(purged, concurrentEdit) > 0, true);

        // Re-creating note after seeing purge keeps purgeGen=1 with higher HLC and succeeds.
        const recreated = yield* ledger.authorEntry({
          ns: "memory",
          key: "global/secret-note",
          value: ENCODER.encode("clean-replacement"),
          wallNowMs: T0 + 200,
          signPrivDer: alice.signPrivDer,
        });
        assert.equal(recreated.purgeGen, 1);
        assert.equal(recreated.deleted, 0);
        assert.equal(DECODER.decode(recreated.value!), "clean-replacement");

        // Tampered signature must be rejected.
        const tampered = { ...concurrentEdit, sig: new Uint8Array(64).fill(1) };
        const sigRes = yield* Effect.result(ledger.mergeEntry(tampered, { wallNowMs: T0 + 200 }));
        assert.equal(sigRes._tag, "Failure");
        if (sigRes._tag === "Failure") {
          assert.equal(sigRes.failure._tag, "InvalidEnvelopeError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces Forward-Compat Floor: opaque unknown namespace + schema_ver hold + min_protocol",
    () =>
      Effect.gen(function* () {
        const ledger = yield* openProfileLedger(":memory:");
        const alice = generateMemberKeys();
        const bob = generateMemberKeys();

        yield* ledger.initializeProfile({
          profileId: pid("prof-fc"),
          founderMemberId: mid("alice"),
          memberId: mid("alice"),
          replicaId: rid("rep-a"),
          wallNowMs: T0,
          protocol: 1,
        });
        yield* ledger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("alice"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("alice"),
                environmentId: eid("env-a"),
                signPubKeyB64: alice.signPubB64,
                encPubKeyB64: alice.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("bob"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("bob"),
                environmentId: eid("env-b"),
                signPubKeyB64: bob.signPubB64,
                encPubKeyB64: bob.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: alice.signPrivDer,
        });

        // Unknown namespace + blob stored opaquely, included in digests/manifests, and pinned in blob GC.
        const blob = yield* ledger.putBlob(ENCODER.encode("future-blob-bytes"), T0);
        const unknownNsEntry = makeSignedCustomEntry({
          profileId: pid("prof-fc"),
          ns: "future-v2-domain",
          key: "item-1",
          purgeGen: 0,
          hlcWall: T0 + 50,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('{"future":true}'),
          blobHashes: [blob.hash],
          signPrivDer: bob.signPrivDer,
        });
        const mergedUnknown = yield* ledger.mergeEntry(unknownNsEntry, { wallNowMs: T0 + 50 });
        assert.equal(mergedUnknown.outcome, "applied");

        const digests = yield* ledger.computeNamespaceDigests();
        assert.isDefined(digests["future-v2-domain"]);
        const manifest = yield* ledger.listManifest("future-v2-domain");
        assert.deepEqual(manifest, [{ key: "item-1", entryId: unknownNsEntry.entryId }]);

        const gc = yield* ledger.gcUnreferencedBlobs(T0 + DEFAULT_BLOB_GC_GRACE_MS + 1000);
        assert.equal(gc.deletedCount, 0);
        assert.isTrue(yield* ledger.hasBlob(blob.hash));

        // Higher schema_ver on known namespace is held read-only on authoring.
        const newerSchemaEntry = makeSignedCustomEntry({
          profileId: pid("prof-fc"),
          ns: "settings",
          key: "defaultTheme",
          purgeGen: 0,
          hlcWall: T0 + 60,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: 2,
          schemaVer: KNOWN_MAX_SCHEMA_VER.settings + 1,
          deleted: 0,
          value: ENCODER.encode('{"v2":true}'),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        yield* ledger.mergeEntry(newerSchemaEntry, { wallNowMs: T0 + 60 });

        const readOnlyAttempt = yield* Effect.result(
          ledger.authorEntry({
            ns: "settings",
            key: "defaultTheme",
            value: ENCODER.encode('"nord"'),
            wallNowMs: T0 + 70,
            signPrivDer: alice.signPrivDer,
          }),
        );
        assert.equal(readOnlyAttempt._tag, "Failure");
        if (readOnlyAttempt._tag === "Failure") {
          assert.equal(readOnlyAttempt.failure._tag, "SchemaVersionReadOnlyError");
        }

        // Signed profile/min_protocol > local protocol halts subsequent authoring.
        const minProtoEntry = makeSignedCustomEntry({
          profileId: pid("prof-fc"),
          ns: PROFILE_NAMESPACE,
          key: PROFILE_MIN_PROTOCOL_KEY,
          purgeGen: 0,
          hlcWall: T0 + 80,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: 3,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('{"minProtocol":2}'),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        yield* ledger.mergeEntry(minProtoEntry, { wallNowMs: T0 + 80 });
        assert.isTrue(yield* ledger.isBelowMinProtocol());

        const blockedAuthor = yield* Effect.result(
          ledger.authorEntry({
            ns: "settings",
            key: "otherKey",
            value: ENCODER.encode("true"),
            wallNowMs: T0 + 90,
            signPrivDer: alice.signPrivDer,
          }),
        );
        assert.equal(blockedAuthor._tag, "Failure");
        if (blockedAuthor._tag === "Failure") {
          assert.equal(blockedAuthor.failure._tag, "ProfileProtocolTooOldError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "handles atomic withdraw+replacements, monotonic feed_seq, re-authoring tombstones, duplicate replica detection, local tables, blob GC, and startCleanEpoch",
    () =>
      Effect.gen(function* () {
        const ledgerA = yield* openProfileLedger(":memory:");
        const ledgerB = yield* openProfileLedger(":memory:");
        const alice = generateMemberKeys();
        const bob = generateMemberKeys();

        yield* ledgerA.initializeProfile({
          profileId: pid("prof-full"),
          founderMemberId: mid("alice"),
          memberId: mid("alice"),
          replicaId: rid("rep-a"),
          wallNowMs: T0,
        });
        yield* ledgerB.initializeProfile({
          profileId: pid("prof-full"),
          founderMemberId: mid("alice"),
          memberId: mid("bob"),
          replicaId: rid("rep-b"),
          wallNowMs: T0,
        });

        const admits = yield* ledgerA.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("alice"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("alice"),
                environmentId: eid("env-a"),
                signPubKeyB64: alice.signPubB64,
                encPubKeyB64: alice.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("bob"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("bob"),
                environmentId: eid("env-b"),
                signPubKeyB64: bob.signPubB64,
                encPubKeyB64: bob.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: alice.signPrivDer,
        });
        yield* ledgerB.mergeBatch(admits, { wallNowMs: T0 });

        // Bob writes two clock-ahead entries (+1h) and sends them to Alice.
        const SKEW = 60 * 60 * 1000;
        const ahead1 = yield* ledgerB.authorEntry({
          ns: "settings",
          key: "k1",
          value: ENCODER.encode('"v1"'),
          wallNowMs: T0 + SKEW,
          signPrivDer: bob.signPrivDer,
        });
        const ahead2 = yield* ledgerB.authorEntry({
          ns: "settings",
          key: "k2",
          value: ENCODER.encode('"v2"'),
          wallNowMs: T0 + SKEW + 100,
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.mergeBatch([ahead1, ahead2], { wallNowMs: T0 + 1000 });
        assert.equal((yield* ledgerA.listFutureClockEntries(T0 + 1000)).length, 2);

        // Bob repairs clock and issues atomic withdraw(replacements[]).
        const withdrawal = yield* ledgerB.authorWithdrawWithReplacements({
          seqFrom: ahead1.originSeq,
          seqTo: ahead2.originSeq,
          wallNowMs: T0 + 2000,
          measuredSkewMs: SKEW,
          signPrivDer: bob.signPrivDer,
        });
        assert.equal(withdrawal.replacements.length, 2);

        const applied = yield* ledgerA.applyWithdrawWithReplacements(withdrawal, {
          wallNowMs: T0 + 2000,
        });
        assert.isTrue(applied.applied);
        assert.equal(applied.withdrawnKeys.length, 2);
        assert.equal(applied.appliedReplacements.length, 2);
        assert.equal((yield* ledgerA.listFutureClockEntries(T0 + 2000)).length, 0);
        assert.deepEqual(
          yield* ledgerA.computeNamespaceDigests(),
          yield* ledgerB.computeNamespaceDigests(),
        );

        // Feed returns strictly monotonic feed_seq including withdrawals.
        const feed = yield* ledgerA.pullFeed(0, 100);
        for (let i = 1; i < feed.items.length; i += 1) {
          assert.isTrue(feed.items[i]!.feedSeq > feed.items[i - 1]!.feedSeq);
        }
        assert.isTrue(feed.items.some((item) => item.kind === "withdrawal"));

        // Bob authors a tombstone, then Alice re-authors Bob's entries preserving exact (purgeGen, hlc) and tombstones.
        const bobTombstone = yield* ledgerB.authorEntry({
          ns: "settings",
          key: "deleted-key",
          value: null,
          deleted: 1,
          wallNowMs: T0 + 3000,
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.mergeEntry(bobTombstone, { wallNowMs: T0 + 3000 });

        const reauthored = yield* ledgerA.reauthorEntriesOf({
          targetMemberId: mid("bob"),
          signPrivDer: alice.signPrivDer,
        });
        const reauthoredTomb = reauthored.find((e) => e.key === "deleted-key");
        assert.isDefined(reauthoredTomb);
        assert.equal(reauthoredTomb!.deleted, 1);
        assert.equal(reauthoredTomb!.hlcWall, bobTombstone.hlcWall);
        assert.equal(reauthoredTomb!.hlcCnt, bobTombstone.hlcCnt);
        assert.equal(reauthoredTomb!.purgeGen, bobTombstone.purgeGen);
        assert.equal(reauthoredTomb!.originMemberId, mid("alice"));

        // Duplicate replica detection records attention item without halting ingest.
        const cloneEntry = makeSignedCustomEntry({
          profileId: pid("prof-full"),
          ns: "settings",
          key: "clone-k",
          purgeGen: 0,
          hlcWall: T0 + 4000,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          originSeq: bobTombstone.originSeq,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"cloned"'),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        const cloneOutcome = yield* ledgerA.mergeEntry(cloneEntry, { wallNowMs: T0 + 4000 });
        assert.equal(cloneOutcome.outcome, "applied");
        if (cloneOutcome.outcome === "applied") {
          assert.isTrue(cloneOutcome.duplicateReplicaDetected);
        }

        // Double succession on member/bob/replica also records duplicate_replica attention.
        const rep2 = makeSignedCustomEntry({
          profileId: pid("prof-full"),
          ns: MEMBER_NAMESPACE,
          key: memberReplicaKey(mid("bob")),
          purgeGen: 0,
          hlcWall: T0 + 4100,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b2"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberReplicaValue(
            buildReplicaSuccessionPayload({
              newReplicaId: rid("rep-b2"),
              succeedsReplicaId: rid("rep-b"),
              createdAt: ISO_T0,
            }),
          ),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        const rep3 = makeSignedCustomEntry({
          profileId: pid("prof-full"),
          ns: MEMBER_NAMESPACE,
          key: memberReplicaKey(mid("bob")),
          purgeGen: 0,
          hlcWall: T0 + 4200,
          hlcCnt: 0,
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b3"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberReplicaValue(
            buildReplicaSuccessionPayload({
              newReplicaId: rid("rep-b3"),
              succeedsReplicaId: rid("rep-b"),
              createdAt: ISO_T0,
            }),
          ),
          blobHashes: [],
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.mergeBatch([rep2, rep3], { wallNowMs: T0 + 4200 });
        const dupAlerts = yield* ledgerA.listAttention("duplicate_replica");
        assert.isTrue(dupAlerts.length >= 2);

        // Purging removed origin removes non-member entries & withdrawals while preserving admit identity keys.
        const purged = yield* ledgerA.purgeRemovedOriginEntries(mid("bob"));
        assert.isTrue(purged.purgedEntries >= 1);
        assert.equal(purged.purgedWithdrawals, 1);
        assert.isNotNull(
          yield* ledgerA.getEntry(MEMBER_NAMESPACE, memberAdmitKey(mid("bob"), mid("alice"))),
        );

        // Local-only tables: overrides, approvals, skill auto-accept, instruction history cap (20), restore log prune, decisions, relay state, blobs GC.
        yield* ledgerA.setMachineOverrideKey("settings", "defaultTheme", ISO_T0);
        assert.isTrue(yield* ledgerA.hasMachineOverrideKey("settings", "defaultTheme"));
        yield* ledgerA.clearMachineOverrideKey("settings", "defaultTheme");
        assert.isFalse(yield* ledgerA.hasMachineOverrideKey("settings", "defaultTheme"));

        const orphanBlob = yield* ledgerA.putBlob(ENCODER.encode("orphan-data"), T0);
        const approvedBlob = yield* ledgerA.putBlob(ENCODER.encode("approved-snap-blob"), T0);
        yield* ledgerA.putApproval({
          ns: "skill",
          key: "unslop",
          execHash: sha256Hex("exec"),
          snapshot: ENCODER.encode(`{"blob":"${approvedBlob.hash}"}`),
          approvedAt: ISO_T0,
        });
        const gcEarly = yield* ledgerA.gcUnreferencedBlobs(T0 + DEFAULT_BLOB_GC_GRACE_MS - 1);
        assert.equal(gcEarly.deletedCount, 0);
        const gcLater = yield* ledgerA.gcUnreferencedBlobs(T0 + DEFAULT_BLOB_GC_GRACE_MS + 1);
        assert.equal(gcLater.deletedCount, 1);
        assert.isFalse(yield* ledgerA.hasBlob(orphanBlob.hash));
        assert.isTrue(yield* ledgerA.hasBlob(approvedBlob.hash));

        yield* ledgerA.grantSkillAutoAccept({
          skillSlug: "unslop",
          originSignPubHex: alice.signPubHex,
          grantedAt: ISO_T0,
        });
        assert.isTrue(yield* ledgerA.hasSkillAutoAccept("unslop", alice.signPubHex));
        yield* ledgerA.revokeSkillAutoAccept("unslop", alice.signPubHex);
        assert.isFalse(yield* ledgerA.hasSkillAutoAccept("unslop", alice.signPubHex));

        for (let i = 0; i < 25; i += 1) {
          yield* ledgerA.appendInstructionHistory({
            id: `hist-${String(i).padStart(2, "0")}`,
            scopeKey: "shared",
            savedAt: `2026-10-15T12:${String(i).padStart(2, "0")}:00.000Z`,
            originMemberId: mid("alice"),
            text: `revision ${i}`,
          });
        }
        assert.equal((yield* ledgerA.listInstructionHistory("shared")).length, 20);

        yield* ledgerA.appendSettingsRestoreLog({
          id: "old-restore",
          ns: "settings",
          key: "k1",
          prevValue: ENCODER.encode('"old"'),
          replacedAt: "2026-09-01T00:00:00.000Z",
          byMemberId: mid("alice"),
          diffSummary: "changed",
        });
        yield* ledgerA.appendSettingsRestoreLog({
          id: "new-restore",
          ns: "settings",
          key: "k1",
          prevValue: ENCODER.encode('"new"'),
          replacedAt: "2026-10-15T00:00:00.000Z",
          byMemberId: mid("alice"),
          diffSummary: "changed",
        });
        assert.equal(yield* ledgerA.pruneSettingsRestoreLog("2026-09-15T00:00:00.000Z"), 1);
        assert.equal((yield* ledgerA.listSettingsRestoreLog("settings", "k1")).length, 1);

        yield* ledgerA.setLocalDecision({
          kind: "mutual_removal",
          targetId: "bob:alice",
          decision: "accept",
          decidedAt: ISO_T0,
        });
        assert.equal(
          (yield* ledgerA.getLocalDecision("mutual_removal", "bob:alice"))?.decision,
          "accept",
        );

        yield* ledgerA.upsertRelayPeerState({
          memberId: mid("bob"),
          lastSeenHeadSeq: 5,
          lastSeenHeadHash: sha256Hex("head-5"),
          lastSeenAt: T0,
        });
        assert.equal((yield* ledgerA.getRelayPeerState(mid("bob")))?.lastSeenHeadSeq, 5);

        yield* ledgerA.upsertRelayBlobIndex({
          blobSha256: approvedBlob.hash,
          uploaderMemberId: mid("alice"),
          objId: "obj-1",
          blobCek: new Uint8Array(32).fill(7),
          uploadedAt: T0,
          unreferencedSince: null,
        });
        assert.equal((yield* ledgerA.getRelayBlobIndex(approvedBlob.hash))?.objId, "obj-1");

        // Start Clean Profile Epoch clears tombstones and re-authors live winners under a new profileId.
        assert.isTrue((yield* ledgerA.countTombstones()) > 0);
        const epochResult = yield* ledgerA.startCleanEpoch({
          newProfileId: pid("prof-epoch-2"),
          newReplicaId: rid("rep-a-epoch-2"),
          founderMemberId: mid("alice"),
          memberId: mid("alice"),
          wallNowMs: T0 + 10_000,
          signPrivDer: alice.signPrivDer,
          activeMemberEntries: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("alice"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("alice"),
                environmentId: eid("env-a"),
                signPubKeyB64: alice.signPubB64,
                encPubKeyB64: alice.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
        });
        assert.equal(epochResult.profile.profileId, pid("prof-epoch-2"));
        assert.equal(yield* ledgerA.countTombstones(), 0);
        assert.isNotNull(yield* ledgerA.getEntry("settings", "k1"));
        assert.isNull(yield* ledgerA.getEntry("settings", "deleted-key"));
      }).pipe(Effect.scoped),
  );
});
