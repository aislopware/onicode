import { assert, describe, expect, it } from "@effect/vitest";
import { PROFILE_SYNC_ENVELOPE_VERSION } from "@onicode/contracts";
import {
  mutateBytes,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  canonicalizeJson,
  computeContentHash,
  computeEntryId,
  concatBytes,
  createSigmaSessionFramer,
  decryptProfileBackup,
  decryptRelayBlob,
  decryptRelayObject,
  deriveSigmaSessionKeys,
  encryptProfileBackup,
  encryptRelayBlob,
  encryptRelayObject,
  generateEphemeralX25519KeyPair,
  generateMemberKeys,
  lp,
  sha256Hex,
  unwrapRelaySenderKey,
  wrapRelaySenderKey,
} from "./ProfileCrypto.ts";

const FIXED_TIME_MS = 1_760_000_000_000;
const ENCODER = new TextEncoder();

describe("ProfileCrypto fuzz", () => {
  it("keeps length-prefixed framing injective and canonical entry IDs permutation-invariant", () => {
    runFuzzSync("ProfileCrypto.framing", readFuzzConfig(), (rng) => {
      const a = mutateString("alpha/beta", rng, ["/", "\0", "a", "b", "\n"], 256);
      const b = mutateString("gamma/delta", rng, ["/", "\0", "c", "d", "\n"], 256);
      const c = mutateString("alpha/beta", rng, ["/", "\0", "a", "b", "\n"], 256);
      const d = mutateString("gamma/delta", rng, ["/", "\0", "c", "d", "\n"], 256);
      const left = Buffer.from(concatBytes(lp(a), lp(b))).toString("hex");
      const right = Buffer.from(concatBytes(lp(c), lp(d))).toString("hex");
      expect(left === right).toBe(a === c && b === d);

      const blobs = Array.from({ length: rng.range(0, 6) }, (_, idx) =>
        sha256Hex(`blob-${idx}-${rng.nextU32()}`),
      );
      const shuffled = [...blobs].sort(() => (rng.bool() ? -1 : 1));
      const base = {
        envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
        profileId: "prof-fuzz",
        ns: "settings",
        key: a || "k",
        purgeGen: 0,
        hlcWall: FIXED_TIME_MS + rng.int(100_000),
        hlcCnt: rng.int(1000),
        originMemberId: "member-a",
        originReplicaId: "replica-a",
        originSeq: rng.range(1, 10_000),
        schemaVer: 1,
        deleted: 0,
        contentHash: computeContentHash(ENCODER.encode(b), 0),
        blobHashes: blobs,
      };
      expect(computeEntryId(base)).toBe(computeEntryId({ ...base, blobHashes: shuffled }));

      const objKeys = ["z", "a", "m", "b", "q"];
      const obj1: Record<string, unknown> = {};
      const obj2: Record<string, unknown> = {};
      for (const k of objKeys) obj1[k] = rng.int(100);
      for (const k of [...objKeys].reverse()) obj2[k] = obj1[k];
      expect(canonicalizeJson(obj1)).toBe(canonicalizeJson(obj2));
    });
  });

  it("rejects arbitrary mutated SIGMA-I frames without throwing or advancing recvCounter", () => {
    const ephI = generateEphemeralX25519KeyPair();
    const ephR = generateEphemeralX25519KeyPair();
    const keysI = Result.getOrThrow(
      deriveSigmaSessionKeys({
        myEphPrivDer: ephI.privDer,
        peerEphPubRaw: ephR.pubRaw,
        profileId: "prof-fuzz",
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
        profileId: "prof-fuzz",
        ephPubI: ephI.pubRaw,
        ephPubR: ephR.pubRaw,
        memberI: "m-i",
        memberR: "m-r",
      }),
    );
    const framerI = createSigmaSessionFramer({
      role: "initiator",
      ...keysI,
      profileId: "prof-fuzz",
      createdAtMs: FIXED_TIME_MS,
    });
    const framerR = createSigmaSessionFramer({
      role: "responder",
      ...keysR,
      profileId: "prof-fuzz",
      createdAtMs: FIXED_TIME_MS,
    });
    const validFrame = Result.getOrThrow(
      framerI.encryptFrame(ENCODER.encode("seed-frame-payload"), FIXED_TIME_MS),
    );

    runFuzzSync("ProfileCrypto.sigmaFramer", readFuzzConfig(), (rng) => {
      const mutated = mutateBytes(validFrame, rng, 4096);
      if (Buffer.compare(mutated, validFrame) === 0) return;
      const result = framerR.decryptFrame(mutated, FIXED_TIME_MS);
      expect(Result.isFailure(result)).toBe(true);
      expect(framerR.getRecvCounter()).toBe(0n);
    });

    // After rejecting all mutated frames, the legitimate frame 0 still decrypts cleanly.
    expect(Result.getOrThrow(framerR.decryptFrame(validFrame, FIXED_TIME_MS))).toEqual(
      ENCODER.encode("seed-frame-payload"),
    );
  });

  it("rejects arbitrary mutated relay objects, blobs, and key wraps without throwing", () => {
    const recipient = generateMemberKeys();
    const skM = new Uint8Array(32).fill(0x42);
    const objPacket = Result.getOrThrow(
      encryptRelayObject({
        skM,
        profileId: "prof-fuzz",
        senderMemberId: "member-a",
        gen: 1,
        objId: "obj-seed",
        plaintext: ENCODER.encode('{"delta":1}'),
      }),
    );
    const blobResult = Result.getOrThrow(
      encryptRelayBlob({
        profileId: "prof-fuzz",
        objId: "blob-seed",
        plaintext: ENCODER.encode("blob-seed-content"),
      }),
    );
    const wrapEntry = Result.getOrThrow(
      wrapRelaySenderKey({
        skM,
        recipientEncPubKey: recipient.encPubB64,
        profileId: "prof-fuzz",
        senderMemberId: "member-a",
        recipientMemberId: "member-b",
        gen: 1,
      }),
    );

    runFuzzSync("ProfileCrypto.relayDecrypt", readFuzzConfig(), (rng) => {
      const badObj = mutateBytes(objPacket, rng, 4096);
      if (Buffer.compare(badObj, objPacket) !== 0) {
        expect(
          Result.isFailure(
            decryptRelayObject({
              skM,
              profileId: "prof-fuzz",
              senderMemberId: "member-a",
              gen: 1,
              objId: "obj-seed",
              packet: badObj,
            }),
          ),
        ).toBe(true);
      }

      const badBlob = mutateBytes(blobResult.packet, rng, 4096);
      if (Buffer.compare(badBlob, blobResult.packet) !== 0) {
        expect(
          Result.isFailure(
            decryptRelayBlob({
              profileId: "prof-fuzz",
              objId: "blob-seed",
              expectedSha256Plaintext: blobResult.sha256Plaintext,
              blobCek: blobResult.blobCek,
              packet: badBlob,
            }),
          ),
        ).toBe(true);
      }

      const mutatedWrap = {
        ...wrapEntry,
        ctB64: mutateString(wrapEntry.ctB64, rng, ["A", "B", "=", "\0", "!"], 256),
      };
      if (mutatedWrap.ctB64 !== wrapEntry.ctB64) {
        expect(
          Result.isFailure(
            unwrapRelaySenderKey({
              wrap: mutatedWrap,
              recipientEncPrivDer: recipient.encPrivDer,
              profileId: "prof-fuzz",
              senderMemberId: "member-a",
              gen: 1,
            }),
          ),
        ).toBe(true);
      }
    });
  });

  it.effect("rejects arbitrary mutated .oniprofile.enc backup payloads cleanly", () =>
    Effect.gen(function* () {
      const seedBackup = yield* encryptProfileBackup({
        plaintext: ENCODER.encode('{"profile":"seed"}'),
        passphrase: "fuzz-passphrase",
        createdAtMs: FIXED_TIME_MS,
        // Use minimal valid scrypt N so fuzz sweeps stay fast while exercising full header validation.
        kdf: { N: 1024, r: 8, p: 1 },
      });

      const config = readFuzzConfig(80);
      const mutatedSamples: Array<Uint8Array> = [];
      runFuzzSync("ProfileCrypto.backupMutate", config, (rng) => {
        const mutated = mutateBytes(seedBackup, rng, 4096);
        if (Buffer.compare(mutated, seedBackup) !== 0) {
          mutatedSamples.push(mutated);
        }
      });

      for (const sample of mutatedSamples) {
        const outcome = yield* Effect.result(
          decryptProfileBackup({ data: sample, passphrase: "fuzz-passphrase" }),
        );
        assert.equal(outcome._tag, "Failure");
        if (outcome._tag === "Failure") {
          assert.equal(outcome.failure._tag, "ProfileBackupDecryptError");
        }
      }
    }),
  );
});
