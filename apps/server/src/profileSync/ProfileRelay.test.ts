// oxlint-disable effecttsgo/node-builtin-import -- Tests create temp folder relays and a local mock S3 HTTP server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, expect, it } from "@effect/vitest";
import type {
  EnvironmentId,
  IsoDateTime,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import {
  type MemberKeyPair,
  bytesToBase64,
  generateMemberKeys,
  signRelayHead,
} from "./ProfileCrypto.ts";
import { type ProfileLedger, openProfileLedger } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  memberAdmitKey,
  memberRemovedKey,
} from "./ProfileMembership.ts";
import {
  RELAY_BLOB_GC_GRACE_MS,
  RELAY_HEARTBEAT_INTERVAL_MS,
  type RelayHeadDocument,
  createFolderRelayStore,
  createProfileRelaySync,
  createS3RelayStore,
  formatRelayBlobPath,
  formatRelayHeadPath,
  isBlockedRelayIp,
  isPrivateLanOrTailscaleIp,
  parseHttpDateHeaderMs,
  signAwsSigV4Request,
  validateS3RelayEndpoint,
} from "./ProfileRelay.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const T0 = 1_760_000_000_000;
const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;

const pid = (value: string) => value as ProfileId;
const mid = (value: string) => value as ProfileMemberId;
const rid = (value: string) => value as ProfileReplicaId;
const eid = (value: string) => value as EnvironmentId;

interface RelayTestNode {
  readonly memberId: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly keys: MemberKeyPair;
  readonly ledger: ProfileLedger["Service"];
}

// Test fixture helper shares the enclosing test span.
const makeTempFolder = Effect.fnUntraced(function* () {
  return yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-profile-relay-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
});

// Test fixture helper shares the enclosing test span.
const createRelayFleet = Effect.fnUntraced(function* (
  profileId: ProfileId,
  memberNames: ReadonlyArray<string>,
) {
  const founderId = mid(memberNames[0]!);
  const nodes: Array<RelayTestNode> = [];
  for (const name of memberNames) {
    const memberId = mid(name);
    const replicaId = rid(`rep-${name}-1`);
    const keys = generateMemberKeys();
    const ledger = yield* openProfileLedger(":memory:");
    yield* ledger.initializeProfile({
      profileId,
      founderMemberId: founderId,
      memberId,
      replicaId,
      wallNowMs: T0,
    });
    nodes.push({ memberId, replicaId, keys, ledger });
  }

  const founder = nodes[0]!;
  const admitEntries = yield* founder.ledger.authorBatch({
    items: nodes.map((node) => ({
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(node.memberId, founder.memberId),
      value: encodeMemberAdmitValue({
        memberId: node.memberId,
        environmentId: eid(`env-${node.memberId}`),
        signPubKeyB64: node.keys.signPubB64,
        encPubKeyB64: node.keys.encPubB64,
        admittedBy: founder.memberId,
        admittedAt: ISO_T0,
      }),
    })),
    wallNowMs: T0,
    signPrivDer: founder.keys.signPrivDer,
  });

  for (let i = 1; i < nodes.length; i += 1) {
    for (const entry of admitEntries) {
      yield* nodes[i]!.ledger.mergeEntry(entry, { wallNowMs: T0 });
    }
  }
  return nodes;
});

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Test fixture helper shares the enclosing test span.
const startMockS3Server = Effect.fnUntraced(function* (options?: {
  readonly redirectPrefix?: string;
  readonly redirectTarget?: string;
}) {
  const objects = new Map<string, Uint8Array>();
  const authHeadersSeen: Array<string> = [];

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const srv = NodeHttp.createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const authHeader = req.headers.authorization;
            if (typeof authHeader === "string") {
              authHeadersSeen.push(authHeader);
            }
            if (
              typeof authHeader !== "string" ||
              !authHeader.startsWith("AWS4-HMAC-SHA256 Credential=")
            ) {
              res.writeHead(403);
              res.end("Missing SigV4 authorization");
              return;
            }

            const segments = url.pathname.replace(/^\/+/, "").split("/");
            const objectKey = segments.slice(1).map(decodeURIComponent).join("/");

            if (
              options?.redirectPrefix !== undefined &&
              options.redirectTarget !== undefined &&
              objectKey.startsWith(options.redirectPrefix)
            ) {
              res.writeHead(302, { Location: options.redirectTarget });
              res.end();
              return;
            }

            if (req.method === "HEAD") {
              res.writeHead(200, { Date: "Thu, 15 Oct 2026 12:00:00 GMT" });
              res.end();
              return;
            }

            if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
              const prefix = url.searchParams.get("prefix") ?? "";
              const matching = [...objects.keys()]
                .filter((k) => k.startsWith(prefix))
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              const startAfter = url.searchParams.get("continuation-token");
              const startIndex = startAfter !== null ? Number(startAfter) : 0;
              const pageSize = 2;
              const page = matching.slice(startIndex, startIndex + pageSize);
              const isTruncated = startIndex + pageSize < matching.length;
              const contentsXml = page
                .map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`)
                .join("");
              const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${
                isTruncated ? "true" : "false"
              }</IsTruncated>${
                isTruncated
                  ? `<NextContinuationToken>${startIndex + pageSize}</NextContinuationToken>`
                  : ""
              }${contentsXml}</ListBucketResult>`;
              res.writeHead(200, { "content-type": "application/xml" });
              res.end(xml);
              return;
            }

            if (req.method === "PUT") {
              const chunks: Array<Buffer> = [];
              req.on("data", (chunk: Buffer) => chunks.push(chunk));
              req.on("end", () => {
                if (req.headers["if-none-match"] === "*" && objects.has(objectKey)) {
                  res.writeHead(412);
                  res.end("Precondition Failed");
                  return;
                }
                objects.set(objectKey, Uint8Array.from(Buffer.concat(chunks)));
                res.writeHead(200);
                res.end();
              });
              return;
            }

            if (req.method === "GET") {
              const data = objects.get(objectKey);
              if (data === undefined) {
                res.writeHead(404);
                res.end("Not Found");
                return;
              }
              res.writeHead(200);
              res.end(data);
              return;
            }

            if (req.method === "DELETE") {
              objects.delete(objectKey);
              res.writeHead(204);
              res.end();
              return;
            }

            res.writeHead(405);
            res.end();
          });
          srv.listen(0, "127.0.0.1", () => resolve(srv));
        }),
    ),
    (srv) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
  );

  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    authHeadersSeen,
  } as const;
});

describe("ProfileRelay", () => {
  it.effect(
    "converges two offline laptops through FolderRelayStore and blocks path traversal and head overwrite",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);

        // Path traversal rejection.
        const badKeyRes = yield* Effect.result(store.put("../escape.txt", ENCODER.encode("x")));
        assert.equal(badKeyRes._tag, "Failure");
        if (badKeyRes._tag === "Failure") {
          assert.equal(badKeyRes.failure.reason, "invalid_key");
        }

        const [laptopA, laptopB] = yield* createRelayFleet(pid("prof-offline"), [
          "laptop-a",
          "laptop-b",
        ]);
        const relayA = createProfileRelaySync({
          store,
          ledger: laptopA!.ledger,
          keys: laptopA!.keys,
        });
        const relayB = createProfileRelaySync({
          store,
          ledger: laptopB!.ledger,
          keys: laptopB!.keys,
        });

        // Laptop A writes entry + blob, pushes, then goes offline.
        const blobA = ENCODER.encode("skill-content-from-laptop-A");
        const { hash: hashA } = yield* laptopA!.ledger.putBlob(blobA, T0 + 10);
        yield* laptopA!.ledger.authorBatch({
          items: [
            { ns: "settings", key: "defaultTheme", value: ENCODER.encode('"catppuccin"') },
            {
              ns: "skill",
              key: "lint-fix",
              value: ENCODER.encode('{"slug":"lint-fix"}'),
              blobHashes: [hashA],
            },
          ],
          wallNowMs: T0 + 10,
          signPrivDer: laptopA!.keys.signPrivDer,
        });

        const pushA1 = yield* relayA.pushToRelay({ nowMs: T0 + 20 });
        assert.equal(pushA1.pushed, true);
        assert.equal(pushA1.headSeq, 1);
        assert.equal(pushA1.uploadedBlobs, 1);

        // Immutable head refuses overwrite under ifNoneMatch.
        const overwriteRes = yield* Effect.result(
          store.put(formatRelayHeadPath(laptopA!.memberId, 1), ENCODER.encode("{}"), {
            ifNoneMatch: true,
          }),
        );
        assert.equal(overwriteRes._tag, "Failure");
        if (overwriteRes._tag === "Failure") {
          assert.equal(overwriteRes.failure.reason, "already_exists");
        }

        // Laptop B comes online, pulls A, writes its own entry + blob, pushes, then goes offline.
        const pullB1 = yield* relayB.pullFromRelay({ nowMs: T0 + 100 });
        assert.isAtLeast(pullB1.mergedEntries, 2);
        assert.equal(pullB1.downloadedBlobs, 1);
        assert.equal(
          DECODER.decode((yield* laptopB!.ledger.getBlob(hashA))!),
          "skill-content-from-laptop-A",
        );

        const blobB = ENCODER.encode("workflow-content-from-laptop-B");
        const { hash: hashB } = yield* laptopB!.ledger.putBlob(blobB, T0 + 200);
        yield* laptopB!.ledger.authorEntry({
          ns: "workflow",
          key: "nightly-audit",
          value: ENCODER.encode('{"name":"nightly-audit"}'),
          blobHashes: [hashB],
          wallNowMs: T0 + 200,
          signPrivDer: laptopB!.keys.signPrivDer,
        });
        const pushB1 = yield* relayB.pushToRelay({ nowMs: T0 + 210 });
        assert.equal(pushB1.pushed, true);
        assert.equal(pushB1.uploadedBlobs, 1);

        // Laptop A comes back online and pulls B; both laptops reach identical digests and blobs.
        const pullA1 = yield* relayA.pullFromRelay({ nowMs: T0 + 300 });
        assert.equal(pullA1.mergedEntries, 1);
        assert.equal(pullA1.downloadedBlobs, 1);

        const digestsA = yield* laptopA!.ledger.computeNamespaceDigests();
        const digestsB = yield* laptopB!.ledger.computeNamespaceDigests();
        expect(digestsA).toEqual(digestsB);
        assert.equal(
          DECODER.decode((yield* laptopA!.ledger.getBlob(hashB))!),
          "workflow-content-from-laptop-B",
        );

        // Always-on heartbeat head emitted after 24h with no new data.
        const noOpPush = yield* relayA.pushToRelay({ nowMs: T0 + 400, alwaysOn: true });
        assert.equal(noOpPush.pushed, false);
        const heartbeatPush = yield* relayA.pushToRelay({
          nowMs: T0 + 20 + RELAY_HEARTBEAT_INTERVAL_MS + 1,
          alwaysOn: true,
        });
        assert.equal(heartbeatPush.pushed, true);
        assert.equal(heartbeatPush.isHeartbeat, true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "handles +C wrap extension without re-encryption and -X SK_M rotation excluding X while letting +D read live blobs",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);

        const [nodeA, nodeB, nodeX] = yield* createRelayFleet(pid("prof-keys"), [
          "member-a",
          "member-b",
          "member-x",
        ]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayX = createProfileRelaySync({ store, ledger: nodeX!.ledger, keys: nodeX!.keys });

        // Initial push with live blob B1 under gen=1 for {A, B, X}.
        const liveBlobBytes = ENCODER.encode("250mib-standin-live-blob-content");
        const { hash: liveBlobHash } = yield* nodeA!.ledger.putBlob(liveBlobBytes, T0 + 10);
        yield* nodeA!.ledger.authorEntry({
          ns: "theme",
          key: "nord-bg",
          value: ENCODER.encode('{"theme":"nord"}'),
          blobHashes: [liveBlobHash],
          wallNowMs: T0 + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const push1 = yield* relayA.pushToRelay({ nowMs: T0 + 15 });
        assert.equal(push1.keyGen, 1);
        assert.equal(push1.keyRev, 0);
        assert.equal(push1.uploadedBlobs, 1);

        // X can read gen=1 before removal.
        const pullXBefore = yield* relayX.pullFromRelay({ nowMs: T0 + 20 });
        assert.isAtLeast(pullXBefore.mergedEntries, 1);
        assert.isNotNull(yield* nodeX!.ledger.getEntry("theme", "nord-bg"));

        // +C joins: wrap extension rev 0 -> 1 WITHOUT rotating SK_M or re-encrypting snapshots!
        const keysC = generateMemberKeys();
        const ledgerC = yield* openProfileLedger(":memory:");
        const memberC = mid("member-c");
        yield* ledgerC.initializeProfile({
          profileId: pid("prof-keys"),
          founderMemberId: nodeA!.memberId,
          memberId: memberC,
          replicaId: rid("rep-c-1"),
          wallNowMs: T0 + 30,
        });
        const admitC = yield* nodeA!.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(memberC, nodeA!.memberId),
          value: encodeMemberAdmitValue({
            memberId: memberC,
            environmentId: eid("env-c"),
            signPubKeyB64: keysC.signPubB64,
            encPubKeyB64: keysC.encPubB64,
            admittedBy: nodeA!.memberId,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 30,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        for (const existingMember of yield* nodeA!.ledger.listEntries(MEMBER_NAMESPACE)) {
          yield* ledgerC.mergeEntry(existingMember, { wallNowMs: T0 + 30 });
        }
        yield* ledgerC.mergeEntry(admitC, { wallNowMs: T0 + 30 });

        // +C joins: wrap extension rev 0 -> 1 writes a snapshot so C catches up without rotating SK_M or re-uploading blobs.
        const blobsBeforeC = yield* store.list(`blobs/${nodeA!.memberId}/`);
        const pushC = yield* relayA.pushToRelay({ nowMs: T0 + 35 });
        assert.equal(pushC.keyGen, 1);
        assert.equal(pushC.keyRev, 1);
        assert.equal(pushC.extendedWrap, true);
        assert.equal(pushC.rotatedKey, false);
        assert.equal(pushC.wroteSnapshot, true);
        assert.equal(pushC.uploadedBlobs, 0);
        expect(yield* store.list(`blobs/${nodeA!.memberId}/`)).toEqual(blobsBeforeC);

        // C pulls A using extended wrap keys/member-a/1.1.json and reads Head 1 without re-encryption!
        const relayC = createProfileRelaySync({ store, ledger: ledgerC, keys: keysC });
        const pullC = yield* relayC.pullFromRelay({ nowMs: T0 + 40 });
        assert.isAtLeast(pullC.mergedEntries, 1);
        assert.isNotNull(yield* ledgerC.getEntry("theme", "nord-bg"));
        assert.equal(
          DECODER.decode((yield* ledgerC.getBlob(liveBlobHash))!),
          "250mib-standin-live-blob-content",
        );

        // -X removal: rotates SK_M to gen=2 excluding X and writes snap WITHOUT re-uploading liveBlobBytes!
        yield* nodeA!.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(nodeX!.memberId, nodeA!.memberId),
          value: encodeMemberRemovedValue({
            removedBy: nodeA!.memberId,
            keepAdmitted: [],
            reason: "lost_laptop",
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 50,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const blobsBeforeRemove = yield* store.list(`blobs/${nodeA!.memberId}/`);
        const pushRotate = yield* relayA.pushToRelay({ nowMs: T0 + 55 });
        assert.equal(pushRotate.keyGen, 2);
        assert.equal(pushRotate.keyRev, 0);
        assert.equal(pushRotate.rotatedKey, true);
        assert.equal(pushRotate.wroteSnapshot, true);
        assert.equal(pushRotate.uploadedBlobs, 0);
        expect(yield* store.list(`blobs/${nodeA!.memberId}/`)).toEqual(blobsBeforeRemove);

        // Post-rotation secret setting written under gen=2.
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "threadTitleInstructions",
          value: ENCODER.encode('"post-rotation-only-for-active"'),
          wallNowMs: T0 + 60,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const pushPostRot = yield* relayA.pushToRelay({ nowMs: T0 + 65 });
        assert.equal(pushPostRot.keyGen, 2);

        // Removed X pulls: CANNOT decrypt gen=2 snapshot or post-rotation delta!
        yield* relayX.pullFromRelay({ nowMs: T0 + 70 });
        assert.isNull(yield* nodeX!.ledger.getEntry("settings", "threadTitleInstructions"));

        // Active member B pulls: CAN decrypt gen=2 post-rotation delta!
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });
        yield* relayB.pullFromRelay({ nowMs: T0 + 72 });
        assert.equal(
          DECODER.decode(
            (yield* nodeB!.ledger.getEntry("settings", "threadTitleInstructions"))!.value!,
          ),
          '"post-rotation-only-for-active"',
        );

        // New member D joins after -X: reads post-rotation entries AND existing live blob uploaded back in gen=1!
        const keysD = generateMemberKeys();
        const ledgerD = yield* openProfileLedger(":memory:");
        const memberD = mid("member-d");
        yield* ledgerD.initializeProfile({
          profileId: pid("prof-keys"),
          founderMemberId: nodeA!.memberId,
          memberId: memberD,
          replicaId: rid("rep-d-1"),
          wallNowMs: T0 + 80,
        });
        yield* nodeA!.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(memberD, nodeA!.memberId),
          value: encodeMemberAdmitValue({
            memberId: memberD,
            environmentId: eid("env-d"),
            signPubKeyB64: keysD.signPubB64,
            encPubKeyB64: keysD.encPubB64,
            admittedBy: nodeA!.memberId,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 80,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        for (const existingMember of yield* nodeA!.ledger.listEntries(MEMBER_NAMESPACE)) {
          yield* ledgerD.mergeEntry(existingMember, { wallNowMs: T0 + 80 });
        }

        const pushD = yield* relayA.pushToRelay({ nowMs: T0 + 85 });
        assert.equal(pushD.keyGen, 2);
        assert.equal(pushD.keyRev, 1);
        assert.equal(pushD.extendedWrap, true);

        const relayD = createProfileRelaySync({ store, ledger: ledgerD, keys: keysD });
        const pullD = yield* relayD.pullFromRelay({ nowMs: T0 + 90 });
        assert.isAtLeast(pullD.mergedEntries, 2);
        assert.equal(
          DECODER.decode((yield* ledgerD.getEntry("settings", "threadTitleInstructions"))!.value!),
          '"post-rotation-only-for-active"',
        );
        assert.equal(
          DECODER.decode((yield* ledgerD.getBlob(liveBlobHash))!),
          "250mib-standin-live-blob-content",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "detects clone head forks and raises non-halting peer_heads withholding warnings after grace period",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);
        const [nodeA, nodeB, nodeC] = yield* createRelayFleet(pid("prof-alarms"), [
          "member-a",
          "member-b",
          "member-c",
        ]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });
        const relayC = createProfileRelaySync({ store, ledger: nodeC!.ledger, keys: nodeC!.keys });

        // C pushes head 1; A pulls C so A's head 1 will attest peerHeads: [C:1].
        yield* nodeC!.ledger.authorEntry({
          ns: "settings",
          key: "fromC",
          value: ENCODER.encode('"c-val"'),
          wallNowMs: T0 + 10,
          signPrivDer: nodeC!.keys.signPrivDer,
        });
        yield* relayC.pushToRelay({ nowMs: T0 + 15 });
        yield* relayA.pullFromRelay({ nowMs: T0 + 20 });

        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "fromA",
          value: ENCODER.encode('"a-val"'),
          wallNowMs: T0 + 25,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 30 });

        // Simulate a malicious relay withholding C's heads while still serving A's head 1.
        yield* store.delete(formatRelayHeadPath(nodeC!.memberId, 1));

        // B pulls after grace period: MUST still ingest A's valid entry AND record a relay_gap warning for C!
        const pullB = yield* relayB.pullFromRelay({
          nowMs: T0 + 30 + 25 * 60 * 60 * 1000,
        });
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "fromA"))!.value!),
          '"a-val"',
        );
        assert.equal(pullB.withholdingWarnings.length, 1);
        assert.equal(pullB.withholdingWarnings[0]?.missingMemberId, nodeC!.memberId);
        const gapAttention = yield* nodeB!.ledger.listAttention("relay_gap");
        assert.equal(gapAttention.length, 1);

        // Now simulate a clone of A replacing heads/member-a/00000000000000000001.json with a different valid head.
        const forkedHeadInput = {
          profileId: pid("prof-alarms"),
          memberId: nodeA!.memberId,
          headSeq: 1,
          prevHeadHash: "0".repeat(64),
          originSeqHi: 999,
          keyGen: 1,
          keyRev: 0,
          objects: [],
          peerHeads: [],
        };
        const { headHash: forkHash, sig: forkSig } = signRelayHead(
          forkedHeadInput,
          nodeA!.keys.signPrivDer,
        );
        const forkDoc: RelayHeadDocument = {
          ...forkedHeadInput,
          createdAtMs: T0 + 40,
          headHash: forkHash,
          sigB64: bytesToBase64(forkSig),
        };
        yield* store.put(
          formatRelayHeadPath(nodeA!.memberId, 1),
          ENCODER.encode(JSON.stringify(forkDoc)),
        );

        const pullFork = yield* relayB.pullFromRelay({ nowMs: T0 + 50 });
        assert.equal(pullFork.cloneDetected, true);
        const dupAttention = yield* nodeB!.ledger.listAttention("duplicate_replica");
        assert.isAtLeast(dupAttention.length, 1);
        expect(dupAttention[0]?.detailJson).toContain("relay_head_fork");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces uploader-owned 7d blob GC, never reuses deleted blob_cek, and self-heals missing relay blobs",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);
        const [nodeA, nodeB] = yield* createRelayFleet(pid("prof-gc"), ["member-a", "member-b"]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });

        const bytesA = ENCODER.encode("blob-owned-by-A");
        const bytesB = ENCODER.encode("blob-owned-by-B");
        const { hash: hashA } = yield* nodeA!.ledger.putBlob(bytesA, T0 + 10);
        const { hash: hashB } = yield* nodeB!.ledger.putBlob(bytesB, T0 + 10);

        yield* nodeA!.ledger.authorEntry({
          ns: "skill",
          key: "skill-a",
          value: ENCODER.encode('{"slug":"skill-a"}'),
          blobHashes: [hashA],
          wallNowMs: T0 + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* nodeB!.ledger.authorEntry({
          ns: "skill",
          key: "skill-b",
          value: ENCODER.encode('{"slug":"skill-b"}'),
          blobHashes: [hashB],
          wallNowMs: T0 + 10,
          signPrivDer: nodeB!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 15 });
        yield* relayB.pushToRelay({ nowMs: T0 + 15 });
        yield* relayA.pullFromRelay({ nowMs: T0 + 20 });

        const idxABefore = (yield* nodeA!.ledger.getRelayBlobIndex(hashA))!;
        const idxBBefore = (yield* nodeA!.ledger.getRelayBlobIndex(hashB))!;

        // Tombstone both entries on A so both blobs become unreferenced.
        yield* nodeA!.ledger.authorBatch({
          items: [
            { ns: "skill", key: "skill-a", value: null, deleted: 1 },
            { ns: "skill", key: "skill-b", value: null, deleted: 1 },
          ],
          wallNowMs: T0 + 30,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 35 });

        // First GC call stamps unreferenced_since; before 7d nothing is deleted.
        const gcEarly = yield* relayA.gcRelayBlobs({ nowMs: T0 + 40 });
        assert.equal(gcEarly.deletedBlobHashes.length, 0);

        // After 7d grace, A deletes ONLY A's own blob and NEVER deletes B's blob.
        const gcAfter = yield* relayA.gcRelayBlobs({
          nowMs: T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 1,
        });
        expect(gcAfter.deletedBlobHashes).toEqual([hashA]);
        assert.equal(gcAfter.skippedOtherUploaderCount, 1);
        assert.isNull(yield* store.get(formatRelayBlobPath(nodeA!.memberId, idxABefore.objId)));
        assert.isNotNull(yield* store.get(formatRelayBlobPath(nodeB!.memberId, idxBBefore.objId)));

        // Re-adding identical blob content MUST allocate a brand new objId and fresh blob_cek!
        yield* nodeA!.ledger.putBlob(bytesA, T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 10);
        yield* nodeA!.ledger.authorEntry({
          ns: "skill",
          key: "skill-a-reborn",
          value: ENCODER.encode('{"slug":"skill-a-reborn"}'),
          blobHashes: [hashA],
          wallNowMs: T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 15 });
        const idxAReborn = (yield* nodeA!.ledger.getRelayBlobIndex(hashA))!;
        assert.notEqual(idxAReborn.objId, idxABefore.objId);
        assert.notEqual(bytesToBase64(idxAReborn.blobCek), bytesToBase64(idxABefore.blobCek));

        // Simulate missing blob on relay: self-heal re-uploads from local ledger under fresh objId + blob_cek!
        yield* store.delete(formatRelayBlobPath(nodeA!.memberId, idxAReborn.objId));
        const healPush = yield* relayA.pushToRelay({
          nowMs: T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 20,
          healMissingBlobs: true,
        });
        assert.equal(healPush.pushed, true);
        assert.equal(healPush.healedBlobs, 1);
        const idxAHealed = (yield* nodeA!.ledger.getRelayBlobIndex(hashA))!;
        assert.notEqual(idxAHealed.objId, idxAReborn.objId);
        assert.notEqual(bytesToBase64(idxAHealed.blobCek), bytesToBase64(idxAReborn.blobCek));

        // Peer B pulls the healed blob seamlessly.
        yield* relayB.pullFromRelay({ nowMs: T0 + 40 + RELAY_BLOB_GC_GRACE_MS + 30 });
        assert.equal(DECODER.decode((yield* nodeB!.ledger.getBlob(hashA))!), "blob-owned-by-A");
      }).pipe(Effect.scoped),
  );

  it.each([
    "169.254.169.254",
    "169.254.0.1",
    "100.100.100.200",
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fe80::1%en0",
    "fd00:ec2::254",
    "ff02::1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::ffff:100.100.100.200",
    "::ffff:127.0.0.1",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::1",
    "2002:7f00:0001::1",
  ])("blocks SSRF target IP %s", (ip) => {
    expect(isBlockedRelayIp(ip)).toBe(true);
    expect(isPrivateLanOrTailscaleIp(ip)).toBe(false);
  });

  it.effect(
    "enforces HTTPS for public hosts while allowing LAN/Tailscale HTTP MinIO and blocking IMDS redirects",
    () =>
      Effect.gen(function* () {
        // Public HTTP rejected with https_required; public HTTPS allowed.
        const publicDns = async () => [{ address: "93.184.216.34", family: 4 as const }];
        const publicHttp = yield* Effect.result(
          validateS3RelayEndpoint("http://public.example.com", { dnsLookup: publicDns }),
        );
        assert.equal(publicHttp._tag, "Failure");
        if (publicHttp._tag === "Failure") {
          assert.equal(publicHttp.failure.reason, "https_required");
        }
        const publicHttps = yield* validateS3RelayEndpoint("https://r2.example.com", {
          dnsLookup: publicDns,
        });
        assert.equal(publicHttps.isHttps, true);

        // LAN MinIO, Tailscale CGNAT, and Tailscale ULA IPv6 allowed over HTTP.
        const lanMinio = yield* validateS3RelayEndpoint("http://192.168.1.50:9000");
        assert.equal(lanMinio.isHttps, false);
        const tailscaleHttp = yield* validateS3RelayEndpoint("http://100.64.12.34:9000");
        assert.equal(tailscaleHttp.isHttps, false);
        const ulaHttp = yield* validateS3RelayEndpoint("http://[fd7a:115c:a1e0::1]:9000");
        assert.equal(ulaHttp.isHttps, false);

        // DNS rebinding to IMDS or AWS IPv6 IMDS blocked even over HTTPS.
        const imdsV4 = yield* Effect.result(
          validateS3RelayEndpoint("https://evil.example.com", {
            dnsLookup: async () => [{ address: "169.254.169.254", family: 4 as const }],
          }),
        );
        assert.equal(imdsV4._tag, "Failure");
        if (imdsV4._tag === "Failure") {
          assert.equal(imdsV4.failure.reason, "ssrf_blocked");
        }
        const imdsV6 = yield* Effect.result(
          validateS3RelayEndpoint("https://evil6.example.com", {
            dnsLookup: async () => [{ address: "fd00:ec2::254", family: 6 as const }],
          }),
        );
        assert.equal(imdsV6._tag, "Failure");
        if (imdsV6._tag === "Failure") {
          assert.equal(imdsV6.failure.reason, "ssrf_blocked");
        }

        // Redirect from mock S3 server to AWS IMDS must be blocked on redirect hop.
        const mockImdsRedirect = yield* startMockS3Server({
          redirectPrefix: "relay/trap/",
          redirectTarget: "http://169.254.169.254/latest/meta-data/",
        });
        const s3RedirectStore = createS3RelayStore({
          endpoint: mockImdsRedirect.endpoint,
          bucket: "profile-sync",
          region: "us-east-1",
          prefix: "relay",
          forcePathStyle: true,
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          allowLoopbackForTest: true,
          nowMs: () => T0,
        });
        const redirectErr = yield* Effect.result(s3RedirectStore.get("trap/secret"));
        assert.equal(redirectErr._tag, "Failure");
        if (redirectErr._tag === "Failure") {
          assert.equal(redirectErr.failure.reason, "ssrf_blocked");
        }
      }).pipe(Effect.scoped),
  );

  it("matches the official AWS S3 Signature V4 reference vector and parses RFC 7231 HTTP dates", () => {
    // Official AWS S3 SigV4 GET Object vector (2013-05-24T00:00:00Z = 1369353600000).
    const signed = signAwsSigV4Request({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      headers: { Range: "bytes=0-9" },
      bodyBytes: new Uint8Array(0),
      nowMs: 1_369_353_600_000,
    });
    expect(signed.amzDate).toBe("20130524T000000Z");
    expect(signed.signedHeaders).toBe("host;range;x-amz-content-sha256;x-amz-date");
    expect(signed.signature).toBe(
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(parseHttpDateHeaderMs("Thu, 15 Oct 2026 12:00:00 GMT")).toBe(1_792_065_600_000);
    expect(parseHttpDateHeaderMs("not-a-date")).toBeNull();
  });

  it.effect(
    "completes full S3RelayStore SigV4 roundtrip and 2-laptop sync against a live local mock S3 server",
    () =>
      Effect.gen(function* () {
        const mockS3 = yield* startMockS3Server();
        const store = createS3RelayStore({
          endpoint: mockS3.endpoint,
          bucket: "oni-relay-bucket",
          region: "auto",
          prefix: "profile-v1",
          forcePathStyle: true,
          accessKeyId: "test-access-key",
          secretAccessKey: "test-secret-key",
          allowLoopbackForTest: true,
          nowMs: () => T0,
        });

        // Plaintext HTTP S3 must NEVER trust the Date header for B1 clock telemetry.
        assert.isNull(yield* store.headDateMs!());

        const [nodeA, nodeB] = yield* createRelayFleet(pid("prof-s3-live"), [
          "s3-laptop-a",
          "s3-laptop-b",
        ]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });

        const themeBg = ENCODER.encode("png-binary-standin-for-s3-test");
        const { hash: bgHash } = yield* nodeA!.ledger.putBlob(themeBg, T0 + 5);
        yield* nodeA!.ledger.authorBatch({
          items: [
            { ns: "settings", key: "ghqCloneLayout", value: ENCODER.encode("true") },
            {
              ns: "theme",
              key: "tokyo-night",
              value: ENCODER.encode('{"name":"Tokyo Night"}'),
              blobHashes: [bgHash],
            },
          ],
          wallNowMs: T0 + 5,
          signPrivDer: nodeA!.keys.signPrivDer,
        });

        const pushA = yield* relayA.pushToRelay({ nowMs: T0 + 10 });
        assert.equal(pushA.pushed, true);
        assert.equal(pushA.uploadedBlobs, 1);

        // Verify pagination in ListObjectsV2 works (mock S3 pageSize = 2) and SigV4 auth header was sent.
        const allListed = yield* store.list("");
        assert.isAtLeast(allListed.length, 4);
        assert.isAtLeast(mockS3.authHeadersSeen.length, 4);

        const pullB = yield* relayB.pullFromRelay({ nowMs: T0 + 20 });
        assert.isAtLeast(pullB.mergedEntries, 2);
        assert.equal(pullB.downloadedBlobs, 1);
        assert.isNull(pullB.tlsDateMs);
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "ghqCloneLayout"))!.value!),
          "true",
        );
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getBlob(bgHash))!),
          "png-binary-standin-for-s3-test",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "halts contiguous head ingestion at a sequence gap, emits relay_gap after grace, and catches up via gap fill or later snapshot",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);
        const [nodeA, nodeB] = yield* createRelayFleet(pid("prof-gap"), ["member-a", "member-b"]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });

        // Head 1 (snapshot).
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "k1",
          value: ENCODER.encode('"v1"'),
          wallNowMs: T0 + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 15 });
        yield* relayB.pullFromRelay({ nowMs: T0 + 20 });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 1);

        // Head 2 and Head 3 (deltas).
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "k2",
          value: ENCODER.encode('"v2"'),
          wallNowMs: T0 + 30,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 35 });

        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "k3",
          value: ENCODER.encode('"v3"'),
          wallNowMs: T0 + 40,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 45 });

        // Withhold head 2: B must NOT advance last_seen_head_seq past 1 and must record relay_gap after grace.
        const head2Path = formatRelayHeadPath(nodeA!.memberId, 2);
        const savedHead2 = (yield* store.get(head2Path))!;
        yield* store.delete(head2Path);

        const gapPull = yield* relayB.pullFromRelay({
          nowMs: T0 + 45 + 25 * 60 * 60 * 1000,
        });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 1);
        assert.isNull(yield* nodeB!.ledger.getEntry("settings", "k3"));
        assert.equal(gapPull.withholdingWarnings.length, 1);
        assert.equal(gapPull.withholdingWarnings[0]?.missingMemberId, nodeA!.memberId);
        assert.isAtLeast((yield* nodeB!.ledger.listAttention("relay_gap")).length, 1);

        // Restore head 2: B ingests 2 and 3 contiguously.
        yield* store.put(head2Path, savedHead2);
        yield* relayB.pullFromRelay({ nowMs: T0 + 50 + 25 * 60 * 60 * 1000 });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 3);
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "k2"))!.value!),
          '"v2"',
        );
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "k3"))!.value!),
          '"v3"',
        );

        // Head 4 (delta) missing, Head 5 (snapshot) present: B catches up cleanly via snapshot!
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "k4",
          value: ENCODER.encode('"v4"'),
          wallNowMs: T0 + 60,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 65 });
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "k5",
          value: ENCODER.encode('"v5"'),
          wallNowMs: T0 + 70,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 75, forceSnapshot: true });
        yield* store.delete(formatRelayHeadPath(nodeA!.memberId, 4));

        const snapPull = yield* relayB.pullFromRelay({
          nowMs: T0 + 80 + 25 * 60 * 60 * 1000,
        });
        assert.equal(snapPull.withholdingWarnings.length, 0);
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 5);
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "k4"))!.value!),
          '"v4"',
        );
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "k5"))!.value!),
          '"v5"',
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not advance last_seen_head_seq past undecryptable head before wrap arrives and recovers from junk files + missing own wrap",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);
        const [nodeA, nodeB] = yield* createRelayFleet(pid("prof-recover"), [
          "member-a",
          "member-b",
        ]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });

        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "step1",
          value: ENCODER.encode('"one"'),
          wallNowMs: T0 + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 15 });
        yield* relayB.pullFromRelay({ nowMs: T0 + 20 });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 1);

        // Rotate key gen=2 and remove keys/member-a/2.0.json temporarily so B cannot decrypt head 2 yet.
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "step2",
          value: ENCODER.encode('"two"'),
          wallNowMs: T0 + 30,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 35, forceRotateKey: true });

        const wrap2Path = `keys/${nodeA!.memberId}/2.0.json`;
        const savedWrap2 = (yield* store.get(wrap2Path))!;
        yield* store.delete(wrap2Path);

        yield* relayB.pullFromRelay({ nowMs: T0 + 40 });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 1);
        assert.isNull(yield* nodeB!.ledger.getEntry("settings", "step2"));

        // Wrap arrives -> B decrypts head 2 on next pull.
        yield* store.put(wrap2Path, savedWrap2);
        yield* relayB.pullFromRelay({ nowMs: T0 + 45 });
        assert.equal((yield* nodeB!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq, 2);
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "step2"))!.value!),
          '"two"',
        );

        // Blocker #18: junk files + missing own wrap must recover highest headSeq and rotate keyGen+1 instead of colliding at seq 1.
        yield* store.put(`heads/${nodeA!.memberId}/junk.txt`, ENCODER.encode("not-a-head"));
        yield* store.put(`keys/${nodeA!.memberId}/garbage.bin`, ENCODER.encode("bad-key-file"));
        yield* store.delete(wrap2Path);

        const freshRelayA = createProfileRelaySync({
          store,
          ledger: nodeA!.ledger,
          keys: nodeA!.keys,
        });
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "step3",
          value: ENCODER.encode('"three"'),
          wallNowMs: T0 + 50,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const recoveredPush = yield* freshRelayA.pushToRelay({ nowMs: T0 + 55 });
        assert.equal(recoveredPush.pushed, true);
        assert.equal(recoveredPush.headSeq, 3);
        assert.equal(recoveredPush.keyGen, 3);
        assert.equal(recoveredPush.rotatedKey, true);
        assert.equal(recoveredPush.wroteSnapshot, true);

        yield* relayB.pullFromRelay({ nowMs: T0 + 60 });
        assert.equal(
          DECODER.decode((yield* nodeB!.ledger.getEntry("settings", "step3"))!.value!),
          '"three"',
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "guards against malformed peer base64, folder symlinks, unbounded S3 pagination, and remote overwrite of self-owned blob index",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempFolder();
        const outsideDir = yield* makeTempFolder();
        const store = createFolderRelayStore(dir);

        // Folder relay refuses symlinks on get/put and excludes them from list.
        const outsideFile = NodePath.join(outsideDir, "secret.txt");
        NodeFS.writeFileSync(outsideFile, "host-secret");
        NodeFS.mkdirSync(NodePath.join(dir, "heads", "evil"), { recursive: true });
        NodeFS.symlinkSync(outsideFile, NodePath.join(dir, "heads", "evil", "link.json"));

        const listed = yield* store.list("heads/");
        assert.equal(listed.includes("heads/evil/link.json"), false);
        const symGet = yield* Effect.result(store.get("heads/evil/link.json"));
        assert.equal(symGet._tag, "Failure");
        if (symGet._tag === "Failure") {
          assert.equal(symGet.failure.reason, "invalid_key");
        }
        const symPut = yield* Effect.result(
          store.put("heads/evil/link.json", ENCODER.encode("overwrite")),
        );
        assert.equal(symPut._tag, "Failure");
        if (symPut._tag === "Failure") {
          assert.equal(symPut.failure.reason, "invalid_key");
        }

        // Malformed base64 signature in peer head is skipped safely (no RangeError defect) and self-owned blob index is protected.
        const [nodeA, nodeB] = yield* createRelayFleet(pid("prof-hardening"), [
          "member-a",
          "member-b",
        ]);
        const relayA = createProfileRelaySync({ store, ledger: nodeA!.ledger, keys: nodeA!.keys });
        const relayB = createProfileRelaySync({ store, ledger: nodeB!.ledger, keys: nodeB!.keys });

        const sharedBlob = ENCODER.encode("shared-blob-content");
        const { hash: sharedHash } = yield* nodeA!.ledger.putBlob(sharedBlob, T0 + 10);
        yield* nodeA!.ledger.authorEntry({
          ns: "skill",
          key: "shared-a",
          value: ENCODER.encode('{"slug":"shared-a"}'),
          blobHashes: [sharedHash],
          wallNowMs: T0 + 10,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        yield* relayA.pushToRelay({ nowMs: T0 + 15 });
        const ownIdxBefore = (yield* nodeA!.ledger.getRelayBlobIndex(sharedHash))!;
        assert.equal(ownIdxBefore.uploaderMemberId, nodeA!.memberId);

        // B independently uploads the same blob content under B's own objId and pushes.
        yield* nodeB!.ledger.putBlob(sharedBlob, T0 + 20);
        yield* nodeB!.ledger.authorEntry({
          ns: "skill",
          key: "shared-b",
          value: ENCODER.encode('{"slug":"shared-b"}'),
          blobHashes: [sharedHash],
          wallNowMs: T0 + 20,
          signPrivDer: nodeB!.keys.signPrivDer,
        });
        yield* relayB.pushToRelay({ nowMs: T0 + 25 });

        // Drop a corrupted head with invalid base64 sigB64 for B at seq 2.
        yield* store.put(
          formatRelayHeadPath(nodeB!.memberId, 2),
          ENCODER.encode(
            JSON.stringify({
              profileId: "prof-hardening",
              memberId: nodeB!.memberId,
              headSeq: 2,
              prevHeadHash: "0".repeat(64),
              originSeqHi: 1,
              keyGen: 1,
              keyRev: 0,
              createdAtMs: T0 + 30,
              objects: [],
              peerHeads: [],
              headHash: "0".repeat(64),
              sigB64: "not!!valid@@base64",
            }),
          ),
        );

        // A pulls B: corrupted head 2 is skipped without defect, and A's self-owned blob index row is preserved!
        yield* relayA.pullFromRelay({ nowMs: T0 + 35 });
        const ownIdxAfter = (yield* nodeA!.ledger.getRelayBlobIndex(sharedHash))!;
        assert.equal(ownIdxAfter.uploaderMemberId, nodeA!.memberId);
        assert.equal(ownIdxAfter.objId, ownIdxBefore.objId);

        // S3 ListObjectsV2 pagination cap rejects unbounded paging.
        const mockS3 = yield* startMockS3Server();
        for (let i = 0; i < 6; i += 1) {
          mockS3.objects.set(`cap/obj-${i}`, ENCODER.encode("x"));
        }
        const cappedS3Store = createS3RelayStore({
          endpoint: mockS3.endpoint,
          bucket: "oni-relay-bucket",
          region: "auto",
          prefix: "cap",
          forcePathStyle: true,
          accessKeyId: "test-access-key",
          secretAccessKey: "test-secret-key",
          allowLoopbackForTest: true,
          maxListPages: 2,
          nowMs: () => T0,
        });
        const listCapRes = yield* Effect.result(cappedS3Store.list(""));
        assert.equal(listCapRes._tag, "Failure");
        if (listCapRes._tag === "Failure") {
          assert.equal(listCapRes.failure.reason, "invalid_document");
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "R2 Blockers #6, #9 & hardening: blocks MagicDNS SSRF, purges unkeptChildren, recovers wiped relay & clean seq=1 reset without false fork, prunes obsolete own heads, and ignores foreign blob uploaders",
    () =>
      Effect.gen(function* () {
        // SSRF blocks Tailscale MagicDNS IPv4 (100.100.100.100) and IPv6 (fd7a:115c:a1e0::53).
        assert.equal(isBlockedRelayIp("100.100.100.100"), true);
        assert.equal(isBlockedRelayIp("fd7a:115c:a1e0::53"), true);
        assert.equal(isPrivateLanOrTailscaleIp("100.100.100.100"), false);
        assert.equal(isPrivateLanOrTailscaleIp("fd7a:115c:a1e0::53"), false);

        // R2 Blocker #9: pullFromRelay purges entries of unkeptChildren as well as removedMembers.
        const dirPurge = yield* makeTempFolder();
        const storePurge = createFolderRelayStore(dirPurge);
        const [nodeF, nodeB, nodeX] = yield* createRelayFleet(pid("prof-r2-unkept"), [
          "member-f",
          "member-b",
          "member-x",
        ]);
        const keysS = generateMemberKeys();
        const ledgerS = yield* openProfileLedger(":memory:");
        const memberS = mid("member-s");
        yield* ledgerS.initializeProfile({
          profileId: pid("prof-r2-unkept"),
          founderMemberId: nodeF!.memberId,
          memberId: memberS,
          replicaId: rid("rep-s-1"),
          wallNowMs: T0,
        });
        const admitS = yield* nodeX!.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberAdmitKey(memberS, nodeX!.memberId),
          value: encodeMemberAdmitValue({
            memberId: memberS,
            environmentId: eid("env-s"),
            signPubKeyB64: keysS.signPubB64,
            encPubKeyB64: keysS.encPubB64,
            admittedBy: nodeX!.memberId,
            admittedAt: ISO_T0,
          }),
          wallNowMs: T0 + 5,
          signPrivDer: nodeX!.keys.signPrivDer,
        });
        yield* ledgerS.mergeBatch(yield* nodeX!.ledger.listEntries(MEMBER_NAMESPACE), {
          wallNowMs: T0 + 5,
        });
        yield* ledgerS.authorEntry({
          ns: "settings",
          key: "fromUnkeptS",
          value: ENCODER.encode('"sybil-data"'),
          wallNowMs: T0 + 10,
          signPrivDer: keysS.signPrivDer,
        });
        const relayF = createProfileRelaySync({
          store: storePurge,
          ledger: nodeF!.ledger,
          keys: nodeF!.keys,
        });
        const relayB = createProfileRelaySync({
          store: storePurge,
          ledger: nodeB!.ledger,
          keys: nodeB!.keys,
        });
        const relayX = createProfileRelaySync({
          store: storePurge,
          ledger: nodeX!.ledger,
          keys: nodeX!.keys,
        });
        const relayS = createProfileRelaySync({
          store: storePurge,
          ledger: ledgerS,
          keys: keysS,
        });
        yield* relayX.pushToRelay({ nowMs: T0 + 12 });
        yield* relayS.pushToRelay({ nowMs: T0 + 14 });
        yield* relayB.pullFromRelay({ nowMs: T0 + 20 });
        assert.isNotNull(yield* nodeB!.ledger.getEntry("settings", "fromUnkeptS"));

        // Founder F pulls X's admit of S, then removes X without keeping S and pushes.
        yield* relayF.pullFromRelay({ nowMs: T0 + 22 });
        assert.isNotNull(yield* nodeF!.ledger.getEntry(MEMBER_NAMESPACE, admitS.key));
        yield* nodeF!.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(nodeX!.memberId, nodeF!.memberId),
          value: encodeMemberRemovedValue({
            removedBy: nodeF!.memberId,
            keepAdmitted: [],
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 30,
          signPrivDer: nodeF!.keys.signPrivDer,
        });
        yield* relayF.pushToRelay({ nowMs: T0 + 35 });

        // B pulls F's removal of X -> S becomes an unkeptChild and S's entry MUST be purged on B!
        yield* relayB.pullFromRelay({ nowMs: T0 + 40 });
        assert.isNull(yield* nodeB!.ledger.getEntry("settings", "fromUnkeptS"));

        // R2 Blocker #6 + head pruning: relay wipe recovery advances past localSelfState and reader re-baselines cleanly.
        const dirReset = yield* makeTempFolder();
        const storeReset = createFolderRelayStore(dirReset);
        const [nodeA, nodePeer] = yield* createRelayFleet(pid("prof-r2-reset"), [
          "member-a",
          "member-p",
        ]);
        const relayA = createProfileRelaySync({
          store: storeReset,
          ledger: nodeA!.ledger,
          keys: nodeA!.keys,
        });
        const relayP = createProfileRelaySync({
          store: storeReset,
          ledger: nodePeer!.ledger,
          keys: nodePeer!.keys,
        });

        // Push heads 1 (snap), 2 (delta), 3 (delta), 4 (snap) and verify obsolete delta heads < 3 are pruned.
        for (let i = 1; i <= 4; i += 1) {
          yield* nodeA!.ledger.authorEntry({
            ns: "settings",
            key: `k${i}`,
            value: ENCODER.encode(`"v${i}"`),
            wallNowMs: T0 + i * 10,
            signPrivDer: nodeA!.keys.signPrivDer,
          });
          yield* relayA.pushToRelay({
            nowMs: T0 + i * 10 + 5,
            ...(i === 4 ? { forceSnapshot: true } : {}),
          });
        }
        const headsAfterSnap = yield* storeReset.list(`heads/${nodeA!.memberId}/`);
        assert.equal(headsAfterSnap.includes(formatRelayHeadPath(nodeA!.memberId, 1)), false);
        assert.equal(headsAfterSnap.includes(formatRelayHeadPath(nodeA!.memberId, 2)), false);
        assert.equal(headsAfterSnap.includes(formatRelayHeadPath(nodeA!.memberId, 4)), true);

        const pullBeforeWipe = yield* relayP.pullFromRelay({ nowMs: T0 + 100 });
        assert.equal(pullBeforeWipe.cloneDetected, false);
        assert.equal(
          (yield* nodePeer!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq,
          4,
        );

        // Wipe the entire relay directory, restart relayA (fresh instance), push new entry:
        // recoverOwnRelayState must advance past localSelfState (4 -> 5) with prevHeadHash=ZERO_HASH + snapshot!
        NodeFS.rmSync(dirReset, { recursive: true, force: true });
        NodeFS.mkdirSync(dirReset, { recursive: true });
        const relayARestarted = createProfileRelaySync({
          store: storeReset,
          ledger: nodeA!.ledger,
          keys: nodeA!.keys,
        });
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "afterWipe",
          value: ENCODER.encode('"recovered"'),
          wallNowMs: T0 + 200,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const wipedPush = yield* relayARestarted.pushToRelay({ nowMs: T0 + 205 });
        assert.equal(wipedPush.pushed, true);
        assert.equal(wipedPush.headSeq, 5);
        assert.equal(wipedPush.wroteSnapshot, true);

        const pullAfterWipe = yield* relayP.pullFromRelay({ nowMs: T0 + 210 });
        assert.equal(pullAfterWipe.cloneDetected, false);
        assert.equal((yield* nodePeer!.ledger.listAttention("duplicate_replica")).length, 0);
        assert.equal(
          (yield* nodePeer!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq,
          5,
        );
        assert.equal(
          DECODER.decode((yield* nodePeer!.ledger.getEntry("settings", "afterWipe"))!.value!),
          '"recovered"',
        );

        // Reader clean relay bucket reset at head_seq = 1 with signed snapshot re-baselines without false fork alarm!
        const dirFreshBucket = yield* makeTempFolder();
        const storeFreshBucket = createFolderRelayStore(dirFreshBucket);
        // Simulate A starting at head_seq = 1 on a switched bucket (resetting A's own relay_peer_state to 0).
        yield* nodeA!.ledger.upsertRelayPeerState({
          memberId: nodeA!.memberId,
          lastSeenHeadSeq: 0,
          lastSeenHeadHash: "0".repeat(64),
          lastSeenAt: T0 + 300,
        });
        const relayAFreshBucket = createProfileRelaySync({
          store: storeFreshBucket,
          ledger: nodeA!.ledger,
          keys: nodeA!.keys,
        });
        yield* nodeA!.ledger.authorEntry({
          ns: "settings",
          key: "onFreshBucket",
          value: ENCODER.encode('"bucket-2"'),
          wallNowMs: T0 + 310,
          signPrivDer: nodeA!.keys.signPrivDer,
        });
        const freshBucketPush = yield* relayAFreshBucket.pushToRelay({ nowMs: T0 + 315 });
        assert.equal(freshBucketPush.headSeq, 1);
        assert.equal(freshBucketPush.wroteSnapshot, true);

        const relayPFreshBucket = createProfileRelaySync({
          store: storeFreshBucket,
          ledger: nodePeer!.ledger,
          keys: nodePeer!.keys,
        });
        const pullFreshBucket = yield* relayPFreshBucket.pullFromRelay({ nowMs: T0 + 320 });
        assert.equal(pullFreshBucket.cloneDetected, false);
        assert.equal((yield* nodePeer!.ledger.listAttention("duplicate_replica")).length, 0);
        assert.equal(
          (yield* nodePeer!.ledger.getRelayPeerState(nodeA!.memberId))?.lastSeenHeadSeq,
          1,
        );
        assert.equal(
          DECODER.decode((yield* nodePeer!.ledger.getEntry("settings", "onFreshBucket"))!.value!),
          '"bucket-2"',
        );

        // Foreign uploaderMemberId claim in a peer's head is ignored and never inserted into relay_blob_index.
        const dirForeign = yield* makeTempFolder();
        const storeForeign = createFolderRelayStore(dirForeign);
        const [fA, fB, fC] = yield* createRelayFleet(pid("prof-r2-foreign"), [
          "member-a",
          "member-b",
          "member-c",
        ]);
        const rFA = createProfileRelaySync({
          store: storeForeign,
          ledger: fA!.ledger,
          keys: fA!.keys,
        });
        const rFB = createProfileRelaySync({
          store: storeForeign,
          ledger: fB!.ledger,
          keys: fB!.keys,
        });
        const rFC = createProfileRelaySync({
          store: storeForeign,
          ledger: fC!.ledger,
          keys: fC!.keys,
        });
        const { hash: foreignBlobHash } = yield* fA!.ledger.putBlob(
          ENCODER.encode("owned-by-a"),
          T0 + 10,
        );
        yield* fA!.ledger.authorEntry({
          ns: "skill",
          key: "a-skill",
          value: ENCODER.encode('{"slug":"a-skill"}'),
          blobHashes: [foreignBlobHash],
          wallNowMs: T0 + 10,
          signPrivDer: fA!.keys.signPrivDer,
        });
        yield* rFA.pushToRelay({ nowMs: T0 + 15 });
        yield* rFB.pullFromRelay({ nowMs: T0 + 20 });
        // B's snapshot re-lists A's blob with uploaderMemberId = member-a (foreign to peer B).
        yield* rFB.pushToRelay({ nowMs: T0 + 25, forceSnapshot: true });
        // Remove A's head so C only sees B's foreign uploaderMemberId claim.
        yield* storeForeign.delete(formatRelayHeadPath(fA!.memberId, 1));
        yield* rFC.pullFromRelay({ nowMs: T0 + 30 });
        assert.isNull(yield* fC!.ledger.getRelayBlobIndex(foreignBlobHash));
      }).pipe(Effect.scoped),
  );
});
