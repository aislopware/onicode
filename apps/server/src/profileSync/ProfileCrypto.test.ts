// oxlint-disable effecttsgo/node-builtin-import -- Tests verify real Node crypto outputs alongside ProfileCrypto helpers.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import { PROFILE_SYNC_ENVELOPE_VERSION } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PROFILE_BACKUP_DEFAULT_SCRYPT_N,
  PROFILE_BACKUP_DEFAULT_SCRYPT_P,
  PROFILE_BACKUP_DEFAULT_SCRYPT_R,
  PROFILE_BACKUP_MAGIC,
  PROFILE_ENC_SK_SECRET_NAME,
  PROFILE_SIGN_SK_SECRET_NAME,
  ProfileCrypto,
  canonicalizeJson,
  computeContentHash,
  computeEntryId,
  computeRelayHeadDigest,
  computeRelayWrapDigest,
  computeRosterHash,
  computeWithdrawId,
  concatBytes,
  createSigmaSessionFramer,
  decryptProfileBackup,
  decryptRelayBlob,
  decryptRelayObject,
  deriveMemberKeysFromPrivateDer,
  deriveRelayObjectKey,
  deriveSigmaSessionKeys,
  encryptProfileBackup,
  encryptRelayBlob,
  encryptRelayObject,
  formatHlc,
  generateEphemeralX25519KeyPair,
  generateMemberKeys,
  layer as profileCryptoLayer,
  lp,
  parseRaw32PublicKey,
  sha256Hex,
  signEntry,
  signRelayHead,
  signRelayWrap,
  signSigmaTranscript,
  signWithdraw,
  tryBase64ToBytes,
  u16be,
  u32be,
  u64be,
  unwrapRelaySenderKey,
  verifyEntry,
  verifyRelayHead,
  verifyRelayWrap,
  verifySigmaTranscript,
  verifyWithdraw,
  wrapRelaySenderKey,
} from "./ProfileCrypto.ts";

const FIXED_TIME_MS = 1_760_000_000_000;
const ENCODER = new TextEncoder();

const layerProfileCryptoTest = () => {
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "oni-profile-crypto-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
  return profileCryptoLayer.pipe(
    Layer.provideMerge(secretStoreLayer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
  );
};

describe("ProfileCrypto", () => {
  it("encodes binary framing without boundary ambiguity", () => {
    expect(Array.from(u16be(0x1234))).toEqual([0x12, 0x34]);
    expect(Array.from(u32be(0x01020304))).toEqual([0x01, 0x02, 0x03, 0x04]);
    expect(Array.from(u64be(0x0102030405060708n))).toEqual([
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    ]);
    expect(Buffer.from(concatBytes(lp("ab"), lp("c"))).toString("hex")).not.toBe(
      Buffer.from(concatBytes(lp("a"), lp("bc"))).toString("hex"),
    );
    expect(formatHlc(FIXED_TIME_MS, 42)).toBe("1760000000000-0042");
    expect(canonicalizeJson({ b: 2, a: 1, c: undefined })).toBe('{"a":1,"b":2}');
  });

  it("generates and round-trips Ed25519 + X25519 member keypairs", () => {
    const keys = generateMemberKeys();
    expect(keys.signPubRaw.byteLength).toBe(32);
    expect(keys.encPubRaw.byteLength).toBe(32);
    expect(keys.signPubHex).toHaveLength(64);
    expect(keys.encPubHex).toHaveLength(64);

    const derived = deriveMemberKeysFromPrivateDer(keys.signPrivDer, keys.encPrivDer);
    expect(derived.signPubHex).toBe(keys.signPubHex);
    expect(derived.signPubB64).toBe(keys.signPubB64);
    expect(derived.encPubHex).toBe(keys.encPubHex);
    expect(derived.encPubB64).toBe(keys.encPubB64);

    expect(parseRaw32PublicKey(keys.signPubHex)).toEqual(keys.signPubRaw);
    expect(parseRaw32PublicKey(keys.signPubB64)).toEqual(keys.signPubRaw);
    expect(parseRaw32PublicKey("not-a-valid-key")).toBeNull();
    // Non-canonical base64 padding bits must return null without throwing RangeError.
    expect(parseRaw32PublicKey(`${"A".repeat(42)}B=`)).toBeNull();
    expect(tryBase64ToBytes("AB==")).toBeNull();
    expect(tryBase64ToBytes("!!!")).toBeNull();
  });

  it("signs and verifies all 5 domain-separated signature preimages and rejects cross-domain reuse", () => {
    const alice = generateMemberKeys();
    const bob = generateMemberKeys();
    const valueBytes = ENCODER.encode('{"theme":"nord"}');
    const contentHash = computeContentHash(valueBytes, 0);
    const blobA = sha256Hex("blob-a");
    const blobB = sha256Hex("blob-b");

    const entryInput = {
      envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
      profileId: "prof-1",
      ns: "settings",
      key: "defaultTheme",
      purgeGen: 0,
      hlcWall: FIXED_TIME_MS,
      hlcCnt: 1,
      originMemberId: "member-alice",
      originReplicaId: "replica-alice-1",
      originSeq: 1,
      schemaVer: 1,
      deleted: 0,
      contentHash,
      blobHashes: [blobB, blobA],
    };
    const signedEntry = signEntry(entryInput, alice.signPrivDer);
    expect(computeEntryId({ ...entryInput, blobHashes: [blobA, blobB] })).toBe(signedEntry.entryId);
    expect(verifyEntry(entryInput, signedEntry.sig, alice.signPubHex, signedEntry.entryId)).toBe(
      true,
    );
    expect(verifyEntry(entryInput, signedEntry.sig, alice.signPubB64, signedEntry.entryId)).toBe(
      true,
    );
    expect(verifyEntry(entryInput, signedEntry.sig, bob.signPubHex, signedEntry.entryId)).toBe(
      false,
    );
    expect(
      verifyEntry({ ...entryInput, profileId: "prof-2" }, signedEntry.sig, alice.signPubHex),
    ).toBe(false);

    const withdrawInput = {
      profileId: "prof-1",
      originMemberId: "member-alice",
      originReplicaId: "replica-alice-1",
      seqFrom: 1,
      seqTo: 3,
      replacementEntryIds: [signedEntry.entryId],
    };
    const signedWithdraw = signWithdraw(withdrawInput, alice.signPrivDer);
    expect(computeWithdrawId(withdrawInput)).toBe(signedWithdraw.withdrawId);
    expect(
      verifyWithdraw(
        withdrawInput,
        signedWithdraw.sig,
        alice.signPubHex,
        signedWithdraw.withdrawId,
      ),
    ).toBe(true);
    expect(
      verifyWithdraw(
        { ...withdrawInput, profileId: "prof-2" },
        signedWithdraw.sig,
        alice.signPubHex,
      ),
    ).toBe(false);
    // Cross-domain rejection: entry signature cannot verify a withdrawal.
    expect(verifyWithdraw(withdrawInput, signedEntry.sig, alice.signPubHex)).toBe(false);

    const ephI = generateEphemeralX25519KeyPair();
    const ephR = generateEphemeralX25519KeyPair();
    const sigmaResp = {
      role: "responder" as const,
      profileId: "prof-1",
      ephPubI: ephI.pubRaw,
      ephPubR: ephR.pubRaw,
      memberI: "member-alice",
      memberR: "member-bob",
      responderWallMs: FIXED_TIME_MS,
    };
    const sigmaSig = signSigmaTranscript(sigmaResp, bob.signPrivDer);
    expect(verifySigmaTranscript(sigmaResp, sigmaSig, bob.signPubHex)).toBe(true);
    expect(
      verifySigmaTranscript({ ...sigmaResp, role: "initiator" }, sigmaSig, bob.signPubHex),
    ).toBe(false);
    expect(
      verifySigmaTranscript({ ...sigmaResp, profileId: "prof-other" }, sigmaSig, bob.signPubHex),
    ).toBe(false);
    expect(
      verifySigmaTranscript(
        { ...sigmaResp, responderWallMs: FIXED_TIME_MS + 1 },
        sigmaSig,
        bob.signPubHex,
      ),
    ).toBe(false);
    expect(
      verifySigmaTranscript(
        { ...sigmaResp, initiatorWallMs: FIXED_TIME_MS },
        sigmaSig,
        bob.signPubHex,
      ),
    ).toBe(false);

    const rosterHash = computeRosterHash([
      { memberId: "member-bob", signPubKey: bob.signPubB64, encPubKey: bob.encPubB64 },
      { memberId: "member-alice", signPubKey: alice.signPubB64, encPubKey: alice.encPubB64 },
    ]);
    const skM = Uint8Array.from(NodeCrypto.randomBytes(32));
    const wrapAlice = Result.getOrThrow(
      wrapRelaySenderKey({
        skM,
        recipientEncPubKey: alice.encPubB64,
        profileId: "prof-1",
        senderMemberId: "member-alice",
        recipientMemberId: "member-alice",
        gen: 1,
      }),
    );
    const wrapBob = Result.getOrThrow(
      wrapRelaySenderKey({
        skM,
        recipientEncPubKey: bob.encPubB64,
        profileId: "prof-1",
        senderMemberId: "member-alice",
        recipientMemberId: "member-bob",
        gen: 1,
      }),
    );
    const wrapInput = {
      profileId: "prof-1",
      senderMemberId: "member-alice",
      gen: 1,
      rev: 0,
      rosterHash,
      wraps: [wrapBob, wrapAlice],
    };
    const signedWrap = signRelayWrap(wrapInput, alice.signPrivDer);
    expect(computeRelayWrapDigest({ ...wrapInput, wraps: [wrapAlice, wrapBob] })).toBe(
      signedWrap.digest,
    );
    expect(verifyRelayWrap(wrapInput, signedWrap.sig, alice.signPubHex, signedWrap.digest)).toBe(
      true,
    );
    expect(verifyRelayWrap({ ...wrapInput, rev: 1 }, signedWrap.sig, alice.signPubHex)).toBe(false);

    const headInput = {
      profileId: "prof-1",
      memberId: "member-alice",
      headSeq: 1,
      prevHeadHash: "0".repeat(64),
      originSeqHi: 42,
      keyGen: 1,
      keyRev: 0,
      objects: [
        { path: "deltas/member-alice/b.onienc", objId: "b", sha256Ct: sha256Hex("ct-b") },
        { path: "deltas/member-alice/a.onienc", objId: "a", sha256Ct: sha256Hex("ct-a") },
      ],
      peerHeads: [{ memberId: "member-bob", headSeq: 3, headHash: sha256Hex("bob-head") }],
    };
    const signedHead = signRelayHead(headInput, alice.signPrivDer);
    expect(
      computeRelayHeadDigest({
        ...headInput,
        objects: [...headInput.objects].reverse(),
      }),
    ).toBe(signedHead.headHash);
    expect(verifyRelayHead(headInput, signedHead.sig, alice.signPubHex, signedHead.headHash)).toBe(
      true,
    );
    expect(
      verifyRelayHead({ ...headInput, profileId: "prof-2" }, signedHead.sig, alice.signPubHex),
    ).toBe(false);
  });

  it("derives directional SIGMA-I session keys, rejects cross-profile/tamper/replay, and enforces rekey", () => {
    const ephI = generateEphemeralX25519KeyPair();
    const ephR = generateEphemeralX25519KeyPair();

    const keysI = Result.getOrThrow(
      deriveSigmaSessionKeys({
        myEphPrivDer: ephI.privDer,
        peerEphPubRaw: ephR.pubRaw,
        profileId: "prof-1",
        ephPubI: ephI.pubRaw,
        ephPubR: ephR.pubRaw,
        memberI: "m-i",
        memberR: "m-r",
      }),
    );
    const keysR = Result.getOrThrow(
      deriveSigmaSessionKeys({
        myEphPrivDer: ephR.privDer,
        peerEphPubRaw: ephI.pubRaw,
        profileId: "prof-1",
        ephPubI: ephI.pubRaw,
        ephPubR: ephR.pubRaw,
        memberI: "m-i",
        memberR: "m-r",
      }),
    );
    const keysWrongProfile = Result.getOrThrow(
      deriveSigmaSessionKeys({
        myEphPrivDer: ephR.privDer,
        peerEphPubRaw: ephI.pubRaw,
        profileId: "prof-other",
        ephPubI: ephI.pubRaw,
        ephPubR: ephR.pubRaw,
        memberI: "m-i",
        memberR: "m-r",
      }),
    );

    expect(keysI.keyI2R).toEqual(keysR.keyI2R);
    expect(keysI.keyR2I).toEqual(keysR.keyR2I);
    expect(keysI.keyI2R).not.toEqual(keysI.keyR2I);
    expect(keysWrongProfile.keyI2R).not.toEqual(keysI.keyI2R);

    const framerI = createSigmaSessionFramer({
      role: "initiator",
      ...keysI,
      profileId: "prof-1",
      createdAtMs: FIXED_TIME_MS,
      maxFrames: 2,
      maxAgeMs: 60_000,
    });
    const framerR = createSigmaSessionFramer({
      role: "responder",
      ...keysR,
      profileId: "prof-1",
      createdAtMs: FIXED_TIME_MS,
      maxFrames: 2,
      maxAgeMs: 60_000,
    });
    const framerCrossProfile = createSigmaSessionFramer({
      role: "responder",
      ...keysWrongProfile,
      profileId: "prof-other",
      createdAtMs: FIXED_TIME_MS,
    });

    const msg0 = ENCODER.encode("hello-responder");
    const frame0 = Result.getOrThrow(framerI.encryptFrame(msg0, FIXED_TIME_MS + 10));
    expect(Result.getOrThrow(framerR.decryptFrame(frame0, FIXED_TIME_MS + 10))).toEqual(msg0);

    // Cross-profile decryption must fail authentication.
    const crossResult = framerCrossProfile.decryptFrame(frame0, FIXED_TIME_MS + 10);
    expect(Result.isFailure(crossResult)).toBe(true);

    // Replay of counter 0 must fail nonce_mismatch.
    const replayResult = framerR.decryptFrame(frame0, FIXED_TIME_MS + 11);
    expect(Result.isFailure(replayResult)).toBe(true);
    if (Result.isFailure(replayResult)) {
      expect(replayResult.failure.reason).toBe("nonce_mismatch");
    }

    // Tampered frame must fail authentication without advancing recvCounter.
    const msg1 = ENCODER.encode("second-message");
    const frame1 = Result.getOrThrow(framerI.encryptFrame(msg1, FIXED_TIME_MS + 12));
    const tampered = Uint8Array.from(frame1);
    tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 0xff;
    const tamperResult = framerR.decryptFrame(tampered, FIXED_TIME_MS + 12);
    expect(Result.isFailure(tamperResult)).toBe(true);
    if (Result.isFailure(tamperResult)) {
      expect(tamperResult.failure.reason).toBe("authentication_failed");
    }
    expect(Result.getOrThrow(framerR.decryptFrame(frame1, FIXED_TIME_MS + 13))).toEqual(msg1);

    // Reverse direction r2i works with its own counter starting at 0.
    const reply = ENCODER.encode("hello-initiator");
    const replyFrame = Result.getOrThrow(framerR.encryptFrame(reply, FIXED_TIME_MS + 14));
    expect(Result.getOrThrow(framerI.decryptFrame(replyFrame, FIXED_TIME_MS + 14))).toEqual(reply);

    // Rekey threshold triggered after maxFrames=2.
    expect(framerI.needsRekey(FIXED_TIME_MS + 15)).toBe(true);
    const overLimit = framerI.encryptFrame(ENCODER.encode("third"), FIXED_TIME_MS + 15);
    expect(Result.isFailure(overLimit)).toBe(true);
    if (Result.isFailure(overLimit)) {
      expect(overLimit.failure.reason).toBe("rekey_required");
    }

    // Age threshold triggers rekey even with zero frames sent.
    const freshFramer = createSigmaSessionFramer({
      role: "initiator",
      ...keysI,
      profileId: "prof-1",
      createdAtMs: FIXED_TIME_MS,
      maxAgeMs: 3_600_000,
    });
    expect(freshFramer.needsRekey(FIXED_TIME_MS + 3_599_999)).toBe(false);
    expect(freshFramer.needsRekey(FIXED_TIME_MS + 3_600_000)).toBe(true);
  });

  it("encrypts and decrypts relay objects, blobs, and X25519-wrapped SK_M", () => {
    const alice = generateMemberKeys();
    const bob = generateMemberKeys();
    const skM = Uint8Array.from(NodeCrypto.randomBytes(32));

    const k1 = deriveRelayObjectKey(skM, "obj-1");
    const k2 = deriveRelayObjectKey(skM, "obj-2");
    expect(k1).not.toEqual(k2);

    const payload = ENCODER.encode('{"entries":[]}');
    const encryptedObj = Result.getOrThrow(
      encryptRelayObject({
        skM,
        profileId: "prof-1",
        senderMemberId: "member-alice",
        gen: 2,
        objId: "obj-1",
        plaintext: payload,
      }),
    );
    expect(
      Result.getOrThrow(
        decryptRelayObject({
          skM,
          profileId: "prof-1",
          senderMemberId: "member-alice",
          gen: 2,
          objId: "obj-1",
          packet: encryptedObj,
        }),
      ),
    ).toEqual(payload);
    expect(
      Result.isFailure(
        decryptRelayObject({
          skM,
          profileId: "prof-1",
          senderMemberId: "member-alice",
          gen: 3,
          objId: "obj-1",
          packet: encryptedObj,
        }),
      ),
    ).toBe(true);

    const blobPlain = ENCODER.encode("binary-skill-archive-bytes");
    const encryptedBlob = Result.getOrThrow(
      encryptRelayBlob({
        profileId: "prof-1",
        objId: "blob-obj-99",
        plaintext: blobPlain,
      }),
    );
    expect(
      Result.getOrThrow(
        decryptRelayBlob({
          profileId: "prof-1",
          objId: "blob-obj-99",
          expectedSha256Plaintext: encryptedBlob.sha256Plaintext,
          blobCek: encryptedBlob.blobCek,
          packet: encryptedBlob.packet,
        }),
      ),
    ).toEqual(blobPlain);
    expect(
      Result.isFailure(
        decryptRelayBlob({
          profileId: "prof-1",
          objId: "blob-obj-99",
          expectedSha256Plaintext: sha256Hex("wrong"),
          blobCek: encryptedBlob.blobCek,
          packet: encryptedBlob.packet,
        }),
      ),
    ).toBe(true);

    const wrapped = Result.getOrThrow(
      wrapRelaySenderKey({
        skM,
        recipientEncPubKey: bob.encPubB64,
        profileId: "prof-1",
        senderMemberId: "member-alice",
        recipientMemberId: "member-bob",
        gen: 4,
      }),
    );
    expect(
      Result.getOrThrow(
        unwrapRelaySenderKey({
          wrap: wrapped,
          recipientEncPrivDer: bob.encPrivDer,
          profileId: "prof-1",
          senderMemberId: "member-alice",
          gen: 4,
        }),
      ),
    ).toEqual(skM);
    expect(
      Result.isFailure(
        unwrapRelaySenderKey({
          wrap: wrapped,
          recipientEncPrivDer: alice.encPrivDer,
          profileId: "prof-1",
          senderMemberId: "member-alice",
          gen: 4,
        }),
      ),
    ).toBe(true);
  });

  it.effect("persists member private keys exclusively in ServerSecretStore", () =>
    Effect.gen(function* () {
      const crypto = yield* ProfileCrypto;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      assert.isTrue(Option.isNone(yield* crypto.loadMemberKeys()));

      const created = yield* crypto.ensureMemberKeys();
      const loaded = yield* crypto.loadMemberKeys();
      assert.isTrue(Option.isSome(loaded));
      if (Option.isSome(loaded)) {
        assert.equal(loaded.value.signPubHex, created.signPubHex);
        assert.equal(loaded.value.encPubHex, created.encPubHex);
      }

      const rawSign = yield* secretStore.get(PROFILE_SIGN_SK_SECRET_NAME);
      const rawEnc = yield* secretStore.get(PROFILE_ENC_SK_SECRET_NAME);
      assert.isTrue(Option.isSome(rawSign));
      assert.isTrue(Option.isSome(rawEnc));

      const rotated = yield* crypto.rotateMemberKeys();
      assert.notEqual(rotated.signPubHex, created.signPubHex);

      yield* crypto.deleteMemberKeys();
      assert.isTrue(Option.isNone(yield* crypto.loadMemberKeys()));
    }).pipe(Effect.provide(layerProfileCryptoTest())),
  );

  it.effect(
    "round-trips .oniprofile.enc backups with scrypt N=2^16 and rejects wrong passphrase or header tamper",
    () =>
      Effect.gen(function* () {
        const payload = ENCODER.encode('{"winners":{"settings/defaultTheme":"nord"}}');
        const encrypted = yield* encryptProfileBackup({
          plaintext: payload,
          passphrase: "correct-horse-battery-staple",
          createdAtMs: FIXED_TIME_MS,
        });

        assert.equal(Buffer.from(encrypted.subarray(0, 8)).toString("ascii"), PROFILE_BACKUP_MAGIC);

        const decrypted = yield* decryptProfileBackup({
          data: encrypted,
          passphrase: "correct-horse-battery-staple",
        });
        assert.deepEqual(Array.from(decrypted.plaintext), Array.from(payload));
        assert.equal(decrypted.createdAtMs, FIXED_TIME_MS);
        assert.deepEqual(decrypted.kdf, {
          N: PROFILE_BACKUP_DEFAULT_SCRYPT_N,
          r: PROFILE_BACKUP_DEFAULT_SCRYPT_R,
          p: PROFILE_BACKUP_DEFAULT_SCRYPT_P,
        });

        const wrongPass = yield* Effect.result(
          decryptProfileBackup({ data: encrypted, passphrase: "wrong-passphrase" }),
        );
        assert.equal(wrongPass._tag, "Failure");
        if (wrongPass._tag === "Failure") {
          assert.equal(wrongPass.failure.reason, "authentication_failed");
        }

        // Flipping a header timestamp byte must break AAD authentication.
        const tamperedHeader = Uint8Array.from(encrypted);
        tamperedHeader[29] = tamperedHeader[29]! ^ 0x01;
        const headerFail = yield* Effect.result(
          decryptProfileBackup({
            data: tamperedHeader,
            passphrase: "correct-horse-battery-staple",
          }),
        );
        assert.equal(headerFail._tag, "Failure");
        if (headerFail._tag === "Failure") {
          assert.equal(headerFail.failure.reason, "authentication_failed");
        }

        const shortFail = yield* Effect.result(
          decryptProfileBackup({ data: encrypted.subarray(0, 12), passphrase: "any" }),
        );
        assert.equal(shortFail._tag, "Failure");
        if (shortFail._tag === "Failure") {
          assert.equal(shortFail.failure.reason, "invalid_format");
        }

        // NFKC normalization ensures NFC and NFD Unicode passphrases derive the same scrypt key.
        const nfcEncrypted = yield* encryptProfileBackup({
          plaintext: payload,
          passphrase: "caf\u00e9-passphrase",
          createdAtMs: FIXED_TIME_MS,
          kdf: { N: 1024, r: 8, p: 1 },
        });
        const nfdDecrypted = yield* decryptProfileBackup({
          data: nfcEncrypted,
          passphrase: "cafe\u0301-passphrase",
        });
        assert.deepEqual(Array.from(nfdDecrypted.plaintext), Array.from(payload));
      }),
  );
});
