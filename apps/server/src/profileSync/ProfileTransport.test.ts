// oxlint-disable effecttsgo/node-builtin-import -- Tests send a raw HTTP upgrade probe to verify /profile-sync rejects RPC tokens.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CLIENT_VERSION_HEADER,
  CLIENT_VERSION_QUERY_PARAM,
  PROFILE_SYNC_CAPABILITY_PERSISTENT_V1,
  type EnvironmentId,
  type IsoDateTime,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
} from "@onicode/contracts";
import packageJson from "../../package.json" with { type: "json" };
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { HttpRouter, HttpServer } from "effect/http";

import { createClockStateTracker } from "./ProfileClock.ts";
import { type MemberKeyPair, generateMemberKeys } from "./ProfileCrypto.ts";
import { type ProfileLedger, openProfileLedger } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  buildReplicaSuccessionPayload,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  encodeMemberReplicaValue,
  encodeMemberSelfValue,
  memberAdmitKey,
  memberRemovedKey,
  memberReplicaKey,
  memberSelfKey,
} from "./ProfileMembership.ts";
import {
  PROFILE_SYNC_MAX_PRE_AUTH_PER_IP,
  PROFILE_SYNC_PATH,
  PROFILE_SYNC_PERSISTENT_PATH,
  PROFILE_SYNC_PIPE_PATH,
  type SyncByteStream,
  createBlindBinaryPipe,
  createMemoryByteStreamPair,
  createOfferRouteRegistry,
  createProfileDialer,
  createProfilePipeHub,
  createSessionRegistry,
  dialProfileSyncWebSocket,
  isProfileSyncUpgradePath,
  makeProfileSyncRouteLayer,
  pipeRoleFor,
  runSigmaHandshakeInitiator,
  runSigmaHandshakeResponder,
  startPersistentSyncSession,
  syncSession,
  tryWireToEntry,
  tryWireToWithdrawal,
  validateOfferedLoopbackUrl,
} from "./ProfileTransport.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const T0 = 1_760_000_000_000;
const ISO_T0 = "2026-10-15T12:00:00.000Z" as IsoDateTime;

const pid = (value: string) => value as ProfileId;
const mid = (value: string) => value as ProfileMemberId;
const rid = (value: string) => value as ProfileReplicaId;
const eid = (value: string) => value as EnvironmentId;

interface TestPeer {
  readonly memberId: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly environmentId: EnvironmentId;
  readonly keys: MemberKeyPair;
  readonly ledger: ProfileLedger["Service"];
}

// Test fixture helper shares the enclosing test span.
const createPairedPeers = Effect.fnUntraced(function* (input: {
  readonly profileId: ProfileId;
  readonly peerIds?: readonly [ProfileMemberId, ProfileMemberId];
  readonly wallNowMs?: number;
}) {
  const [memberA, memberB] = input.peerIds ?? [mid("member-a"), mid("member-b")];
  const nowMs = input.wallNowMs ?? T0;
  const keysA = generateMemberKeys();
  const keysB = generateMemberKeys();
  const ledgerA = yield* openProfileLedger(":memory:");
  const ledgerB = yield* openProfileLedger(":memory:");

  yield* ledgerA.initializeProfile({
    profileId: input.profileId,
    founderMemberId: memberA,
    memberId: memberA,
    replicaId: rid(`rep-${memberA}-1`),
    wallNowMs: nowMs,
  });
  yield* ledgerB.initializeProfile({
    profileId: input.profileId,
    founderMemberId: memberA,
    memberId: memberB,
    replicaId: rid(`rep-${memberB}-1`),
    wallNowMs: nowMs,
  });

  const admitEntries = yield* ledgerA.authorBatch({
    items: [
      {
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(memberA, memberA),
        value: encodeMemberAdmitValue({
          memberId: memberA,
          environmentId: eid(`env-${memberA}`),
          signPubKeyB64: keysA.signPubB64,
          encPubKeyB64: keysA.encPubB64,
          admittedBy: memberA,
          admittedAt: ISO_T0,
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(memberB, memberA),
        value: encodeMemberAdmitValue({
          memberId: memberB,
          environmentId: eid(`env-${memberB}`),
          signPubKeyB64: keysB.signPubB64,
          encPubKeyB64: keysB.encPubB64,
          admittedBy: memberA,
          admittedAt: ISO_T0,
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberReplicaKey(memberA),
        value: encodeMemberReplicaValue(
          buildReplicaSuccessionPayload({
            newReplicaId: rid(`rep-${memberA}-1`),
            succeedsReplicaId: null,
            createdAt: ISO_T0,
          }),
        ),
      },
    ],
    wallNowMs: nowMs,
    signPrivDer: keysA.signPrivDer,
  });

  for (const entry of admitEntries) {
    yield* ledgerB.mergeEntry(entry, { wallNowMs: nowMs });
  }

  const replicaB = yield* ledgerB.authorEntry({
    ns: MEMBER_NAMESPACE,
    key: memberReplicaKey(memberB),
    value: encodeMemberReplicaValue(
      buildReplicaSuccessionPayload({
        newReplicaId: rid(`rep-${memberB}-1`),
        succeedsReplicaId: null,
        createdAt: ISO_T0,
      }),
    ),
    wallNowMs: nowMs + 1,
    signPrivDer: keysB.signPrivDer,
  });
  yield* ledgerA.mergeEntry(replicaB, { wallNowMs: nowMs + 1 });

  const peerA: TestPeer = {
    memberId: memberA,
    replicaId: rid(`rep-${memberA}-1`),
    environmentId: eid(`env-${memberA}`),
    keys: keysA,
    ledger: ledgerA,
  };
  const peerB: TestPeer = {
    memberId: memberB,
    replicaId: rid(`rep-${memberB}-1`),
    environmentId: eid(`env-${memberB}`),
    keys: keysB,
    ledger: ledgerB,
  };
  return [peerA, peerB] as const;
});

function rawHttpStatus(url: string, headers: Readonly<Record<string, string>>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(url, { method: "GET", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("ProfileTransport", () => {
  it.effect(
    "runs live 2-server SIGMA-I WebSocket handshake, bidirectional sync, unknown-namespace opaque blob relay, clock offset, and boot high-water check",
    () =>
      Effect.gen(function* () {
        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-ws-live") });

        const skillBytes = ENCODER.encode("#!/bin/sh\necho hello-from-A\n");
        const { hash: skillHash } = yield* peerA.ledger.putBlob(skillBytes, T0 + 10);
        yield* peerA.ledger.authorEntry({
          ns: "skill",
          key: "deploy-helper",
          value: ENCODER.encode('{"slug":"deploy-helper"}'),
          blobHashes: [skillHash],
          wallNowMs: T0 + 10,
          signPrivDer: peerA.keys.signPrivDer,
        });

        // Unknown future namespace with blob tests Forward-Compat Floor opaque sync over the wire.
        const futureBlob = ENCODER.encode("opaque-future-v2-artifact");
        const { hash: futureHash } = yield* peerB.ledger.putBlob(futureBlob, T0 + 20);
        yield* peerB.ledger.authorBatch({
          items: [
            {
              ns: "settings",
              key: "defaultTheme",
              value: ENCODER.encode('"gruvbox"'),
            },
            {
              ns: "future-v2-widgets",
              key: "dashboard",
              value: ENCODER.encode('{"layout":"grid"}'),
              blobHashes: [futureHash],
            },
          ],
          wallNowMs: T0 + 20,
          signPrivDer: peerB.keys.signPrivDer,
        });

        const clockA = createClockStateTracker();
        const clockB = createClockStateTracker();

        const routeLayer = makeProfileSyncRouteLayer(() =>
          Effect.succeed({
            ledger: peerB.ledger,
            keys: peerB.keys,
            sessionOptions: {
              clockTracker: clockB,
              wallNowMs: () => T0 + 200_000,
            },
          }),
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const baseUrl = HttpServer.formatAddress(server.address);

        // Dial peer B over a real loopback WebSocket at /profile-sync.
        const clientStream = yield* dialProfileSyncWebSocket(baseUrl);
        const resultA = yield* syncSession(clientStream, "initiator", peerA.ledger, peerA.keys, {
          clockTracker: clockA,
          wallNowMs: () => T0 + 500_000,
        });

        assert.equal(resultA.peerMemberId, peerB.memberId);
        assert.equal(resultA.peerReplicaId, peerB.replicaId);
        assert.equal(resultA.clockReport.sourceKind, "sigma_peer");
        assert.equal(resultA.clockReport.reportedRemoteWallMs, T0 + 200_000);
        assert.equal(resultA.clockReport.observedLocalWallMs, T0 + 500_000);
        assert.equal(clockA.listReports().length, 1);

        // Verify full bidirectional convergence of entries and blobs including unknown namespace.
        const themeOnA = yield* peerA.ledger.getEntry("settings", "defaultTheme");
        assert.isNotNull(themeOnA);
        assert.equal(DECODER.decode(themeOnA!.value!), '"gruvbox"');

        const futureOnA = yield* peerA.ledger.getEntry("future-v2-widgets", "dashboard");
        assert.isNotNull(futureOnA);
        assert.deepEqual(futureOnA!.blobHashes, [futureHash]);
        const syncedFutureBlob = yield* peerA.ledger.getBlob(futureHash);
        assert.isNotNull(syncedFutureBlob);
        assert.equal(DECODER.decode(syncedFutureBlob!), "opaque-future-v2-artifact");

        const skillOnB = yield* peerB.ledger.getEntry("skill", "deploy-helper");
        assert.isNotNull(skillOnB);
        const syncedSkillBlob = yield* peerB.ledger.getBlob(skillHash);
        assert.isNotNull(syncedSkillBlob);
        assert.equal(DECODER.decode(syncedSkillBlob!), "#!/bin/sh\necho hello-from-A\n");

        // Second session verifies boot high-water check reports peer's observed origin_seq for peer A.
        const profileA = (yield* peerA.ledger.getProfile())!;
        const secondStream = yield* dialProfileSyncWebSocket(baseUrl);
        const secondResult = yield* syncSession(
          secondStream,
          "initiator",
          peerA.ledger,
          peerA.keys,
          { wallNowMs: () => T0 + 501_000 },
        );
        assert.equal(secondResult.peerObservedOurMaxSeq, profileA.nextOriginSeq - 1);

        // Reject RPC bearer token / wsTicket on /profile-sync even on loopback.
        const forbiddenStatus = yield* Effect.promise(() =>
          rawHttpStatus(`${baseUrl}${PROFILE_SYNC_PATH}?wsTicket=fake-rpc-ticket`, {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          }),
        );
        assert.equal(forbiddenStatus, 403);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects mismatched profileId, unknown or removed members, and oversized blobs without dropping connection",
    () =>
      Effect.gen(function* () {
        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-auth-check") });

        // Oversized blob rejected gracefully without dropping the session.
        const oversizedBytes = new Uint8Array(2048).fill(0x61);
        const smallBytes = ENCODER.encode("small-ok-blob");
        const { hash: bigHash } = yield* peerA.ledger.putBlob(oversizedBytes, T0 + 1);
        const { hash: smallHash } = yield* peerA.ledger.putBlob(smallBytes, T0 + 1);
        yield* peerA.ledger.authorBatch({
          items: [
            {
              ns: "skill",
              key: "oversized-skill",
              value: ENCODER.encode('{"slug":"oversized-skill"}'),
              blobHashes: [bigHash],
            },
            {
              ns: "skill",
              key: "small-skill",
              value: ENCODER.encode('{"slug":"small-skill"}'),
              blobHashes: [smallHash],
            },
          ],
          wallNowMs: T0 + 2,
          signPrivDer: peerA.keys.signPrivDer,
        });

        const [streamA, streamB] = createMemoryByteStreamPair();
        const [resA, resB] = yield* Effect.all(
          [
            syncSession(streamA, "initiator", peerA.ledger, peerA.keys, {
              wallNowMs: () => T0 + 10,
              maxBlobBytes: 1024,
            }),
            syncSession(streamB, "responder", peerB.ledger, peerB.keys, {
              wallNowMs: () => T0 + 10,
              maxBlobBytes: 1024,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(resA.peerMemberId, peerB.memberId);
        assert.equal(resB.rejectedBlobs.length, 1);
        assert.equal(resB.rejectedBlobs[0]?.hash, bigHash);
        assert.equal(resB.rejectedBlobs[0]?.reason, "too_large");
        assert.isNull(yield* peerB.ledger.getBlob(bigHash));
        assert.isNotNull(yield* peerB.ledger.getBlob(smallHash));
        const tooLargeAttention = yield* peerB.ledger.listAttention("too_large");
        assert.equal(tooLargeAttention.length, 1);

        // Remove peerB from peerA's roster; SIGMA-I must reject removed peer immediately.
        yield* peerA.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberRemovedKey(peerB.memberId, peerA.memberId),
          value: encodeMemberRemovedValue({
            removedBy: peerA.memberId,
            keepAdmitted: [],
            reason: "revoked",
            removedAt: ISO_T0,
          }),
          wallNowMs: T0 + 20,
          signPrivDer: peerA.keys.signPrivDer,
        });

        const [revStreamA, revStreamB] = createMemoryByteStreamPair();
        const [revA, revB] = yield* Effect.all(
          [
            Effect.result(
              syncSession(revStreamA, "responder", peerA.ledger, peerA.keys, {
                wallNowMs: () => T0 + 25,
              }),
            ),
            Effect.result(
              syncSession(revStreamB, "initiator", peerB.ledger, peerB.keys, {
                wallNowMs: () => T0 + 25,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(revA._tag, "Failure");
        assert.equal(revB._tag, "Failure");
        if (revA._tag === "Failure") {
          assert.equal(revA.failure.reason, "unauthorized_member");
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "validates RAM-only SSH offerRoute, dials via ProfileDialer, and stops dialing once expired",
    () =>
      Effect.gen(function* () {
        // Strict loopback validation: reject public hosts, HTTPS, paths, credentials, and missing ports.
        assert.isTrue(Result.isSuccess(validateOfferedLoopbackUrl("http://127.0.0.1:41234")));
        assert.isTrue(Result.isSuccess(validateOfferedLoopbackUrl("http://[::1]:41234")));
        assert.isTrue(Result.isFailure(validateOfferedLoopbackUrl("https://127.0.0.1:41234")));
        assert.isTrue(Result.isFailure(validateOfferedLoopbackUrl("http://192.168.1.5:41234")));
        assert.isTrue(Result.isFailure(validateOfferedLoopbackUrl("http://127.0.0.1:41234/extra")));
        assert.isTrue(
          Result.isFailure(validateOfferedLoopbackUrl("http://user:pass@127.0.0.1:41234")),
        );
        assert.isTrue(Result.isFailure(validateOfferedLoopbackUrl("http://127.0.0.1")));

        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-ssh-route") });
        // Peer B is NOT always_on and has empty origins_json (reachable only via RAM offerRoute).
        const selfB = yield* peerB.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberSelfKey(peerB.memberId),
          value: encodeMemberSelfValue({
            label: "SSH Workstation",
            platform: { os: "linux", arch: "x64" },
            alwaysOn: false,
            origins: [],
          }),
          wallNowMs: T0 + 5,
          signPrivDer: peerB.keys.signPrivDer,
        });
        yield* peerA.ledger.mergeEntry(selfB, { wallNowMs: T0 + 5 });
        yield* peerB.ledger.authorEntry({
          ns: "settings",
          key: "branchNamePrefix",
          value: ENCODER.encode('"ssh/"'),
          wallNowMs: T0 + 6,
          signPrivDer: peerB.keys.signPrivDer,
        });

        const routeLayer = makeProfileSyncRouteLayer(() =>
          Effect.succeed({
            ledger: peerB.ledger,
            keys: peerB.keys,
            sessionOptions: { wallNowMs: () => T0 + 50 },
          }),
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const sshLoopbackUrl = HttpServer.formatAddress(server.address).replace(
          "localhost",
          "127.0.0.1",
        );

        const offerRoutes = createOfferRouteRegistry();
        const dialer = createProfileDialer({
          ledger: peerA.ledger,
          keys: peerA.keys,
          offerRoutes,
          sessionOptions: { wallNowMs: () => T0 + 50 },
        });

        // Without an offered route, peer B is not dialed.
        const beforeOffer = yield* dialer.reconcileNow({ nowMs: T0 + 10 });
        assert.equal(beforeOffer.length, 0);

        // Offer RAM-only loopback route with 30s TTL.
        yield* offerRoutes.offerRoute({
          memberId: peerB.memberId,
          url: sshLoopbackUrl,
          ttlMs: 30_000,
          nowMs: T0 + 10,
        });

        const outcomes = yield* dialer.reconcileNow({ nowMs: T0 + 20 });
        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0]?.ok, true);
        assert.equal(outcomes[0]?.url, sshLoopbackUrl);

        const syncedEntry = yield* peerA.ledger.getEntry("settings", "branchNamePrefix");
        assert.isNotNull(syncedEntry);
        assert.equal(DECODER.decode(syncedEntry!.value!), '"ssh/"');

        // Confirm offered route was NEVER written into member/<B>/self in SQLite.
        const storedSelfB = yield* peerA.ledger.getEntry(
          MEMBER_NAMESPACE,
          memberSelfKey(peerB.memberId),
        );
        assert.isNotNull(storedSelfB);
        assert.equal(DECODER.decode(storedSelfB!.value!).includes(sshLoopbackUrl), false);

        // After TTL expiry, the RAM-only route is pruned and no longer dialed.
        assert.isNull(yield* offerRoutes.getRoute(peerB.memberId, T0 + 40_001));
        const afterExpiry = yield* dialer.reconcileNow({ nowMs: T0 + 40_001 });
        assert.equal(afterExpiry.length, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "syncs end-to-end through Blind SIGMA-I Pipe, enforces limits, and rejects cross-profile bridging on frame 1",
    () =>
      Effect.gen(function* () {
        // Lexicographic role tie-break: smaller memberId is always initiator.
        assert.equal(Result.getOrThrow(pipeRoleFor(mid("member-a"), mid("member-b"))), "initiator");
        assert.equal(Result.getOrThrow(pipeRoleFor(mid("member-b"), mid("member-a"))), "responder");
        assert.isTrue(Result.isFailure(pipeRoleFor(mid("member-a"), mid("member-a"))));

        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-pipe-ok") });
        // Include a blob larger than chunk size to verify chunked transfer under 1 MiB pipe frame cap.
        const largeBlob = new Uint8Array(96 * 1024).fill(0x5a);
        const { hash: largeHash } = yield* peerA.ledger.putBlob(largeBlob, T0 + 5);
        yield* peerA.ledger.authorEntry({
          ns: "theme",
          key: "night-owl",
          value: ENCODER.encode('{"name":"Night Owl"}'),
          blobHashes: [largeHash],
          wallNowMs: T0 + 5,
          signPrivDer: peerA.keys.signPrivDer,
        });
        yield* peerB.ledger.authorEntry({
          ns: "settings",
          key: "wordWrap",
          value: ENCODER.encode("true"),
          wallNowMs: T0 + 6,
          signPrivDer: peerB.keys.signPrivDer,
        });

        const hubA = createProfilePipeHub({ maxFrameBytes: 64 * 1024 });
        const hubB = createProfilePipeHub({ maxFrameBytes: 64 * 1024 });
        const [serverEndA, desktopEndA] = createMemoryByteStreamPair();
        const [serverEndB, desktopEndB] = createMemoryByteStreamPair();

        const [pipeStats, resA, resB] = yield* Effect.all(
          [
            createBlindBinaryPipe(desktopEndA, desktopEndB, { maxFrameBytes: 64 * 1024 }),
            hubA.runServerPipe(serverEndA, peerB.memberId, peerA.ledger, peerA.keys, {
              wallNowMs: () => T0 + 100,
              maxChunkBytes: 24 * 1024,
            }),
            hubB.runServerPipe(serverEndB, peerA.memberId, peerB.ledger, peerB.keys, {
              wallNowMs: () => T0 + 100,
              maxChunkBytes: 24 * 1024,
            }),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(resA.role, "initiator");
        assert.equal(resB.role, "responder");
        assert.isAbove(pipeStats.framesAtoB, 0);
        assert.isAbove(pipeStats.framesBtoA, 0);
        assert.equal(hubA.activePipeCount(), 0);
        assert.equal(hubB.activePipeCount(), 0);

        const syncedBlobOnB = yield* peerB.ledger.getBlob(largeHash);
        assert.isNotNull(syncedBlobOnB);
        assert.equal(syncedBlobOnB!.byteLength, largeBlob.byteLength);
        const wordWrapOnA = yield* peerA.ledger.getEntry("settings", "wordWrap");
        assert.isNotNull(wordWrapOnA);
        assert.equal(DECODER.decode(wordWrapOnA!.value!), "true");

        // Cross-profile Blind Pipe MUST fail SIGMA-I on frame 1 (profile_mismatch).
        const [crossA] = yield* createPairedPeers({
          profileId: pid("prof-alpha"),
          peerIds: [mid("member-a"), mid("member-b")],
        });
        const [, crossB] = yield* createPairedPeers({
          profileId: pid("prof-beta"),
          peerIds: [mid("member-a"), mid("member-b")],
        });

        const [xServerA, xDesktopA] = createMemoryByteStreamPair();
        const [xServerB, xDesktopB] = createMemoryByteStreamPair();
        const [xPipeStats, xResA, xResB] = yield* Effect.all(
          [
            createBlindBinaryPipe(xDesktopA, xDesktopB),
            Effect.result(
              hubA.runServerPipe(xServerA, crossB.memberId, crossA.ledger, crossA.keys, {
                wallNowMs: () => T0 + 200,
              }),
            ),
            Effect.result(
              hubB.runServerPipe(xServerB, crossA.memberId, crossB.ledger, crossB.keys, {
                wallNowMs: () => T0 + 200,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(xResA._tag, "Failure");
        assert.equal(xResB._tag, "Failure");
        if (xResA._tag === "Failure") {
          assert.equal(xResA.failure.reason, "profile_mismatch");
        }
        if (xResB._tag === "Failure") {
          assert.equal(xResB.failure.reason, "profile_mismatch");
        }
        // Only the 1 initial hello frame + 1 reject frame ever crossed the blind bridge.
        assert.equal(xPipeStats.framesAtoB, 1);

        // Enforce blind pipe maxFrameBytes limit.
        const [limEndA, limBridgeA] = createMemoryByteStreamPair();
        const [limEndB, limBridgeB] = createMemoryByteStreamPair();
        const oversizedFrameRes = yield* Effect.all(
          [
            Effect.result(createBlindBinaryPipe(limBridgeA, limBridgeB, { maxFrameBytes: 128 })),
            Effect.sync(() => {
              limEndA.send(new Uint8Array(256).fill(1));
            }),
          ],
          { concurrency: "unbounded" },
        );
        const pipeErr = oversizedFrameRes[0];
        assert.equal(pipeErr._tag, "Failure");
        if (pipeErr._tag === "Failure") {
          assert.equal(pipeErr.failure.reason, "pipe_frame_too_large");
        }
        limEndB.close();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "flags duplicate_replica attention when two concurrent sessions connect with the same replicaId",
    () =>
      Effect.gen(function* () {
        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-dup-session") });
        const listenerRegistry = createSessionRegistry();
        const duplicateEvents: Array<{
          readonly memberId: ProfileMemberId;
          readonly replicaId: ProfileReplicaId;
        }> = [];

        const [client1, server1] = createMemoryByteStreamPair();
        const [client2, server2] = createMemoryByteStreamPair();

        const [handleS1, handleC1] = yield* Effect.all(
          [
            startPersistentSyncSession(server1, "responder", peerA.ledger, peerA.keys, {
              sessionRegistry: listenerRegistry,
              wallNowMs: () => T0 + 100,
              onDuplicateReplica: (ev) => duplicateEvents.push(ev),
            }),
            startPersistentSyncSession(client1, "initiator", peerB.ledger, peerB.keys, {
              wallNowMs: () => T0 + 100,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(handleS1.initialSync.duplicateReplicaDetected, false);
        assert.equal(listenerRegistry.isMemberConnected(peerB.memberId), true);

        // A cloned machine sharing peerB's replicaId connects concurrently to the same listener.
        const [handleS2, handleC2] = yield* Effect.all(
          [
            startPersistentSyncSession(server2, "responder", peerA.ledger, peerA.keys, {
              sessionRegistry: listenerRegistry,
              wallNowMs: () => T0 + 110,
              onDuplicateReplica: (ev) => duplicateEvents.push(ev),
            }),
            startPersistentSyncSession(client2, "initiator", peerB.ledger, peerB.keys, {
              wallNowMs: () => T0 + 110,
            }),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(handleS2.initialSync.duplicateReplicaDetected, true);
        assert.equal(duplicateEvents.length, 1);
        assert.equal(duplicateEvents[0]?.replicaId, peerB.replicaId);

        const attention = yield* peerA.ledger.listAttention("duplicate_replica");
        assert.equal(attention.length, 1);
        expect(attention[0]?.detailJson).toContain("concurrent_replica_session");

        yield* handleC1.close();
        yield* handleS1.close();
        yield* handleC2.close();
        yield* handleS2.close();
      }).pipe(Effect.scoped),
  );

  it.effect("verifies responder proves identity before initiator discloses sigI", () =>
    Effect.gen(function* () {
      const keysI = generateMemberKeys();
      const realR = generateMemberKeys();
      const impostorR = generateMemberKeys();
      const [streamI, streamR] = createMemoryByteStreamPair();

      const [resI, resR] = yield* Effect.all(
        [
          Effect.result(
            runSigmaHandshakeInitiator(streamI, {
              profileId: pid("prof-order"),
              localMemberId: mid("member-i"),
              keys: keysI,
              wallNowMs: T0,
              resolveActiveMember: (id) =>
                id === mid("member-r") ? { memberId: id, signPubKeyB64: realR.signPubB64 } : null,
            }),
          ),
          Effect.result(
            runSigmaHandshakeResponder(streamR, {
              profileId: pid("prof-order"),
              localMemberId: mid("member-r"),
              keys: impostorR,
              wallNowMs: T0,
              resolveActiveMember: (id) =>
                id === mid("member-i") ? { memberId: id, signPubKeyB64: keysI.signPubB64 } : null,
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(resI._tag, "Failure");
      assert.equal(resR._tag, "Failure");
      if (resI._tag === "Failure") {
        assert.equal(resI.failure.reason, "invalid_signature");
      }
      if (resR._tag === "Failure") {
        assert.equal(resR.failure.reason, "invalid_signature");
      }
    }),
  );

  it.effect(
    "authenticates responderWallMs and initiatorWallMs inside SIGMA-I transcript so MITM clock tampering fails",
    () =>
      Effect.gen(function* () {
        const keysI = generateMemberKeys();
        const keysR = generateMemberKeys();

        const wrapMutateOutgoing = (
          inner: SyncByteStream,
          mutate: (msg: Record<string, unknown>) => void,
        ): SyncByteStream => ({
          ...inner,
          send: (bytes) => {
            try {
              const parsed = JSON.parse(DECODER.decode(bytes)) as Record<string, unknown>;
              mutate(parsed);
              inner.send(ENCODER.encode(JSON.stringify(parsed)));
            } catch {
              inner.send(bytes);
            }
          },
        });

        // Case 1: MITM modifies serverWallMs in server_auth -> initiator rejects signature.
        const [s1I, s1R] = createMemoryByteStreamPair();
        const tamperedR = wrapMutateOutgoing(s1R, (msg) => {
          if (msg.type === "server_auth" && typeof msg.serverWallMs === "number") {
            msg.serverWallMs += 120_000;
          }
        });
        const [r1I, r1R] = yield* Effect.all(
          [
            Effect.result(
              runSigmaHandshakeInitiator(s1I, {
                profileId: pid("prof-clock-mitm"),
                localMemberId: mid("member-i"),
                keys: keysI,
                wallNowMs: T0,
                resolveActiveMember: (id) =>
                  id === mid("member-r") ? { memberId: id, signPubKeyB64: keysR.signPubB64 } : null,
              }),
            ),
            Effect.result(
              runSigmaHandshakeResponder(tamperedR, {
                profileId: pid("prof-clock-mitm"),
                localMemberId: mid("member-r"),
                keys: keysR,
                wallNowMs: T0,
                resolveActiveMember: (id) =>
                  id === mid("member-i") ? { memberId: id, signPubKeyB64: keysI.signPubB64 } : null,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(r1I._tag, "Failure");
        assert.equal(r1R._tag, "Failure");
        if (r1I._tag === "Failure") {
          assert.equal(r1I.failure.reason, "invalid_signature");
        }

        // Case 2: MITM modifies clientWallMs in client_auth -> responder rejects signature.
        const [s2I, s2R] = createMemoryByteStreamPair();
        const tamperedI = wrapMutateOutgoing(s2I, (msg) => {
          if (msg.type === "client_auth" && typeof msg.clientWallMs === "number") {
            msg.clientWallMs += 120_000;
          }
        });
        const [r2I, r2R] = yield* Effect.all(
          [
            Effect.result(
              runSigmaHandshakeInitiator(tamperedI, {
                profileId: pid("prof-clock-mitm"),
                localMemberId: mid("member-i"),
                keys: keysI,
                wallNowMs: T0,
                resolveActiveMember: (id) =>
                  id === mid("member-r") ? { memberId: id, signPubKeyB64: keysR.signPubB64 } : null,
              }),
            ),
            Effect.result(
              runSigmaHandshakeResponder(s2R, {
                profileId: pid("prof-clock-mitm"),
                localMemberId: mid("member-r"),
                keys: keysR,
                wallNowMs: T0,
                resolveActiveMember: (id) =>
                  id === mid("member-i") ? { memberId: id, signPubKeyB64: keysI.signPubB64 } : null,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(r2R._tag, "Failure");
        if (r2R._tag === "Failure") {
          assert.equal(r2R.failure.reason, "invalid_signature");
        }
        if (r2I._tag === "Success") {
          s2I.close();
        }
      }),
  );

  it.effect(
    "enforces pre-auth connection cap (429), 1 MiB frame cap, and safe base64/wire decoding without defects",
    () =>
      Effect.gen(function* () {
        const [, peerB] = yield* createPairedPeers({ profileId: pid("prof-preauth-cap") });
        const routeLayer = makeProfileSyncRouteLayer(
          () =>
            Effect.succeed({
              ledger: peerB.ledger,
              keys: peerB.keys,
              sessionOptions: {
                wallNowMs: () => T0,
                handshakeTimeoutMs: 5_000,
              },
            }),
          "oneshot",
          { maxPreAuthConnections: 2 },
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const baseUrl = HttpServer.formatAddress(server.address);
        const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}${PROFILE_SYNC_PATH}?${CLIENT_VERSION_QUERY_PARAM}=${encodeURIComponent(packageJson.version)}`;

        const openIdleSocket = () =>
          Effect.promise(
            () =>
              new Promise<WebSocket>((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.addEventListener("open", () => resolve(ws), { once: true });
                ws.addEventListener("error", () => reject(new Error("ws_open_failed")), {
                  once: true,
                });
              }),
          );

        const ws1 = yield* openIdleSocket();
        const ws2 = yield* openIdleSocket();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ws1.close();
            ws2.close();
          }),
        );

        const cappedStatus = yield* Effect.promise(() =>
          rawHttpStatus(`${baseUrl}${PROFILE_SYNC_PATH}`, {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            [CLIENT_VERSION_HEADER]: packageJson.version,
          }),
        );
        assert.equal(cappedStatus, 429);

        // Missing or mismatched client version is rejected with 426 before consuming a pre-auth slot.
        const versionMismatchStatus = yield* Effect.promise(() =>
          rawHttpStatus(`${baseUrl}${PROFILE_SYNC_PATH}`, {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            [CLIENT_VERSION_HEADER]: "0.0.1",
          }),
        );
        assert.equal(versionMismatchStatus, 426);

        // Oversized pre-auth frame (> 1 MiB) is rejected before JSON.parse.
        const keysR = generateMemberKeys();
        const [bigI, bigR] = createMemoryByteStreamPair();
        const [bigRes] = yield* Effect.all(
          [
            Effect.result(
              runSigmaHandshakeResponder(bigR, {
                profileId: pid("prof-oversized"),
                localMemberId: mid("member-r"),
                keys: keysR,
                wallNowMs: T0,
                handshakeTimeoutMs: 2_000,
                resolveActiveMember: () => null,
              }),
            ),
            Effect.sync(() => {
              bigI.send(new Uint8Array(1024 * 1024 + 64).fill(0x7b));
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(bigRes._tag, "Failure");

        // Malformed base64 in handshake sigR returns typed ProfileTransportError instead of throwing a RangeError defect.
        const keysI = generateMemberKeys();
        const [badI, badR] = createMemoryByteStreamPair();
        badR.onMessage(() => {
          badR.send(
            ENCODER.encode(
              JSON.stringify({
                type: "server_auth",
                protocol: 1,
                profileId: "prof-bad-b64",
                memberId: "member-r",
                ephPubR: keysR.encPubB64,
                sigR: "not!!valid@@base64",
                serverWallMs: T0,
              }),
            ),
          );
        });
        const badB64Res = yield* Effect.result(
          runSigmaHandshakeInitiator(badI, {
            profileId: pid("prof-bad-b64"),
            localMemberId: mid("member-i"),
            keys: keysI,
            wallNowMs: T0,
            handshakeTimeoutMs: 2_000,
            resolveActiveMember: (id) =>
              id === mid("member-r") ? { memberId: id, signPubKeyB64: keysR.signPubB64 } : null,
          }),
        );
        assert.equal(badB64Res._tag, "Failure");
        if (badB64Res._tag === "Failure") {
          assert.equal(badB64Res.failure.reason, "invalid_signature");
        }

        // Safe wire decoders return null on malformed base64 or wrong types instead of throwing.
        assert.isNull(
          tryWireToEntry({
            ns: "settings",
            key: "k",
            envelopeVer: 1,
            profileId: "p",
            purgeGen: 0,
            hlcWall: T0,
            hlcCnt: 0,
            originMemberId: "m",
            originReplicaId: "r",
            originSeq: 1,
            schemaVer: 1,
            deleted: 0,
            valueB64: "not!!valid",
            blobHashes: [],
            contentHash: "00",
            entryId: "e1",
            sigB64: "AAAA",
          }),
        );
        assert.isNull(
          tryWireToWithdrawal({
            withdrawId: "w1",
            profileId: "p",
            originMemberId: "m",
            originReplicaId: "r",
            seqFrom: 1,
            seqTo: 1,
            replacements: [],
            sigB64: "not!!valid",
          }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "R2 Blocker #7 & per-IP cap: enforces per-IP pre-auth 429 cap and NodeWS maxPayload/no-deflate in dialProfileSyncWebSocket",
    () =>
      Effect.gen(function* () {
        const [, peerB] = yield* createPairedPeers({ profileId: pid("prof-perip-cap") });
        const routeLayer = makeProfileSyncRouteLayer(
          () =>
            Effect.succeed({
              ledger: peerB.ledger,
              keys: peerB.keys,
              sessionOptions: {
                wallNowMs: () => T0,
                handshakeTimeoutMs: 5_000,
              },
            }),
          "oneshot",
          { maxPreAuthConnections: 16 },
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const baseUrl = HttpServer.formatAddress(server.address);
        const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}${PROFILE_SYNC_PATH}?${CLIENT_VERSION_QUERY_PARAM}=${encodeURIComponent(packageJson.version)}`;

        const openIdleSocket = () =>
          Effect.promise(
            () =>
              new Promise<NodeWS.WebSocket>((resolve, reject) => {
                const ws = new NodeWS.WebSocket(wsUrl);
                ws.once("open", () => resolve(ws));
                ws.once("error", () => reject(new Error("ws_open_failed")));
              }),
          );

        const opened: Array<NodeWS.WebSocket> = [];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const ws of opened) ws.close();
          }),
        );
        for (let i = 0; i < PROFILE_SYNC_MAX_PRE_AUTH_PER_IP; i += 1) {
          opened.push(yield* openIdleSocket());
        }

        // The 5th unauthenticated socket from the same IP must be rejected with 429 even though global limit is 16.
        const perIpCappedStatus = yield* Effect.promise(() =>
          rawHttpStatus(`${baseUrl}${PROFILE_SYNC_PATH}`, {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            [CLIENT_VERSION_HEADER]: packageJson.version,
          }),
        );
        assert.equal(perIpCappedStatus, 429);

        // dialProfileSyncWebSocket enforces ws maxPayload and disables permessage-deflate negotiation.
        let sawDeflateHeader: string | undefined;
        const rawWss = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{
                readonly wss: NodeWS.WebSocketServer;
                readonly port: number;
              }>((resolve, reject) => {
                const wss = new NodeWS.WebSocketServer(
                  { host: "127.0.0.1", port: 0, perMessageDeflate: true },
                  () => {
                    const addr = wss.address();
                    if (addr === null || typeof addr === "string") {
                      reject(new Error("unexpected_ws_addr"));
                      return;
                    }
                    resolve({ wss, port: addr.port });
                  },
                );
                wss.on("connection", (client, req) => {
                  sawDeflateHeader = req.headers["sec-websocket-extensions"];
                  // Send a frame larger than maxFrameBytes to verify client-side ws maxPayload closes the socket.
                  client.send(new Uint8Array(8192).fill(0x41));
                });
              }),
          ),
          ({ wss }) =>
            Effect.callback<void>((resume) => {
              for (const client of wss.clients) client.terminate();
              wss.close(() => resume(Effect.void));
            }),
        );

        const dialed = yield* dialProfileSyncWebSocket(
          `http://127.0.0.1:${rawWss.port}${PROFILE_SYNC_PATH}`,
          { connectTimeoutMs: 2_000, maxFrameBytes: 1024 },
        );
        const closedInfo = yield* Effect.promise(
          () =>
            new Promise<{ readonly code?: number; readonly reason?: string }>((resolve) => {
              dialed.onClose((info) => resolve(info));
            }),
        );
        assert.isUndefined(sawDeflateHeader);
        assert.isTrue(dialed.isClosed?.() ?? false);
        assert.isDefined(closedInfo.code);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "R3 Blocker #1: isProfileSyncUpgradePath normalizes trailing slashes, duplicate slashes, case, and percent-encoding",
    () =>
      Effect.gen(function* () {
        for (const matching of [
          PROFILE_SYNC_PATH,
          `${PROFILE_SYNC_PATH}/`,
          `//profile-sync`,
          `//profile-sync///`,
          `/PROFILE-SYNC`,
          `/PROFILE-SYNC/?foo=1`,
          `/profile%2Dsync`,
          `/profile%2dsync/`,
          `http://127.0.0.1:8080/PROFILE-SYNC/`,
          PROFILE_SYNC_PIPE_PATH,
          `${PROFILE_SYNC_PIPE_PATH}/`,
          PROFILE_SYNC_PERSISTENT_PATH,
          `${PROFILE_SYNC_PERSISTENT_PATH}/`,
          `/PROFILE-SYNC/PERSISTENT/`,
          `//profile-sync//pipe?wsTicket=abc&peerMemberId=m1`,
          `/PROFILE-SYNC/PIPE/`,
          `/profile%2Dsync/pipe`,
          `/profile%2Dsync%2Fpipe`,
        ]) {
          assert.isTrue(isProfileSyncUpgradePath(matching), `expected match for ${matching}`);
        }
        for (const nonMatching of [
          undefined,
          "",
          "/ws",
          "/profile-sync/other",
          "/profile-sync-extra",
          "/profile-sync%ZZ",
        ]) {
          assert.isFalse(
            isProfileSyncUpgradePath(nonMatching),
            `expected non-match for ${String(nonMatching)}`,
          );
        }

        // Verify live router matches normalized path variants without slipping past upgrade routing.
        const [, peerB] = yield* createPairedPeers({ profileId: pid("prof-path-norm") });
        const routeLayer = makeProfileSyncRouteLayer(
          () =>
            Effect.succeed({
              ledger: peerB.ledger,
              keys: peerB.keys,
              sessionOptions: { wallNowMs: () => T0, handshakeTimeoutMs: 5_000 },
            }),
          "oneshot",
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const baseUrl = HttpServer.formatAddress(server.address);
        for (const variant of ["/profile-sync/", "/PROFILE-SYNC", "/profile%2Dsync"]) {
          // Non-upgrade GET reaches handleProfileSyncUpgrade and returns 426 (not 404).
          const status = yield* Effect.promise(() => rawHttpStatus(`${baseUrl}${variant}`, {}));
          assert.equal(status, 426, `expected 426 for ${variant}`);
        }
      }).pipe(Effect.scoped),
  );

  it.live(
    "Wave 2: 5s registry liveness challenge silently replaces dead half-open socket without duplicate_replica alarm, while alive clone still raises duplicate_replica",
    () =>
      Effect.gen(function* () {
        const registry = createSessionRegistry();
        let closedStale = false;

        // Register an existing session whose socket is dead (ping never resolves -> times out).
        const first = yield* registry.registerWithChallenge({
          sessionId: "sess-stale",
          memberId: mid("mem-a"),
          replicaId: rid("rep-a"),
          connectedAtMs: T0,
          localMemberId: mid("mem-b"),
          role: "responder",
          mode: "persistent",
          ping: () => Effect.never,
          close: () =>
            Effect.sync(() => {
              closedStale = true;
            }),
        });
        assert.isFalse(first.duplicateReplicaDetected);
        assert.isFalse(first.superseded);

        // Second session for same replicaId challenges the stale session with a 60ms timeout.
        const second = yield* registry.registerWithChallenge(
          {
            sessionId: "sess-fresh",
            memberId: mid("mem-a"),
            replicaId: rid("rep-a"),
            connectedAtMs: T0 + 100,
            localMemberId: mid("mem-b"),
            role: "responder",
            mode: "persistent",
            ping: () => Effect.succeed(true),
          },
          { challengeTimeoutMs: 60 },
        );
        assert.isFalse(second.duplicateReplicaDetected);
        assert.isFalse(second.superseded);
        assert.equal(second.replacedStaleCount, 1);
        assert.isTrue(closedStale);
        assert.deepEqual(
          registry.listActive().map((s) => s.sessionId),
          ["sess-fresh"],
        );

        // Now a THIRD session arrives while sess-fresh IS alive -> genuine cloned replica alarm!
        const third = yield* registry.registerWithChallenge(
          {
            sessionId: "sess-clone",
            memberId: mid("mem-a"),
            replicaId: rid("rep-a"),
            connectedAtMs: T0 + 200,
            localMemberId: mid("mem-b"),
            role: "responder",
            mode: "persistent",
            ping: () => Effect.succeed(true),
          },
          { challengeTimeoutMs: 60 },
        );
        assert.isTrue(third.duplicateReplicaDetected);
        assert.isFalse(third.superseded);
        assert.deepEqual(third.conflictingSessionIds, ["sess-fresh"]);
      }),
  );

  it.live(
    "Wave 2: bidirectional persistent tie-break keeps lower-memberId-initiated session and supersedes redundant direction with zero duplicate_replica alarm",
    () =>
      Effect.gen(function* () {
        // Local is mem-a (< mem-b), so canonical role is "initiator".
        const regA = createSessionRegistry();
        let closedResponder = false;
        const r1 = yield* regA.registerWithChallenge({
          sessionId: "sess-responder",
          memberId: mid("mem-b"),
          replicaId: rid("rep-b"),
          connectedAtMs: T0,
          localMemberId: mid("mem-a"),
          role: "responder",
          mode: "persistent",
          ping: () => Effect.succeed(true),
          close: (_code, reason) =>
            Effect.sync(() => {
              if (reason === "superseded") closedResponder = true;
            }),
        });
        assert.isFalse(r1.duplicateReplicaDetected);
        assert.isFalse(r1.superseded);

        // Canonical initiator registers -> wins tie-break and supersedes the responder cleanly.
        const r2 = yield* regA.registerWithChallenge({
          sessionId: "sess-initiator",
          memberId: mid("mem-b"),
          replicaId: rid("rep-b"),
          connectedAtMs: T0 + 10,
          localMemberId: mid("mem-a"),
          role: "initiator",
          mode: "persistent",
          ping: () => Effect.succeed(true),
        });
        assert.isFalse(r2.duplicateReplicaDetected);
        assert.isFalse(r2.superseded);
        assert.isTrue(closedResponder);
        assert.deepEqual(
          regA.listActive().map((s) => s.sessionId),
          ["sess-initiator"],
        );

        // Reverse arrival order: a new responder arrives while canonical initiator is alive -> superseded.
        const r3 = yield* regA.registerWithChallenge({
          sessionId: "sess-responder-2",
          memberId: mid("mem-b"),
          replicaId: rid("rep-b"),
          connectedAtMs: T0 + 20,
          localMemberId: mid("mem-a"),
          role: "responder",
          mode: "persistent",
          ping: () => Effect.succeed(true),
        });
        assert.isFalse(r3.duplicateReplicaDetected);
        assert.isTrue(r3.superseded);
        assert.deepEqual(
          regA.listActive().map((s) => s.sessionId),
          ["sess-initiator"],
        );
      }),
  );

  it.live(
    "Wave 2: /profile-sync/persistent delivers live nudge updates, planned reconnect closes with planned_rekey, and dialer dials non-alwaysOn peers + falls back cleanly on 404",
    () =>
      Effect.gen(function* () {
        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-persistent-w2") });
        const regB = createSessionRegistry();
        const regA = createSessionRegistry();

        const liveUpdateReceived = yield* Deferred.make<{
          readonly mergedEntries: number;
          readonly changedNamespaces: ReadonlyArray<string>;
        }>();

        const persistentRouteLayer = makeProfileSyncRouteLayer(
          () =>
            Effect.succeed({
              ledger: peerB.ledger,
              keys: peerB.keys,
              sessionOptions: {
                wallNowMs: () => T0 + 100,
                sessionRegistry: regB,
                plannedReconnectMs: 0,
                keepaliveIntervalMs: 0,
              },
            }),
          "persistent",
        );
        const oneshotRouteLayer = makeProfileSyncRouteLayer(
          () =>
            Effect.succeed({
              ledger: peerB.ledger,
              keys: peerB.keys,
              sessionOptions: {
                wallNowMs: () => T0 + 100,
                sessionRegistry: regB,
              },
            }),
          "oneshot",
        );
        const services = yield* Layer.build(
          HttpRouter.serve(Layer.merge(persistentRouteLayer, oneshotRouteLayer), {
            disableListenLog: true,
          }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const server = Context.get(services, HttpServer.HttpServer);
        const baseUrl = HttpServer.formatAddress(server.address).replace("localhost", "127.0.0.1");

        // Publish Peer B self record with alwaysOn: false, non-empty origin, and persistent-v1 capability.
        const selfB = yield* peerB.ledger.authorEntry({
          ns: MEMBER_NAMESPACE,
          key: memberSelfKey(peerB.memberId),
          value: encodeMemberSelfValue({
            label: "Laptop B",
            platform: { os: "darwin", arch: "arm64" },
            alwaysOn: false,
            origins: [baseUrl],
            capabilities: [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
          }),
          wallNowMs: T0 + 10,
          signPrivDer: peerB.keys.signPrivDer,
        });
        yield* peerA.ledger.mergeEntry(selfB, { wallNowMs: T0 + 10 });

        // Connect over /profile-sync/persistent and verify live nudge delivers entries without redialing.
        const stream = yield* dialProfileSyncWebSocket(baseUrl, {
          path: PROFILE_SYNC_PERSISTENT_PATH,
        });
        const handle = yield* startPersistentSyncSession(
          stream,
          "initiator",
          peerA.ledger,
          peerA.keys,
          {
            mode: "persistent",
            expectedPeerMemberId: peerB.memberId,
            sessionRegistry: regA,
            wallNowMs: () => T0 + 100,
            plannedReconnectMs: 250,
            keepaliveIntervalMs: 0,
            onLiveSyncUpdate: (event) =>
              Deferred.succeed(liveUpdateReceived, {
                mergedEntries: event.mergedEntries,
                changedNamespaces: event.changedNamespaces,
              }).pipe(Effect.asVoid),
          },
        );
        assert.isTrue(regA.isMemberConnected(peerB.memberId));

        // Peer B authors a new setting and nudges Peer A over the live persistent session.
        yield* peerB.ledger.authorEntry({
          ns: "settings",
          key: "branchNamePrefix",
          value: ENCODER.encode('"live/"'),
          wallNowMs: T0 + 120,
          signPrivDer: peerB.keys.signPrivDer,
        });
        const serverSessions = regB.getMemberSessions(peerA.memberId);
        assert.equal(serverSessions.length, 1);
        yield* serverSessions[0]!.sendNudge!(10);

        const updateOpt = yield* Deferred.await(liveUpdateReceived).pipe(
          Effect.timeoutOption(Duration.seconds(3)),
        );
        if (Option.isNone(updateOpt)) {
          assert.fail("Expected live nudge update on persistent session");
        }
        assert.isAbove(updateOpt.value.mergedEntries, 0);
        assert.isTrue(updateOpt.value.changedNamespaces.includes("settings"));
        const synced = yield* peerA.ledger.getEntry("settings", "branchNamePrefix");
        assert.equal(DECODER.decode(synced!.value!), '"live/"');

        // Wait for plannedReconnectMs (250ms) to trigger clean planned_rekey close.
        const closeInfoOpt = yield* handle.awaitClosedInfo!.pipe(
          Effect.timeoutOption(Duration.seconds(3)),
        );
        if (Option.isNone(closeInfoOpt)) {
          assert.fail("Expected planned_rekey close info on persistent session");
        }
        assert.equal(closeInfoOpt.value.reason, "planned_rekey");

        // Dialer dials non-alwaysOn peer B using its origin and handles 0.40.0 404 upgrade_rejected cleanly.
        const legacyServerServices = yield* Layer.build(
          HttpRouter.serve(oneshotRouteLayer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const legacyBaseUrl = HttpServer.formatAddress(
          Context.get(legacyServerServices, HttpServer.HttpServer).address,
        ).replace("localhost", "127.0.0.1");
        const rejectedAttempt = yield* Effect.result(
          dialProfileSyncWebSocket(legacyBaseUrl, { path: PROFILE_SYNC_PERSISTENT_PATH }),
        );
        assert.equal(rejectedAttempt._tag, "Failure");
        if (rejectedAttempt._tag === "Failure") {
          assert.equal(rejectedAttempt.failure.reason, "upgrade_rejected");
        }

        // Dialer reconcileNow dials peer B even though alwaysOn is false!
        const dialer = createProfileDialer({
          ledger: peerA.ledger,
          keys: peerA.keys,
          offerRoutes: createOfferRouteRegistry(),
          sessionOptions: { wallNowMs: () => T0 + 200, sessionRegistry: regA },
        });
        const dialOutcomes = yield* dialer.reconcileNow({ nowMs: T0 + 200 });
        assert.equal(dialOutcomes.length, 1);
        assert.isTrue(dialOutcomes[0]?.ok);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Wave 2 R1: persistent + oneshot overlap avoids false duplicate_replica and session reconcileDigests fetches live peer digests",
    () =>
      Effect.gen(function* () {
        // 1. Coexistence of persistent and oneshot sessions for the same member/replica must not alarm.
        const registry = createSessionRegistry();
        const rPersistent = yield* registry.registerWithChallenge({
          sessionId: "sess-persist-1",
          memberId: "mem-peer" as ProfileMemberId,
          replicaId: "rep-peer" as ProfileReplicaId,
          connectedAtMs: 1_000,
          localMemberId: "mem-local" as ProfileMemberId,
          role: "initiator",
          mode: "persistent",
          ping: () => Effect.succeed(true),
        });
        assert.isFalse(rPersistent.duplicateReplicaDetected);
        const rOneshot = yield* registry.registerWithChallenge({
          sessionId: "sess-oneshot-1",
          memberId: "mem-peer" as ProfileMemberId,
          replicaId: "rep-peer" as ProfileReplicaId,
          connectedAtMs: 1_050,
          localMemberId: "mem-local" as ProfileMemberId,
          role: "initiator",
          mode: "oneshot",
          ping: () => Effect.succeed(true),
        });
        assert.isFalse(rOneshot.duplicateReplicaDetected);
        assert.isFalse(rOneshot.superseded);

        // 2. Live reconcileDigests on an open persistent session fetches fresh digests (not frozen hello_meta).
        const [peerA, peerB] = yield* createPairedPeers({ profileId: pid("prof-w2-r1-digests") });
        const [streamA, streamB] = createMemoryByteStreamPair();
        const responderFiber = yield* Effect.forkScoped(
          Effect.scoped(
            Effect.gen(function* () {
              const handleB = yield* startPersistentSyncSession(
                streamB,
                "responder",
                peerB.ledger,
                peerB.keys,
                { wallNowMs: () => T0 + 50, mode: "persistent" },
              );
              yield* handleB.awaitClosed;
            }),
          ).pipe(Effect.ignore),
        );
        const handleA = yield* startPersistentSyncSession(
          streamA,
          "initiator",
          peerA.ledger,
          peerA.keys,
          { wallNowMs: () => T0 + 50, mode: "persistent" },
        );

        // Author a new entry on peerB AFTER handshake (without nudging peerA).
        yield* peerB.ledger.authorEntry({
          ns: "settings",
          key: "postHandshakeKey",
          value: ENCODER.encode('"live-digest-synced"'),
          wallNowMs: T0 + 120,
          signPrivDer: peerB.keys.signPrivDer,
        });

        const recRes = yield* handleA.reconcileDigests();
        assert.equal(recRes.mergedEntries, 1);
        const fetched = yield* peerA.ledger.getEntry("settings", "postHandshakeKey");
        assert.equal(DECODER.decode(fetched!.value!), '"live-digest-synced"');

        yield* handleA.close(1000, "done");
        yield* Fiber.interrupt(responderFiber);
      }).pipe(Effect.scoped),
  );
});
