import { assert, describe, expect, it } from "@effect/vitest";
import type {
  EnvironmentId,
  IsoDateTime,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import { exportProfileBackup, importProfileBackup } from "./ProfileBackup.ts";
import {
  PROFILE_BACKUP_MAGIC,
  encryptProfileBackup,
  generateMemberKeys,
  sha256Hex,
} from "./ProfileCrypto.ts";
import { openProfileLedger } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  PROFILE_MIN_PROTOCOL_KEY,
  PROFILE_NAMESPACE,
  encodeMemberAdmitValue,
  encodeMemberSelfValue,
  memberAdmitKey,
  memberSelfKey,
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

describe("ProfileBackup", () => {
  it.effect(
    "exports live winners and blobs, imports into a new profileId, and drops tombstones, old members, and approvals",
    () =>
      Effect.gen(function* () {
        const sourceLedger = yield* openProfileLedger(":memory:");
        const sourceKeys = generateMemberKeys();
        const oldPeerKeys = generateMemberKeys();

        yield* sourceLedger.initializeProfile({
          profileId: pid("prof-original"),
          founderMemberId: mid("member-a"),
          memberId: mid("member-a"),
          replicaId: rid("rep-a1"),
          wallNowMs: T0,
        });

        const skillBlob = ENCODER.encode("#!/bin/sh\necho synced-skill\n");
        const orphanBlob = ENCODER.encode("orphan-unreferenced-blob");
        const { hash: skillHash } = yield* sourceLedger.putBlob(skillBlob, T0);
        const { hash: orphanHash } = yield* sourceLedger.putBlob(orphanBlob, T0);

        yield* sourceLedger.authorBatch({
          items: [
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("member-a"), mid("member-a")),
              value: encodeMemberAdmitValue({
                memberId: mid("member-a"),
                environmentId: eid("env-a"),
                signPubKeyB64: sourceKeys.signPubB64,
                encPubKeyB64: sourceKeys.encPubB64,
                admittedBy: mid("member-a"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberAdmitKey(mid("member-b"), mid("member-a")),
              value: encodeMemberAdmitValue({
                memberId: mid("member-b"),
                environmentId: eid("env-b"),
                signPubKeyB64: oldPeerKeys.signPubB64,
                encPubKeyB64: oldPeerKeys.encPubB64,
                admittedBy: mid("member-a"),
                admittedAt: ISO_T0,
              }),
            },
            {
              ns: MEMBER_NAMESPACE,
              key: memberSelfKey(mid("member-a")),
              value: encodeMemberSelfValue({
                label: "Mac Mini",
                platform: { os: "darwin", arch: "arm64" },
                alwaysOn: true,
                origins: ["https://mac-mini.ts.net"],
              }),
            },
            {
              ns: PROFILE_NAMESPACE,
              key: PROFILE_MIN_PROTOCOL_KEY,
              value: ENCODER.encode("1"),
            },
            {
              ns: "settings",
              key: "defaultTheme",
              value: ENCODER.encode('"nord"'),
            },
            {
              ns: "skill",
              key: "unslop",
              value: ENCODER.encode(JSON.stringify({ slug: "unslop", files: ["SKILL.md"] })),
              blobHashes: [skillHash],
            },
            {
              ns: "memory",
              key: "global/deleted-note",
              value: null,
              deleted: 1,
            },
            {
              ns: "memory",
              key: "global/purged-secret",
              value: null,
              deleted: 2,
              incrementPurgeGen: true,
            },
          ],
          wallNowMs: T0 + 10,
          signPrivDer: sourceKeys.signPrivDer,
        });

        // Local approval on the source machine must never leak into the backup or destination ledger.
        yield* sourceLedger.putApproval({
          ns: "skill",
          key: "unslop",
          execHash: sha256Hex("approved-exec-hash"),
          snapshot: ENCODER.encode('{"slug":"unslop"}'),
          approvedAt: ISO_T0,
        });

        const exported = yield* exportProfileBackup(sourceLedger, "correct-horse-battery-staple", {
          nowMs: T0 + 100,
          profileName: "Work Fleet",
        });

        assert.equal(exported.entryCount, 2);
        assert.equal(exported.blobCount, 1);
        assert.equal(
          Buffer.from(exported.bytes.subarray(0, 8)).toString("ascii"),
          PROFILE_BACKUP_MAGIC,
        );

        const targetLedger = yield* openProfileLedger(":memory:");
        const targetKeys = generateMemberKeys();

        const imported = yield* importProfileBackup(
          targetLedger,
          targetKeys,
          eid("env-recovered"),
          "Recovered MacBook",
          { os: "darwin", arch: "arm64" },
          exported.bytes,
          "correct-horse-battery-staple",
          { nowMs: T0 + 500 },
        );

        assert.notEqual(imported.profile.profileId, pid("prof-original"));
        assert.equal(imported.importedEntryCount, 2);
        assert.equal(imported.importedBlobCount, 1);
        assert.equal(imported.profileName, "Work Fleet");

        // Re-authored live winners are owned by the importer under the new profileId.
        const themeEntry = yield* targetLedger.getEntry("settings", "defaultTheme");
        assert.isNotNull(themeEntry);
        assert.equal(themeEntry!.profileId, imported.profile.profileId);
        assert.equal(themeEntry!.originMemberId, imported.profile.memberId);
        assert.equal(DECODER.decode(themeEntry!.value!), '"nord"');

        const skillEntry = yield* targetLedger.getEntry("skill", "unslop");
        assert.isNotNull(skillEntry);
        assert.deepEqual(skillEntry!.blobHashes, [skillHash]);

        const restoredBlob = yield* targetLedger.getBlob(skillHash);
        assert.isNotNull(restoredBlob);
        assert.equal(DECODER.decode(restoredBlob!), DECODER.decode(skillBlob));
        assert.isNull(yield* targetLedger.getBlob(orphanHash));

        // Tombstones, purged notes, old members, and approvals are all absent.
        assert.isNull(yield* targetLedger.getEntry("memory", "global/deleted-note"));
        assert.isNull(yield* targetLedger.getEntry("memory", "global/purged-secret"));
        assert.equal(yield* targetLedger.countTombstones(), 0);
        assert.equal((yield* targetLedger.listApprovals()).length, 0);

        const memberEntries = yield* targetLedger.listEntries(MEMBER_NAMESPACE);
        const roster = resolveRoster(memberEntries, imported.profile.founderMemberId);
        expect([...roster.activeMembers]).toEqual([imported.profile.memberId]);
        assert.equal(roster.everAdmitted.has(mid("member-a")), false);
        assert.equal(roster.everAdmitted.has(mid("member-b")), false);
      }).pipe(Effect.scoped),
  );

  it.effect("rejects wrong passphrase and tampered ONIPROF1 header AAD", () =>
    Effect.gen(function* () {
      const sourceLedger = yield* openProfileLedger(":memory:");
      const sourceKeys = generateMemberKeys();

      yield* sourceLedger.initializeProfile({
        profileId: pid("prof-sec"),
        founderMemberId: mid("member-a"),
        memberId: mid("member-a"),
        replicaId: rid("rep-a1"),
        wallNowMs: T0,
      });
      yield* sourceLedger.authorEntry({
        ns: "settings",
        key: "defaultTheme",
        value: ENCODER.encode('"solarized"'),
        wallNowMs: T0 + 1,
        signPrivDer: sourceKeys.signPrivDer,
      });

      const exported = yield* exportProfileBackup(sourceLedger, "secret-passphrase", {
        nowMs: T0 + 10,
      });

      const targetLedger = yield* openProfileLedger(":memory:");
      const targetKeys = generateMemberKeys();

      const wrongPass = yield* Effect.result(
        importProfileBackup(
          targetLedger,
          targetKeys,
          eid("env-target"),
          "Target",
          { os: "linux", arch: "x64" },
          exported.bytes,
          "wrong-passphrase",
          { nowMs: T0 + 20 },
        ),
      );
      assert.equal(wrongPass._tag, "Failure");
      if (wrongPass._tag === "Failure") {
        assert.equal(wrongPass.failure._tag, "ProfileBackupError");
        assert.equal(wrongPass.failure.reason, "invalid_passphrase");
      }

      // Flip a bit in the createdAtMs header field (byte 25) bound into GCM AAD.
      const tamperedHeader = Uint8Array.from(exported.bytes);
      tamperedHeader[25] = (tamperedHeader[25] ?? 0) ^ 0x01;
      const tamperedRes = yield* Effect.result(
        importProfileBackup(
          targetLedger,
          targetKeys,
          eid("env-target"),
          "Target",
          { os: "linux", arch: "x64" },
          tamperedHeader,
          "secret-passphrase",
          { nowMs: T0 + 30 },
        ),
      );
      assert.equal(tamperedRes._tag, "Failure");
      if (tamperedRes._tag === "Failure") {
        assert.equal(tamperedRes.failure._tag, "ProfileBackupError");
        assert.equal(tamperedRes.failure.reason, "invalid_passphrase");
      }

      // Target ledger remains completely uninitialized after failed imports.
      assert.isNull(yield* targetLedger.getProfile());
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails export when a referenced blob is missing, normalizes passphrases via NFKC, and rolls back failed imports atomically",
    () =>
      Effect.gen(function* () {
        // 1. Export must fail explicitly if an entry references a missing blob (never silently drop).
        const missingBlobLedger = yield* openProfileLedger(":memory:");
        const srcKeys = generateMemberKeys();
        yield* missingBlobLedger.initializeProfile({
          profileId: pid("prof-missing-blob"),
          founderMemberId: mid("member-a"),
          memberId: mid("member-a"),
          replicaId: rid("rep-a1"),
          wallNowMs: T0,
        });
        yield* missingBlobLedger.authorEntry({
          ns: "skill",
          key: "missing-blob-skill",
          value: ENCODER.encode('{"slug":"missing-blob-skill"}'),
          blobHashes: [sha256Hex("never-stored-blob")],
          wallNowMs: T0 + 1,
          signPrivDer: srcKeys.signPrivDer,
        });
        const exportMissingRes = yield* Effect.result(
          exportProfileBackup(missingBlobLedger, "valid-pass", { nowMs: T0 + 2 }),
        );
        assert.equal(exportMissingRes._tag, "Failure");
        if (exportMissingRes._tag === "Failure") {
          assert.equal(exportMissingRes.failure.reason, "integrity_error");
        }

        // 2. NFKC passphrase normalization: NFC export decrypts cleanly with NFD passphrase.
        const nfkcSrc = yield* openProfileLedger(":memory:");
        yield* nfkcSrc.initializeProfile({
          profileId: pid("prof-nfkc"),
          founderMemberId: mid("member-a"),
          memberId: mid("member-a"),
          replicaId: rid("rep-a1"),
          wallNowMs: T0,
        });
        yield* nfkcSrc.authorEntry({
          ns: "settings",
          key: "defaultTheme",
          value: ENCODER.encode('"dracula"'),
          wallNowMs: T0 + 1,
          signPrivDer: srcKeys.signPrivDer,
        });
        const exportedNfkc = yield* exportProfileBackup(nfkcSrc, "caf\u00e9-passphrase", {
          nowMs: T0 + 10,
        });

        const nfkcTarget = yield* openProfileLedger(":memory:");
        const dstKeys = generateMemberKeys();
        const importedNfkc = yield* importProfileBackup(
          nfkcTarget,
          dstKeys,
          eid("env-dst"),
          "DST",
          { os: "darwin", arch: "arm64" },
          exportedNfkc.bytes,
          "cafe\u0301-passphrase",
          { nowMs: T0 + 20 },
        );
        assert.equal(importedNfkc.importedEntryCount, 1);
        assert.equal(
          DECODER.decode((yield* nfkcTarget.getEntry("settings", "defaultTheme"))!.value!),
          '"dracula"',
        );

        // 3. Atomic import rollback: failure during re-authoring leaves prior profile, entries, and approvals untouched.
        yield* nfkcTarget.putApproval({
          ns: "skill",
          key: "keep-me",
          execHash: sha256Hex("keep-exec"),
          snapshot: ENCODER.encode('{"slug":"keep-me"}'),
          approvedAt: ISO_T0,
        });
        const priorProfileId = (yield* nfkcTarget.getProfile())!.profileId;
        const badKeys = {
          ...dstKeys,
          signPrivDer: new Uint8Array([1, 2, 3]),
        };
        const failedAtomic = yield* Effect.result(
          importProfileBackup(
            nfkcTarget,
            badKeys,
            eid("env-dst"),
            "DST",
            { os: "darwin", arch: "arm64" },
            exportedNfkc.bytes,
            "cafe\u0301-passphrase",
            { nowMs: T0 + 30 },
          ),
        );
        assert.equal(failedAtomic._tag, "Failure");
        if (failedAtomic._tag === "Failure") {
          assert.equal(failedAtomic.failure.reason, "ledger_failed");
        }
        assert.equal((yield* nfkcTarget.getProfile())!.profileId, priorProfileId);
        assert.equal(
          DECODER.decode((yield* nfkcTarget.getEntry("settings", "defaultTheme"))!.value!),
          '"dracula"',
        );
        assert.equal((yield* nfkcTarget.listApprovals()).length, 1);

        // 4. Malformed base64 inside encrypted backup archive fails with typed invalid_format (no RangeError defect).
        const badArchive = yield* encryptProfileBackup({
          plaintext: ENCODER.encode(
            JSON.stringify({
              formatVersion: 1,
              exportedAtMs: T0,
              entries: [
                {
                  ns: "settings",
                  key: "bad",
                  schemaVer: 1,
                  valueB64: "not!!valid@@base64",
                  blobHashes: [],
                },
              ],
              blobs: [],
            }),
          ),
          passphrase: "test-pass",
          createdAtMs: T0,
        });
        const badB64Import = yield* Effect.result(
          importProfileBackup(
            nfkcTarget,
            dstKeys,
            eid("env-dst"),
            "DST",
            { os: "darwin", arch: "arm64" },
            badArchive,
            "test-pass",
            { nowMs: T0 + 40 },
          ),
        );
        assert.equal(badB64Import._tag, "Failure");
        if (badB64Import._tag === "Failure") {
          assert.equal(badB64Import.failure.reason, "invalid_format");
        }
      }).pipe(Effect.scoped),
  );
});
