// oxlint-disable effecttsgo/node-builtin-import -- Tests create isolated temp directories to verify file-backed SQLite pragmas.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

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

import {
  computeContentHash,
  generateMemberKeys,
  sha256Hex,
  signEntry,
  signWithdraw,
} from "./ProfileCrypto.ts";
import {
  DEFAULT_BLOB_GC_GRACE_MS,
  KNOWN_MAX_SCHEMA_VER,
  type SignedLedgerEntry,
  type SignedWithdrawal,
  compareEntries,
  openProfileLedger,
} from "./ProfileLedger.ts";
import {
  MAX_PROFILE_MEMBERS,
  MEMBER_NAMESPACE,
  PROFILE_MIN_PROTOCOL_KEY,
  PROFILE_NAMESPACE,
  buildReplicaSuccessionPayload,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  encodeMemberReplicaValue,
  memberAdmitKey,
  memberRemovedKey,
  memberReplicaKey,
  resolveRoster,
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

  it.effect(
    "Blocker #5 & convergence: binds withdrawals and origin_seq_seen to origin_member_id, converges author/peer fallbacks, and recomputes min_protocol",
    () =>
      Effect.gen(function* () {
        const ledgerA = yield* openProfileLedger(":memory:");
        const ledgerB = yield* openProfileLedger(":memory:");
        const alice = generateMemberKeys();
        const bob = generateMemberKeys();
        const mallory = generateMemberKeys();

        for (const [ledger, memberId, replicaId] of [
          [ledgerA, mid("alice"), rid("rep-a")] as const,
          [ledgerB, mid("bob"), rid("rep-b")] as const,
        ]) {
          yield* ledger.initializeProfile({
            profileId: pid("prof-b5-sec"),
            founderMemberId: mid("alice"),
            memberId,
            replicaId,
            wallNowMs: T0,
          });
        }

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
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("mallory"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("mallory"),
                environmentId: eid("env-m"),
                signPubKeyB64: mallory.signPubB64,
                encPubKeyB64: mallory.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: alice.signPrivDer,
        });
        yield* ledgerB.mergeBatch(admits, { wallNowMs: T0 });

        // Bob writes an entry at seq=1 on rep-b.
        const bobEntry = yield* ledgerB.authorEntry({
          ns: "settings",
          key: "bobOwned",
          value: ENCODER.encode('"safe"'),
          wallNowMs: T0 + 100,
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.mergeEntry(bobEntry, { wallNowMs: T0 + 100 });

        // Mallory forges an entry claiming Bob's replicaId rep-b at seq=99999: must NOT inflate Bob's high-water mark.
        const forgedSeq = makeSignedCustomEntry({
          profileId: pid("prof-b5-sec"),
          ns: "settings",
          key: "malloryKey",
          purgeGen: 0,
          hlcWall: T0 + 200,
          hlcCnt: 0,
          originMemberId: mid("mallory"),
          originReplicaId: rid("rep-b"),
          originSeq: 99_999,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"noise"'),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        yield* ledgerA.mergeEntry(forgedSeq, { wallNowMs: T0 + 200 });
        yield* ledgerB.mergeEntry(forgedSeq, { wallNowMs: T0 + 200 });
        assert.equal(yield* ledgerA.getMaxObservedOriginSeq(rid("rep-b"), mid("bob")), 1);
        assert.equal(yield* ledgerB.getMaxObservedOriginSeq(rid("rep-b"), mid("bob")), 1);

        // Mallory signs a withdrawal under her own originMemberId claiming Bob's replicaId rep-b:
        // scoped strictly to (mallory, rep-b), so Bob's (bob, rep-b) entry stays intact and Bob is never DoS'd.
        const malloryScopedWithdrawInput = {
          profileId: pid("prof-b5-sec"),
          originMemberId: mid("mallory"),
          originReplicaId: rid("rep-b"),
          seqFrom: 1,
          seqTo: 10,
          replacementEntryIds: [],
        };
        const { withdrawId, sig } = signWithdraw(malloryScopedWithdrawInput, mallory.signPrivDer);
        const malloryScopedWithdrawal: SignedWithdrawal = {
          withdrawId,
          profileId: pid("prof-b5-sec"),
          originMemberId: mid("mallory"),
          originReplicaId: rid("rep-b"),
          seqFrom: 1,
          seqTo: 10,
          replacements: [],
          sig,
        };
        const malloryWRes = yield* ledgerA.applyWithdrawWithReplacements(malloryScopedWithdrawal, {
          wallNowMs: T0 + 300,
        });
        assert.deepEqual(malloryWRes.withdrawnKeys, []);
        assert.isNotNull(yield* ledgerA.getEntry("settings", "bobOwned"));

        // Mallory trying to forge a withdrawal claiming originMemberId: bob with Mallory's key fails signature verification.
        const forgedBobWithdrawInput = {
          profileId: pid("prof-b5-sec"),
          originMemberId: mid("bob"),
          originReplicaId: rid("rep-b"),
          seqFrom: 1,
          seqTo: 10,
          replacementEntryIds: [],
        };
        const forgedBobSig = signWithdraw(forgedBobWithdrawInput, mallory.signPrivDer);
        const forgedBobRes = yield* Effect.result(
          ledgerA.applyWithdrawWithReplacements(
            {
              withdrawId: forgedBobSig.withdrawId,
              profileId: pid("prof-b5-sec"),
              originMemberId: mid("bob"),
              originReplicaId: rid("rep-b"),
              seqFrom: 1,
              seqTo: 10,
              replacements: [],
              sig: forgedBobSig.sig,
            },
            { wallNowMs: T0 + 310 },
          ),
        );
        assert.equal(forgedBobRes._tag, "Failure");
        if (
          forgedBobRes._tag === "Failure" &&
          forgedBobRes.failure._tag === "InvalidEnvelopeError"
        ) {
          assert.equal(forgedBobRes.failure.reason, "invalid_signature");
        }
        assert.isNotNull(yield* ledgerA.getEntry("settings", "bobOwned"));

        // Author vs peer withdrawal convergence with future_fallback_entries AND min_protocol recompute:
        const SKEW = 60 * 60 * 1000;
        const bobAheadKey = yield* ledgerB.authorEntry({
          ns: "settings",
          key: "contested",
          value: ENCODER.encode('"bob-ahead-stale"'),
          wallNowMs: T0 + SKEW + 1000,
          signPrivDer: bob.signPrivDer,
        });
        const bobAheadProto = yield* ledgerB.authorEntry({
          ns: PROFILE_NAMESPACE,
          key: PROFILE_MIN_PROTOCOL_KEY,
          value: ENCODER.encode('{"minProtocol":5}'),
          wallNowMs: T0 + SKEW + 1100,
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.mergeBatch([bobAheadKey, bobAheadProto], { wallNowMs: T0 + 5000 });
        assert.isTrue(yield* ledgerA.isBelowMinProtocol());

        // Alice writes a healthy edit at T0 + 10_000 (stored in fallback under Bob's future entry on both A and B).
        const aliceHealthy = yield* ledgerA.authorEntry({
          ns: "settings",
          key: "contested",
          value: ENCODER.encode('"alice-healthy-newer"'),
          wallNowMs: T0 + 10_000,
          signPrivDer: alice.signPrivDer,
          bypassMinProtocolCheck: true,
        });
        yield* ledgerB.mergeEntry(aliceHealthy, { wallNowMs: T0 + 10_000 });

        // Bob repairs clock and withdraws only bobAheadKey (leaving bobAheadProto, then withdraws bobAheadProto).
        const withdrawal = yield* ledgerB.authorWithdrawWithReplacements({
          seqFrom: bobAheadKey.originSeq,
          seqTo: bobAheadKey.originSeq,
          wallNowMs: T0 + 12_000,
          measuredSkewMs: SKEW,
          signPrivDer: bob.signPrivDer,
        });
        yield* ledgerA.applyWithdrawWithReplacements(withdrawal, { wallNowMs: T0 + 12_000 });

        // Both author B and peer A must restore Alice's healthy fallback and arrive at identical digests!
        assert.equal(
          DECODER.decode((yield* ledgerB.getEntry("settings", "contested"))!.value!),
          '"alice-healthy-newer"',
        );
        assert.equal(
          DECODER.decode((yield* ledgerA.getEntry("settings", "contested"))!.value!),
          '"alice-healthy-newer"',
        );
        assert.deepEqual(
          yield* ledgerA.computeNamespaceDigests(),
          yield* ledgerB.computeNamespaceDigests(),
        );

        // Purging Bob (author of min_protocol=5) must recompute min_protocol back down to 1!
        yield* ledgerA.purgeRemovedOriginEntries(mid("bob"));
        assert.isFalse(yield* ledgerA.isBelowMinProtocol());
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Blockers #7, #10, #14, #20 & Forward-Compat Floor: active-admitter pinning, no-op authoring, re-author tie-break, fallback purge, suspended origin guard, and partial-valid mergeBatch",
    () =>
      Effect.gen(function* () {
        const ledgerA = yield* openProfileLedger(":memory:");
        const ledgerP = yield* openProfileLedger(":memory:");
        const alice = generateMemberKeys();
        const zoe = generateMemberKeys();
        const target = generateMemberKeys();
        const fake = generateMemberKeys();

        for (const [ledger, memberId, replicaId] of [
          [ledgerA, mid("alice"), rid("rep-alice")] as const,
          [ledgerP, mid("peer"), rid("rep-peer")] as const,
        ]) {
          yield* ledger.initializeProfile({
            profileId: pid("prof-sec-suite"),
            founderMemberId: mid("alice"),
            memberId,
            replicaId,
            wallNowMs: T0,
          });
        }
        const peer = generateMemberKeys();

        const initAdmits = yield* ledgerA.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("alice"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("alice"),
                environmentId: eid("env-alice"),
                signPubKeyB64: alice.signPubB64,
                encPubKeyB64: alice.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("peer"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("peer"),
                environmentId: eid("env-peer"),
                signPubKeyB64: peer.signPubB64,
                encPubKeyB64: peer.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("zoe"), mid("alice")),
              value: encodeMemberAdmitValue({
                memberId: mid("zoe"),
                environmentId: eid("env-zoe"),
                signPubKeyB64: zoe.signPubB64,
                encPubKeyB64: zoe.encPubB64,
                admittedBy: mid("alice"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          wallNowMs: T0,
          signPrivDer: alice.signPrivDer,
        });
        yield* ledgerP.mergeBatch(initAdmits, { wallNowMs: T0 });

        // Blocker #10: content-equality no-op authoring skips minting a new HLC/originSeq.
        const firstSave = yield* ledgerA.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"nord"'),
          wallNowMs: T0 + 100,
          signPrivDer: alice.signPrivDer,
        });
        const profileAfterFirst = (yield* ledgerA.getProfile())!;
        const secondSave = yield* ledgerA.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"nord"'),
          wallNowMs: T0 + 5000,
          signPrivDer: alice.signPrivDer,
        });
        const profileAfterSecond = (yield* ledgerA.getProfile())!;
        assert.equal(secondSave.entryId, firstSave.entryId);
        assert.equal(secondSave.hlcWall, firstSave.hlcWall);
        assert.equal(profileAfterSecond.nextOriginSeq, profileAfterFirst.nextOriginSeq);
        assert.equal(profileAfterSecond.nextFeedSeq, profileAfterFirst.nextFeedSeq);

        // forceNewHlc overrides no-op short-circuit when explicitly requested.
        const forcedSave = yield* ledgerA.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"nord"'),
          forceNewHlc: true,
          wallNowMs: T0 + 5100,
          signPrivDer: alice.signPrivDer,
        });
        assert.notEqual(forcedSave.entryId, firstSave.entryId);
        assert.equal(forcedSave.hlcWall, T0 + 5100);

        // Blocker #14: zoe ("zoe" > "alice") writes an entry, alice removes zoe and re-authors preserving HLC.
        const zoeEntry = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: "settings",
          key: "zoeSetting",
          purgeGen: 0,
          hlcWall: T0 + 6000,
          hlcCnt: 0,
          originMemberId: mid("zoe"),
          originReplicaId: rid("rep-zoe"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"important"'),
          blobHashes: [],
          signPrivDer: zoe.signPrivDer,
        });
        yield* ledgerA.mergeEntry(zoeEntry, { wallNowMs: T0 + 6000 });
        yield* ledgerP.mergeEntry(zoeEntry, { wallNowMs: T0 + 6000 });

        // Blocker #7 setup: zoe publishes a poisoned admit for "target" with fake keys before being removed.
        const fakeAdmitTarget = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("target"), mid("zoe")),
          purgeGen: 0,
          hlcWall: T0 + 6100,
          hlcCnt: 0,
          originMemberId: mid("zoe"),
          originReplicaId: rid("rep-zoe"),
          originSeq: 2,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberAdmitValue({
            memberId: mid("target"),
            environmentId: eid("env-fake"),
            signPubKeyB64: fake.signPubB64,
            encPubKeyB64: fake.encPubB64,
            admittedBy: mid("zoe"),
            admittedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: zoe.signPrivDer,
        });
        yield* ledgerA.mergeEntry(fakeAdmitTarget, { wallNowMs: T0 + 6100 });

        const removeZoe = yield* ledgerA.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(mid("zoe"), mid("alice")),
          value: encodeMemberRemovedValue({
            removedBy: mid("alice"),
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 6200,
          signPrivDer: alice.signPrivDer,
        });
        const reauthored = yield* ledgerA.reauthorEntriesOf({
          targetMemberId: mid("zoe"),
          signPrivDer: alice.signPrivDer,
        });
        assert.equal(reauthored.length, 1);

        // On peer P: merge removeZoe, then merge alice's re-authored entry BEFORE purging zoe!
        // Because zoe is removed, alice's re-authored entry MUST beat zoe's row even though "alice" < "zoe"!
        yield* ledgerP.mergeEntry(removeZoe, { wallNowMs: T0 + 6300 });
        const reauthorMerge = yield* ledgerP.mergeEntry(reauthored[0]!, { wallNowMs: T0 + 6300 });
        assert.equal(reauthorMerge.outcome, "applied");
        yield* ledgerP.purgeRemovedOriginEntries(mid("zoe"));
        const survivedOnP = yield* ledgerP.getEntry("settings", "zoeSetting");
        assert.isNotNull(survivedOnP);
        assert.equal(survivedOnP!.originMemberId, mid("alice"));

        // Suspended/unendorsed guard: unkept "target" (admitted only by removed zoe) cannot blank live entries.
        const unkeptTombstone = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: "settings",
          key: "defaultTheme",
          purgeGen: 0,
          hlcWall: T0 + 9000,
          hlcCnt: 0,
          originMemberId: mid("target"),
          originReplicaId: rid("rep-fake"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 1,
          value: null,
          blobHashes: [],
          signPrivDer: fake.signPrivDer,
        });
        const unkeptMerge = yield* ledgerA.mergeEntry(unkeptTombstone, { wallNowMs: T0 + 9000 });
        assert.equal(unkeptMerge.outcome, "ignored_removed_origin");

        // Blocker #7: active alice admits "target" with REAL keys; removed zoe's fake admit must NOT block or poison it!
        yield* ledgerA.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("target"), mid("alice")),
          value: encodeMemberAdmitValue({
            memberId: mid("target"),
            environmentId: eid("env-target"),
            signPubKeyB64: target.signPubB64,
            encPubKeyB64: target.encPubB64,
            admittedBy: mid("alice"),
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 9100,
          signPrivDer: alice.signPrivDer,
        });
        const spoofedTargetEntry = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: "settings",
          key: "spoofed",
          purgeGen: 0,
          hlcWall: T0 + 9200,
          hlcCnt: 0,
          originMemberId: mid("target"),
          originReplicaId: rid("rep-fake"),
          originSeq: 2,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"evil"'),
          blobHashes: [],
          signPrivDer: fake.signPrivDer,
        });
        const spoofRes = yield* Effect.result(
          ledgerA.mergeEntry(spoofedTargetEntry, { wallNowMs: T0 + 9200 }),
        );
        assert.equal(spoofRes._tag, "Failure");
        const realTargetEntry = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: "settings",
          key: "fromRealTarget",
          purgeGen: 0,
          hlcWall: T0 + 9200,
          hlcCnt: 0,
          originMemberId: mid("target"),
          originReplicaId: rid("rep-target"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"legit"'),
          blobHashes: [],
          signPrivDer: target.signPrivDer,
        });
        const realRes = yield* ledgerA.mergeEntry(realTargetEntry, { wallNowMs: T0 + 9200 });
        assert.equal(realRes.outcome, "applied");

        // Forward-Compat Floor: unknown ns with purgeGen > 0, newer member/* schema_ver=2, and partial-valid mergeBatch!
        const unknownPurgeEntry = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: "future-v3-ns",
          key: "opaque-item",
          purgeGen: 3,
          hlcWall: T0 + 9300,
          hlcCnt: 0,
          originMemberId: mid("target"),
          originReplicaId: rid("rep-target"),
          originSeq: 2,
          schemaVer: 2,
          deleted: 0,
          value: ENCODER.encode('{"future":3}'),
          blobHashes: [],
          signPrivDer: target.signPrivDer,
        });
        const futureMemberEntry = makeSignedCustomEntry({
          profileId: pid("prof-sec-suite"),
          ns: MEMBER_NAMESPACE,
          key: "target/future_v2_cap",
          purgeGen: 0,
          hlcWall: T0 + 9301,
          hlcCnt: 0,
          originMemberId: mid("target"),
          originReplicaId: rid("rep-target"),
          originSeq: 3,
          schemaVer: KNOWN_MAX_SCHEMA_VER.member + 1,
          deleted: 0,
          value: ENCODER.encode('{"cap":"v2"}'),
          blobHashes: [],
          signPrivDer: target.signPrivDer,
        });
        const batchOutcomes = yield* ledgerA.mergeBatch(
          [spoofedTargetEntry, unknownPurgeEntry, futureMemberEntry],
          { wallNowMs: T0 + 9400 },
        );
        assert.equal(batchOutcomes[0]?.outcome, "invalid");
        assert.equal(batchOutcomes[1]?.outcome, "applied");
        assert.equal(batchOutcomes[2]?.outcome, "applied");
        assert.isNotNull(yield* ledgerA.getEntry("future-v3-ns", "opaque-item"));
        assert.isNotNull(yield* ledgerA.getEntry(MEMBER_NAMESPACE, "target/future_v2_cap"));

        // Blocker #20: roster cap rejects admits once MAX_PROFILE_MEMBERS is reached.
        const capLedger = yield* openProfileLedger(":memory:");
        const founderKeys = generateMemberKeys();
        yield* capLedger.initializeProfile({
          profileId: pid("prof-cap"),
          founderMemberId: mid("m0"),
          memberId: mid("m0"),
          replicaId: rid("rep-m0"),
          wallNowMs: T0,
        });
        for (let i = 0; i < MAX_PROFILE_MEMBERS; i += 1) {
          const mk = i === 0 ? founderKeys : generateMemberKeys();
          yield* capLedger.authorEntry({
            ns: MEMBER_NAMESPACE,
            key: memberAdmitKey(mid(`m${i}`), mid("m0")),
            value: encodeMemberAdmitValue({
              memberId: mid(`m${i}`),
              environmentId: eid(`env-m${i}`),
              signPubKeyB64: mk.signPubB64,
              encPubKeyB64: mk.encPubB64,
              admittedBy: mid("m0"),
              admittedAt: ISO_T0,
            }),
            wallNowMs: T0 + i,
            signPrivDer: founderKeys.signPrivDer,
          });
        }
        const overflowKeys = generateMemberKeys();
        const overflowRes = yield* Effect.result(
          capLedger.authorEntry({
            ns: MEMBER_NAMESPACE,
            key: memberAdmitKey(mid("m-overflow"), mid("m0")),
            value: encodeMemberAdmitValue({
              memberId: mid("m-overflow"),
              environmentId: eid("env-overflow"),
              signPubKeyB64: overflowKeys.signPubB64,
              encPubKeyB64: overflowKeys.encPubB64,
              admittedBy: mid("m0"),
              admittedAt: ISO_T0,
            }),
            wallNowMs: T0 + 1000,
            signPrivDer: founderKeys.signPrivDer,
          }),
        );
        assert.equal(overflowRes._tag, "Failure");
        if (overflowRes._tag === "Failure") {
          assert.equal(overflowRes.failure._tag, "InvalidEnvelopeError");
          if (overflowRes.failure._tag === "InvalidEnvelopeError") {
            assert.equal(overflowRes.failure.reason, "roster_limit_exceeded");
          }
        }

        // R2 Blocker #5: removing 1 active member frees a slot for local authoring, AND concurrent remote 63->64 admits converge!
        yield* capLedger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(mid("m1"), mid("m0")),
          value: encodeMemberRemovedValue({
            removedBy: mid("m0"),
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 1100,
          signPrivDer: founderKeys.signPrivDer,
        });
        yield* capLedger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("m-overflow"), mid("m0")),
          value: encodeMemberAdmitValue({
            memberId: mid("m-overflow"),
            environmentId: eid("env-overflow"),
            signPubKeyB64: overflowKeys.signPubB64,
            encPubKeyB64: overflowKeys.encPubB64,
            admittedBy: mid("m0"),
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 1200,
          signPrivDer: founderKeys.signPrivDer,
        });
        // Remote 65th active member (concurrent 63->64 admit from another replica) MUST be accepted on merge!
        const concurrentKeys = generateMemberKeys();
        const remoteAdmit65 = makeSignedCustomEntry({
          profileId: pid("prof-cap"),
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("m-concurrent"), mid("m0")),
          purgeGen: 0,
          hlcWall: T0 + 1300,
          hlcCnt: 0,
          originMemberId: mid("m0"),
          originReplicaId: rid("rep-m0-peer"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberAdmitValue({
            memberId: mid("m-concurrent"),
            environmentId: eid("env-concurrent"),
            signPubKeyB64: concurrentKeys.signPubB64,
            encPubKeyB64: concurrentKeys.encPubB64,
            admittedBy: mid("m0"),
            admittedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: founderKeys.signPrivDer,
        });
        const remote65Merge = yield* capLedger.mergeEntry(remoteAdmit65, { wallNowMs: T0 + 1300 });
        assert.equal(remote65Merge.outcome, "applied");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "R2 Blockers #1, #3, #4, #5, #8: equivocation tiebreak, identity-only admit idempotency, atomic removal, projection hashes, no member withdrawals, and BFS depth conflict rejection",
    () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-r2-ledger-"));
        const dbPath = NodePath.join(tmpDir, "profile.sqlite");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
        );

        const ledger1 = yield* openProfileLedger(dbPath);
        const ledger2 = yield* openProfileLedger(":memory:");
        const founder = generateMemberKeys();
        const mallory = generateMemberKeys();
        const bob = generateMemberKeys();
        const childKept = generateMemberKeys();
        const childUnkept = generateMemberKeys();
        const spoof = generateMemberKeys();
        const profileId = pid("prof-r2-suite");

        // Verify renamed member-scoped SQLite indexes exist on disk.
        const inspectDb = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const indexes = inspectDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all()
            .map((row) => String(row.name));
          assert.isTrue(indexes.includes("idx_entries_member_replica_seq_v2"));
          assert.isTrue(indexes.includes("idx_withdrawals_member_replica_v2"));
          assert.isFalse(indexes.includes("idx_entries_origin_seq"));
          assert.isFalse(indexes.includes("idx_withdrawals_replica"));
        } finally {
          inspectDb.close();
        }

        for (const [ledger, replica] of [
          [ledger1, rid("rep-f1")],
          [ledger2, rid("rep-f2")],
        ] as const) {
          yield* ledger.initializeProfile({
            profileId,
            founderMemberId: mid("F"),
            memberId: mid("F"),
            replicaId: replica,
            wallNowMs: T0,
          });
        }

        const admitF = yield* ledger1.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("F"), mid("F")),
          value: encodeMemberAdmitValue({
            memberId: mid("F"),
            environmentId: eid("env-F"),
            signPubKeyB64: founder.signPubB64,
            encPubKeyB64: founder.encPubB64,
            admittedBy: mid("F"),
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 1,
          signPrivDer: founder.signPrivDer,
        });
        const admitMallory = yield* ledger1.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Mallory"), mid("F")),
          value: encodeMemberAdmitValue({
            memberId: mid("Mallory"),
            environmentId: eid("env-Mallory"),
            signPubKeyB64: mallory.signPubB64,
            encPubKeyB64: mallory.encPubB64,
            admittedBy: mid("F"),
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 2,
          signPrivDer: founder.signPrivDer,
        });
        yield* ledger2.mergeBatch([admitF, admitMallory], { wallNowMs: T0 + 5 });

        // R2 Blocker #4: re-authoring an admit edge with identical identity & a fresh admittedAt is a no-op!
        const seqBeforeReendorse = (yield* ledger1.getProfile())!.nextOriginSeq;
        const reendorsed = yield* ledger1.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Mallory"), mid("F")),
          value: encodeMemberAdmitValue({
            memberId: mid("Mallory"),
            environmentId: eid("env-Mallory"),
            signPubKeyB64: mallory.signPubB64,
            encPubKeyB64: mallory.encPubB64,
            admittedBy: mid("F"),
            admittedAt: "2026-10-16T00:00:00.000Z" as IsoDateTime,
          }),
          wallNowMs: T0 + 10,
          signPrivDer: founder.signPrivDer,
        });
        assert.equal(reendorsed.entryId, admitMallory.entryId);
        assert.equal((yield* ledger1.getProfile())!.nextOriginSeq, seqBeforeReendorse);

        // R2 Blocker #4: same-key equivocation on member/<t>/removed/<r> resolves by lowest entryId in BOTH orders and raises attention!
        const eqRemA = makeSignedCustomEntry({
          profileId,
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(mid("Mallory"), mid("Mallory")),
          purgeGen: 0,
          hlcWall: T0 + 100,
          hlcCnt: 0,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m-1"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberRemovedValue({
            removedBy: mid("Mallory"),
            keepAdmitted: [],
            reason: "reason-a",
            removedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const eqRemB = makeSignedCustomEntry({
          profileId,
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(mid("Mallory"), mid("Mallory")),
          purgeGen: 0,
          hlcWall: T0 + 200,
          hlcCnt: 0,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m-2"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberRemovedValue({
            removedBy: mid("Mallory"),
            keepAdmitted: [mid("F")],
            reason: "reason-b",
            removedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const expectedLowestId = eqRemA.entryId < eqRemB.entryId ? eqRemA.entryId : eqRemB.entryId;

        const eqPeer1 = yield* openProfileLedger(":memory:");
        const eqPeer2 = yield* openProfileLedger(":memory:");
        for (const p of [eqPeer1, eqPeer2]) {
          yield* p.initializeProfile({
            profileId,
            founderMemberId: mid("F"),
            memberId: mid("F"),
            replicaId: rid("rep-eq"),
            wallNowMs: T0,
          });
          yield* p.mergeBatch([admitF, admitMallory], { wallNowMs: T0 + 5 });
        }
        yield* eqPeer1.mergeEntry(eqRemA, { wallNowMs: T0 + 210 });
        const eq1Second = yield* eqPeer1.mergeEntry(eqRemB, { wallNowMs: T0 + 220 });
        yield* eqPeer2.mergeEntry(eqRemB, { wallNowMs: T0 + 210 });
        const eq2Second = yield* eqPeer2.mergeEntry(eqRemA, { wallNowMs: T0 + 220 });

        assert.equal(
          (yield* eqPeer1.getEntry(
            MEMBER_NAMESPACE,
            memberRemovedKey(mid("Mallory"), mid("Mallory")),
          ))!.entryId,
          expectedLowestId,
        );
        assert.equal(
          (yield* eqPeer2.getEntry(
            MEMBER_NAMESPACE,
            memberRemovedKey(mid("Mallory"), mid("Mallory")),
          ))!.entryId,
          expectedLowestId,
        );
        assert.deepEqual(
          yield* eqPeer1.computeNamespaceDigests(),
          yield* eqPeer2.computeNamespaceDigests(),
        );
        if (eq1Second.outcome === "applied" || eq1Second.outcome === "lost") {
          assert.isTrue(eq1Second.duplicateReplicaDetected);
        }
        if (eq2Second.outcome === "applied" || eq2Second.outcome === "lost") {
          assert.isTrue(eq2Second.duplicateReplicaDetected);
        }
        const eqAlerts1 = yield* eqPeer1.listAttention("duplicate_replica");
        const eqAlerts2 = yield* eqPeer2.listAttention("duplicate_replica");
        assert.isTrue(eqAlerts1.some((a) => a.detailJson.includes("member_edge_equivocation")));
        assert.isTrue(eqAlerts2.some((a) => a.detailJson.includes("member_edge_equivocation")));

        // R2 Blocker #8: Mallory HLC=0 spoof for Bob is rejected after Founder admits Bob; if Mallory arrives first, Founder still overrides!
        const founderAdmitBob = yield* ledger1.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Bob"), mid("F")),
          value: encodeMemberAdmitValue({
            memberId: mid("Bob"),
            environmentId: eid("env-Bob"),
            signPubKeyB64: bob.signPubB64,
            encPubKeyB64: bob.encPubB64,
            admittedBy: mid("F"),
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 300,
          signPrivDer: founder.signPrivDer,
        });
        const mallorySpoofBob = makeSignedCustomEntry({
          profileId,
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("Bob"), mid("Mallory")),
          purgeGen: 0,
          hlcWall: 0,
          hlcCnt: 0,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberAdmitValue({
            memberId: mid("Bob"),
            environmentId: eid("env-spoof"),
            signPubKeyB64: spoof.signPubB64,
            encPubKeyB64: spoof.encPubB64,
            admittedBy: mid("Mallory"),
            admittedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        // On ledger1 (Founder admitted Bob first): Mallory's conflicting admit is rejected with member_identity_mismatch!
        const spoofRejected = yield* Effect.result(
          ledger1.mergeEntry(mallorySpoofBob, { wallNowMs: T0 + 310 }),
        );
        assert.equal(spoofRejected._tag, "Failure");
        if (
          spoofRejected._tag === "Failure" &&
          spoofRejected.failure._tag === "InvalidEnvelopeError"
        ) {
          assert.equal(spoofRejected.failure.reason, "member_identity_mismatch");
        }
        // On ledger2 (Mallory's spoof arrives FIRST): Founder's admit is STILL accepted and overrides Mallory by BFS depth!
        const spoofFirst = yield* ledger2.mergeEntry(mallorySpoofBob, { wallNowMs: T0 + 310 });
        assert.equal(spoofFirst.outcome, "applied");
        const founderOverride = yield* ledger2.mergeEntry(founderAdmitBob, { wallNowMs: T0 + 320 });
        assert.equal(founderOverride.outcome, "applied");
        const roster2 = resolveRoster(yield* ledger2.listEntries(MEMBER_NAMESPACE), mid("F"));
        assert.equal(roster2.identities.get(mid("Bob"))?.signPubKeyB64, bob.signPubB64);

        // R2 Blocker #5: member/* entries can NEVER be withdrawn or hidden from digests/manifests.
        const memberSeqBeforeWithdraw = admitF.originSeq;
        const settingToWithdraw = yield* ledger1.authorEntry({
          ns: "settings",
          key: "skewed",
          value: ENCODER.encode('"future"'),
          wallNowMs: T0 + 10 * 60 * 60 * 1000,
          signPrivDer: founder.signPrivDer,
        });
        const w = yield* ledger1.authorWithdrawWithReplacements({
          seqFrom: memberSeqBeforeWithdraw,
          seqTo: settingToWithdraw.originSeq,
          wallNowMs: T0 + 400,
          measuredSkewMs: 10 * 60 * 60 * 1000,
          signPrivDer: founder.signPrivDer,
        });
        assert.isFalse(w.replacements.some((r) => r.ns === MEMBER_NAMESPACE));
        assert.isNotNull(
          yield* ledger1.getEntry(MEMBER_NAMESPACE, memberAdmitKey(mid("F"), mid("F"))),
        );
        const memberManifest = yield* ledger1.listManifest(MEMBER_NAMESPACE);
        assert.isTrue(memberManifest.some((m) => m.key === memberAdmitKey(mid("F"), mid("F"))));

        // Incoming withdrawal containing a member/* replacement is explicitly rejected.
        const forgedMemberWithdraw = signWithdraw(
          {
            profileId,
            originMemberId: mid("F"),
            originReplicaId: rid("rep-f1"),
            seqFrom: 1,
            seqTo: 1,
            replacementEntryIds: [admitF.entryId],
          },
          founder.signPrivDer,
        );
        const badW: SignedWithdrawal = {
          withdrawId: forgedMemberWithdraw.withdrawId,
          profileId,
          originMemberId: mid("F"),
          originReplicaId: rid("rep-f1"),
          seqFrom: 1,
          seqTo: 1,
          replacements: [admitF],
          sig: forgedMemberWithdraw.sig,
        };
        const badWRes = yield* Effect.result(
          ledger2.applyWithdrawWithReplacements(badW, { wallNowMs: T0 + 450 }),
        );
        assert.equal(badWRes._tag, "Failure");
        if (badWRes._tag === "Failure" && badWRes.failure._tag === "InvalidEnvelopeError") {
          assert.equal(badWRes.failure.reason, "member_withdrawal_forbidden");
        }

        // R2 Blocker #3: removeMemberAtomic keeps kept child idempotently, re-authors live + tombstone entries preserving HLC, and purges unkept child in ONE tx!
        const admitChildKeptByMallory = makeSignedCustomEntry({
          profileId,
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("ChildKept"), mid("Mallory")),
          purgeGen: 0,
          hlcWall: T0 + 500,
          hlcCnt: 0,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m"),
          originSeq: 2,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberAdmitValue({
            memberId: mid("ChildKept"),
            environmentId: eid("env-kept"),
            signPubKeyB64: childKept.signPubB64,
            encPubKeyB64: childKept.encPubB64,
            admittedBy: mid("Mallory"),
            admittedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const admitChildUnkeptByMallory = makeSignedCustomEntry({
          profileId,
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(mid("ChildUnkept"), mid("Mallory")),
          purgeGen: 0,
          hlcWall: T0 + 501,
          hlcCnt: 0,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m"),
          originSeq: 3,
          schemaVer: 1,
          deleted: 0,
          value: encodeMemberAdmitValue({
            memberId: mid("ChildUnkept"),
            environmentId: eid("env-unkept"),
            signPubKeyB64: childUnkept.signPubB64,
            encPubKeyB64: childUnkept.encPubB64,
            admittedBy: mid("Mallory"),
            admittedAt: ISO_T0,
          }),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const malloryLive = makeSignedCustomEntry({
          profileId,
          ns: "settings",
          key: "malloryLive",
          purgeGen: 0,
          hlcWall: T0 + 510,
          hlcCnt: 2,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m"),
          originSeq: 4,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"keep-me"'),
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const malloryTombstone = makeSignedCustomEntry({
          profileId,
          ns: "settings",
          key: "malloryDeleted",
          purgeGen: 0,
          hlcWall: T0 + 511,
          hlcCnt: 3,
          originMemberId: mid("Mallory"),
          originReplicaId: rid("rep-m"),
          originSeq: 5,
          schemaVer: 1,
          deleted: 1,
          value: null,
          blobHashes: [],
          signPrivDer: mallory.signPrivDer,
        });
        const unkeptEntry = makeSignedCustomEntry({
          profileId,
          ns: "settings",
          key: "fromUnkeptChild",
          purgeGen: 0,
          hlcWall: T0 + 520,
          hlcCnt: 0,
          originMemberId: mid("ChildUnkept"),
          originReplicaId: rid("rep-u"),
          originSeq: 1,
          schemaVer: 1,
          deleted: 0,
          value: ENCODER.encode('"drop-me"'),
          blobHashes: [],
          signPrivDer: childUnkept.signPrivDer,
        });
        yield* ledger1.mergeBatch(
          [
            admitChildKeptByMallory,
            admitChildUnkeptByMallory,
            malloryLive,
            malloryTombstone,
            unkeptEntry,
          ],
          { wallNowMs: T0 + 530 },
        );

        const atomicRes = yield* ledger1.removeMemberAtomic({
          targetMemberId: mid("Mallory"),
          removerMemberId: mid("F"),
          keepAdmitted: [mid("ChildKept")],
          keepAdmitItems: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("ChildKept"), mid("F")),
              value: encodeMemberAdmitValue({
                memberId: mid("ChildKept"),
                environmentId: eid("env-kept"),
                signPubKeyB64: childKept.signPubB64,
                encPubKeyB64: childKept.encPubB64,
                admittedBy: mid("F"),
                admittedAt: ISO_T0,
              }),
            },
          ],
          reason: "compromised",
          wallNowMs: T0 + 600,
          removedAt: ISO_T0,
          signPrivDer: founder.signPrivDer,
        });
        assert.equal(atomicRes.authoredEntries.length, 2);
        assert.equal(atomicRes.reauthored.length, 2);
        assert.deepEqual(atomicRes.unkeptChildren, [mid("ChildUnkept")]);
        assert.equal(atomicRes.purgedEntries, 1);

        const keptLive = (yield* ledger1.getEntry("settings", "malloryLive"))!;
        assert.equal(keptLive.originMemberId, mid("F"));
        assert.equal(keptLive.hlcWall, malloryLive.hlcWall);
        assert.equal(keptLive.hlcCnt, malloryLive.hlcCnt);
        const keptTomb = (yield* ledger1.getEntry("settings", "malloryDeleted"))!;
        assert.equal(keptTomb.originMemberId, mid("F"));
        assert.equal(keptTomb.deleted, 1);
        assert.equal(keptTomb.hlcWall, malloryTombstone.hlcWall);
        assert.equal(keptTomb.hlcCnt, malloryTombstone.hlcCnt);
        assert.isNull(yield* ledger1.getEntry("settings", "fromUnkeptChild"));

        // R2 Blocker #1: applied_projection_hashes CRUD + cleared on startCleanEpoch.
        yield* ledger1.setAppliedProjectionHash({
          ns: "settings",
          key: "defaultTheme",
          entryId: "e-1",
          contentHash: "h-1",
        });
        yield* ledger1.setAppliedProjectionHash({
          ns: "theme",
          key: "nord",
          entryId: "e-2",
          contentHash: "h-2",
        });
        assert.deepEqual(yield* ledger1.listAppliedProjectionHashes(), [
          { ns: "settings", key: "defaultTheme", entryId: "e-1", contentHash: "h-1" },
          { ns: "theme", key: "nord", entryId: "e-2", contentHash: "h-2" },
        ]);
        yield* ledger1.deleteAppliedProjectionHash("theme", "nord");
        assert.equal((yield* ledger1.listAppliedProjectionHashes()).length, 1);
        yield* ledger1.startCleanEpoch({
          newProfileId: pid("prof-r2-epoch-2"),
          newReplicaId: rid("rep-f-epoch-2"),
          founderMemberId: mid("F"),
          memberId: mid("F"),
          wallNowMs: T0 + 1000,
          signPrivDer: founder.signPrivDer,
          activeMemberEntries: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("F"), mid("F")),
              value: encodeMemberAdmitValue({
                memberId: mid("F"),
                environmentId: eid("env-F"),
                signPubKeyB64: founder.signPubB64,
                encPubKeyB64: founder.encPubB64,
                admittedBy: mid("F"),
                admittedAt: ISO_T0,
              }),
            },
          ],
        });
        assert.deepEqual(yield* ledger1.listAppliedProjectionHashes(), []);
        yield* ledger1.setAppliedProjectionHash({
          ns: "settings",
          key: "k",
          entryId: "e-3",
          contentHash: "h-3",
        });
        yield* ledger1.clearAppliedProjectionHashes();
        assert.deepEqual(yield* ledger1.listAppliedProjectionHashes(), []);
      }).pipe(Effect.scoped),
  );
});
