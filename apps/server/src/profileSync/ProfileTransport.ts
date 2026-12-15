// oxlint-disable effecttsgo/node-builtin-import -- ProfileTransport generates random IDs and adapts WebSocket/HTTP transport streams.
import * as NodeCrypto from "node:crypto";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessWriteScope,
  CLIENT_VERSION_HEADER,
  CLIENT_VERSION_QUERY_PARAM,
  type EnvironmentId,
  PROFILE_SYNC_CAPABILITY_PERSISTENT_V1,
  PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
  PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES,
  PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES,
  PROFILE_SYNC_PROTOCOL_VERSION,
  type IsoDateTime,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { IsPublicRequest } from "../publicAccess/publicRequest.ts";
import { requestUrl } from "../requestUrl.ts";
import { declineSocketCompression } from "../socketCompression.ts";
import * as ServerVersionPolicy from "../versionPolicy.ts";
import type { AuthenticatedClockReport, ClockStateTracker } from "./ProfileClock.ts";
import {
  type MemberKeyPair,
  type SigmaSessionFramer,
  base64ToBytes,
  bytesToBase64,
  createSigmaSessionFramer,
  deriveSigmaSessionKeys,
  generateEphemeralX25519KeyPair,
  parseRaw32PublicKey,
  sha256Hex,
  signSigmaTranscript,
  tryBase64ToBytes,
  verifySigmaTranscript,
} from "./ProfileCrypto.ts";
import type {
  FeedItem,
  ManifestEntry,
  ProfileLedger,
  SignedLedgerEntry,
  SignedWithdrawal,
} from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  type ResolvedRoster,
  parseMemberKey,
  resolveRoster,
} from "./ProfileMembership.ts";

export const PROFILE_SYNC_PATH = "/profile-sync";
export const PROFILE_SYNC_PERSISTENT_PATH = "/profile-sync/persistent";
export const PROFILE_SYNC_PIPE_PATH = "/profile-sync/pipe";

/** Matches `/profile-sync`, `/profile-sync/persistent`, and `/profile-sync/pipe` after path normalization. */
export function isProfileSyncUpgradePath(rawUrl: string | undefined): boolean {
  if (rawUrl === undefined || rawUrl.length === 0) return false;
  let path = rawUrl;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return false;
    }
  } else {
    const hashIndex = path.indexOf("#");
    if (hashIndex !== -1) path = path.slice(0, hashIndex);
    const queryIndex = path.indexOf("?");
    if (queryIndex !== -1) path = path.slice(0, queryIndex);
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    return false;
  }
  path = path.replace(/\/+/g, "/");
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  const normalized = path.toLowerCase();
  return (
    normalized === PROFILE_SYNC_PATH ||
    normalized === PROFILE_SYNC_PERSISTENT_PATH ||
    normalized === PROFILE_SYNC_PIPE_PATH
  );
}

const PROFILE_SYNC_REGISTRY_CHALLENGE_TIMEOUT_MS = 5_000;
const PROFILE_SYNC_PLANNED_RECONNECT_BASE_MS = 50 * 60 * 1000;
const PROFILE_SYNC_PLANNED_RECONNECT_JITTER_MS = 5 * 60 * 1000;
const PROFILE_SYNC_KEEPALIVE_INTERVAL_MS = 30_000;
const PROFILE_SYNC_HIGHER_ID_DIAL_GRACE_MS = 2_000;
const PROFILE_SYNC_PERSISTENT_FALLBACK_TTL_MS = 5 * 60 * 1000;
const PROFILE_SYNC_RATE_LIMIT_MIN_BACKOFF_MS = 15_000;

function computePlannedReconnectMs(
  baseMs = PROFILE_SYNC_PLANNED_RECONNECT_BASE_MS,
  jitterMs = PROFILE_SYNC_PLANNED_RECONNECT_JITTER_MS,
): number {
  if (jitterMs <= 0) return Math.max(1, baseMs);
  const randBytes = NodeCrypto.randomBytes(4).readUInt32BE(0) / 0xffffffff;
  const offset = Math.round((randBytes * 2 - 1) * jitterMs);
  return Math.max(1_000, baseMs + offset);
}

const PROFILE_SYNC_PIPE_MAX_ACTIVE = 2;
const PROFILE_SYNC_PIPE_IDLE_TIMEOUT_MS = 60_000;
const PROFILE_SYNC_PIPE_MAX_LIFETIME_MS = 5 * 60 * 1000;
const PROFILE_SYNC_PIPE_MAX_FRAME_BYTES = 1024 * 1024;
const PROFILE_SYNC_PIPE_MAX_BYTES_PER_SEC = 16 * 1024 * 1024;

const PROFILE_SYNC_MAX_PRE_AUTH_CONNECTIONS = 16;
export const PROFILE_SYNC_MAX_PRE_AUTH_PER_IP = 4;
export const PROFILE_SYNC_MAX_FRAME_BYTES = 1024 * 1024;
const PROFILE_SYNC_MAX_BUFFERED_FRAMES = 64;
const PROFILE_SYNC_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export const PROFILE_SYNC_MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const PROFILE_SYNC_DEFAULT_RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
const PROFILE_SYNC_DEFAULT_OFFER_ROUTE_TTL_MS = 10 * 60 * 1000;
const PROFILE_SYNC_DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const PROFILE_SYNC_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const PROFILE_SYNC_BLOB_CHUNK_BYTES = 512 * 1024;

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

export class ProfileTransportError extends Schema.TaggedError<ProfileTransportError>()(
  "ProfileTransportError",
  {
    reason: Schema.Literals([
      "not_initialized",
      "handshake_failed",
      "profile_mismatch",
      "unauthorized_member",
      "invalid_signature",
      "protocol_error",
      "stream_closed",
      "superseded",
      "upgrade_rejected",
      "rate_limited",
      "timeout",
      "connect_failed",
      "invalid_route",
      "pipe_limit_exceeded",
      "pipe_frame_too_large",
      "pipe_rate_exceeded",
      "pipe_closed",
      "ledger_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile transport error (${this.reason}): ${this.detail}`;
  }
}

export interface SyncByteStreamCloseInfo {
  readonly code?: number;
  readonly reason?: string;
}

export interface SyncByteStream {
  readonly send: (bytes: Uint8Array) => void;
  readonly onMessage: (cb: (bytes: Uint8Array) => void) => () => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly onClose: (cb: (info: SyncByteStreamCloseInfo) => void) => () => void;
  readonly flush?: () => Effect.Effect<void>;
  readonly isClosed?: () => boolean;
  readonly bufferedAmount?: () => number;
}

export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  on?(event: string, listener: (...args: ReadonlyArray<unknown>) => void): unknown;
  off?(event: string, listener: (...args: ReadonlyArray<unknown>) => void): unknown;
}

export interface WireSignedEntry {
  readonly ns: string;
  readonly key: string;
  readonly envelopeVer: number;
  readonly profileId: string;
  readonly purgeGen: number;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly originMemberId: string;
  readonly originReplicaId: string;
  readonly originSeq: number;
  readonly schemaVer: number;
  readonly deleted: number;
  readonly valueB64: string | null;
  readonly blobHashes: ReadonlyArray<string>;
  readonly contentHash: string;
  readonly entryId: string;
  readonly sigB64: string;
}

export interface WireSignedWithdrawal {
  readonly withdrawId: string;
  readonly profileId: string;
  readonly originMemberId: string;
  readonly originReplicaId: string;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly replacements: ReadonlyArray<WireSignedEntry>;
  readonly sigB64: string;
}

export type WireFeedItem =
  | { readonly kind: "entry"; readonly feedSeq: number; readonly entry: WireSignedEntry }
  | {
      readonly kind: "withdrawal";
      readonly feedSeq: number;
      readonly withdrawal: WireSignedWithdrawal;
    };

export type SyncWireMessage =
  | {
      readonly type: "hello_meta";
      readonly replicaId: string;
      readonly localMaxSeq: number;
      readonly observedPeerSeq: number;
      readonly wallMs: number;
      readonly digests: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "seq_ack";
      readonly forReplicaId: string;
      readonly observedMaxSeq: number;
    }
  | { readonly type: "nudge"; readonly feedSeq: number }
  | {
      readonly type: "pull";
      readonly reqId?: string;
      readonly afterFeedSeq: number;
      readonly limit: number;
    }
  | {
      readonly type: "pull_resp";
      readonly reqId?: string;
      readonly items: ReadonlyArray<WireFeedItem>;
      readonly nextFeedSeq: number;
      readonly hasMore: boolean;
    }
  | { readonly type: "manifest_req"; readonly reqId?: string; readonly ns: string }
  | {
      readonly type: "manifest_resp";
      readonly reqId?: string;
      readonly ns: string;
      readonly items: ReadonlyArray<ManifestEntry>;
    }
  | {
      readonly type: "entries_req";
      readonly reqId?: string;
      readonly entryIds: ReadonlyArray<string>;
    }
  | {
      readonly type: "entries_resp";
      readonly reqId?: string;
      readonly entries: ReadonlyArray<WireSignedEntry>;
    }
  | { readonly type: "blobs_req"; readonly reqId?: string; readonly hashes: ReadonlyArray<string> }
  | {
      readonly type: "blobs_resp";
      readonly reqId?: string;
      readonly blobs: ReadonlyArray<{ readonly hash: string; readonly bytesBase64: string }>;
      readonly chunkedHashes?: ReadonlyArray<string>;
      readonly rejected?: ReadonlyArray<{ readonly hash: string; readonly reason: string }>;
    }
  | {
      readonly type: "blob_chunk";
      readonly reqId?: string;
      readonly hash: string;
      readonly offset: number;
      readonly totalBytes: number;
      readonly dataBase64: string;
    }
  | { readonly type: "digests_req"; readonly reqId?: string }
  | {
      readonly type: "digests_resp";
      readonly reqId?: string;
      readonly digests: Readonly<Record<string, string>>;
    }
  | { readonly type: "ping"; readonly reqId?: string; readonly wallMs: number }
  | { readonly type: "pong"; readonly reqId?: string; readonly wallMs: number }
  | { readonly type: "sync_done" };

type HandshakeMessage =
  | {
      readonly type: "hello";
      readonly protocol: number;
      readonly profileId: string;
      readonly memberId: string;
      readonly ephPubI: string;
    }
  | {
      readonly type: "server_auth";
      readonly protocol: number;
      readonly profileId: string;
      readonly memberId: string;
      readonly ephPubR: string;
      readonly sigR: string;
      readonly serverWallMs: number;
    }
  | {
      readonly type: "client_auth";
      readonly sigI: string;
      readonly clientWallMs: number;
    }
  | {
      readonly type: "reject";
      readonly reason: string;
    };

export interface ActiveMemberIdentity {
  readonly memberId: ProfileMemberId;
  readonly signPubKeyB64: string;
}

export type ActiveMemberResolver = (memberId: ProfileMemberId) => ActiveMemberIdentity | null;

export interface SigmaHandshakeOptions {
  readonly profileId: ProfileId;
  readonly localMemberId: ProfileMemberId;
  readonly keys: MemberKeyPair;
  readonly resolveActiveMember: ActiveMemberResolver;
  readonly expectedPeerMemberId?: ProfileMemberId;
  readonly wallNowMs?: number;
  readonly handshakeTimeoutMs?: number;
}

export interface SigmaHandshakeResult {
  readonly role: "initiator" | "responder";
  readonly profileId: ProfileId;
  readonly localMemberId: ProfileMemberId;
  readonly peerMemberId: ProfileMemberId;
  readonly peerWallMs: number;
  readonly observedLocalWallMs: number;
  readonly framer: SigmaSessionFramer;
  readonly transcriptHash: Uint8Array;
}

export interface ActiveSessionRecord {
  readonly sessionId: string;
  readonly memberId: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly connectedAtMs: number;
  readonly localMemberId?: ProfileMemberId;
  readonly role?: "initiator" | "responder";
  readonly mode?: "oneshot" | "persistent";
  readonly ping?: () => Effect.Effect<boolean>;
  readonly close?: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly sendNudge?: (feedSeq: number) => Effect.Effect<void>;
  readonly pullFromPeer?: () => Effect.Effect<number, ProfileTransportError>;
  readonly reconcileDigests?: () => Effect.Effect<
    { readonly mergedEntries: number; readonly syncedBlobs: number },
    ProfileTransportError
  >;
}

export interface SessionRegistrationResult {
  readonly duplicateReplicaDetected: boolean;
  readonly conflictingSessionIds: ReadonlyArray<string>;
  readonly superseded: boolean;
  readonly replacedStaleCount: number;
}

export interface ProfileSessionRegistry {
  readonly register: (record: ActiveSessionRecord) => {
    readonly duplicateReplicaDetected: boolean;
    readonly conflictingSessionIds: ReadonlyArray<string>;
  };
  readonly registerWithChallenge: (
    record: ActiveSessionRecord,
    options?: { readonly challengeTimeoutMs?: number },
  ) => Effect.Effect<SessionRegistrationResult>;
  readonly unregister: (sessionId: string) => void;
  readonly isMemberConnected: (memberId: ProfileMemberId) => boolean;
  readonly getMemberSessions: (memberId: ProfileMemberId) => ReadonlyArray<ActiveSessionRecord>;
  readonly connectedMemberIds: () => ReadonlyArray<ProfileMemberId>;
  readonly listActive: () => ReadonlyArray<ActiveSessionRecord>;
}

export interface LiveSyncUpdateEvent {
  readonly peerMemberId: ProfileMemberId;
  readonly peerReplicaId: ProfileReplicaId;
  readonly mergedEntries: number;
  readonly appliedWithdrawals: number;
  readonly syncedBlobs: number;
  readonly changedNamespaces: ReadonlyArray<string>;
  readonly maxEntryHlcWallMs: number | null;
}

export interface SyncSessionOptions {
  readonly expectedPeerMemberId?: ProfileMemberId;
  readonly mode?: "oneshot" | "persistent";
  readonly clockTracker?: ClockStateTracker;
  readonly onClockReport?: (report: AuthenticatedClockReport) => void;
  readonly sessionRegistry?: ProfileSessionRegistry;
  readonly onDuplicateReplica?: (event: {
    readonly memberId: ProfileMemberId;
    readonly replicaId: ProfileReplicaId;
    readonly conflictingSessionIds: ReadonlyArray<string>;
  }) => void;
  readonly onLiveSyncUpdate?: (event: LiveSyncUpdateEvent) => Effect.Effect<void>;
  readonly wallNowMs?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly challengeTimeoutMs?: number;
  readonly plannedReconnectMs?: number;
  readonly keepaliveIntervalMs?: number;
  readonly maxBlobBytes?: number;
  readonly maxChunkBytes?: number;
  readonly onAuthenticated?: () => void;
}

export interface SyncSessionResult {
  readonly role: "initiator" | "responder";
  readonly peerMemberId: ProfileMemberId;
  readonly peerReplicaId: ProfileReplicaId;
  readonly peerLocalMaxSeq: number;
  readonly peerObservedOurMaxSeq: number;
  readonly clockReport: AuthenticatedClockReport;
  readonly mergedEntries: number;
  readonly appliedWithdrawals: number;
  readonly syncedBlobs: number;
  readonly rejectedBlobs: ReadonlyArray<{ readonly hash: string; readonly reason: string }>;
  readonly duplicateReplicaDetected: boolean;
}

export interface PersistentSyncSessionHandle {
  readonly sessionId: string;
  readonly initialSync: SyncSessionResult;
  readonly sendNudge: (feedSeq: number) => Effect.Effect<void, ProfileTransportError>;
  readonly pullFromPeer: () => Effect.Effect<number, ProfileTransportError>;
  readonly reconcileDigests: () => Effect.Effect<
    { readonly mergedEntries: number; readonly syncedBlobs: number },
    ProfileTransportError
  >;
  readonly ping: () => Effect.Effect<{ readonly remoteWallMs: number }, ProfileTransportError>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly awaitClosed: Effect.Effect<void>;
  readonly awaitClosedInfo?: Effect.Effect<SyncByteStreamCloseInfo>;
}

export interface OfferedRouteRecord {
  readonly memberId: ProfileMemberId;
  readonly url: string;
  readonly offeredAtMs: number;
  readonly expiresAtMs: number;
}

export interface ProfileOfferRouteRegistry {
  readonly offerRoute: (input: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly ttlMs?: number;
    readonly nowMs?: number;
  }) => Effect.Effect<OfferedRouteRecord, ProfileTransportError>;
  readonly getRoute: (memberId: ProfileMemberId, nowMs?: number) => Effect.Effect<string | null>;
  readonly removeRoute: (memberId: ProfileMemberId) => Effect.Effect<boolean>;
  readonly listRoutes: (nowMs?: number) => Effect.Effect<ReadonlyArray<OfferedRouteRecord>>;
  readonly pruneExpired: (nowMs?: number) => Effect.Effect<number>;
}

export interface ProfilePipeLimits {
  readonly maxActivePipes?: number;
  readonly idleTimeoutMs?: number;
  readonly maxLifetimeMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxBytesPerSec?: number;
}

export interface BlindBinaryPipeResult {
  readonly framesAtoB: number;
  readonly framesBtoA: number;
  readonly bytesAtoB: number;
  readonly bytesBtoA: number;
  readonly closedReason: string;
}

export interface ProfilePipeHub {
  readonly activePipeCount: () => number;
  readonly limits: Required<ProfilePipeLimits>;
  readonly runServerPipe: (
    stream: SyncByteStream,
    peerMemberId: ProfileMemberId,
    ledger: ProfileLedger["Service"],
    keys: MemberKeyPair,
    options?: SyncSessionOptions,
  ) => Effect.Effect<SyncSessionResult, ProfileTransportError>;
}

export interface ProfileDialerPeerOutcome {
  readonly memberId: ProfileMemberId;
  readonly url: string;
  readonly ok: boolean;
  readonly result?: SyncSessionResult;
  readonly error?: ProfileTransportError;
}

export interface ProfileDialer {
  readonly reconcileNow: (options?: {
    readonly memberId?: ProfileMemberId;
    readonly force?: boolean;
    readonly nowMs?: number;
  }) => Effect.Effect<ReadonlyArray<ProfileDialerPeerOutcome>, ProfileTransportError>;
  readonly start: () => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
  readonly ensurePersistentSessions: (options?: {
    readonly memberId?: ProfileMemberId;
    readonly resetBackoff?: boolean;
  }) => Effect.Effect<void, ProfileTransportError, Scope.Scope>;
  readonly stopPersistentSessions: () => Effect.Effect<void>;
  readonly resetBackoff: (memberId?: ProfileMemberId) => void;
  readonly getBackoffState: (memberId: ProfileMemberId) => {
    readonly failures: number;
    readonly nextRetryAtMs: number;
    readonly lastSyncedAtMs: number | null;
  } | null;
}

export interface ProfileSyncUpgradeContext {
  readonly ledger: ProfileLedger["Service"];
  readonly keys: MemberKeyPair;
  readonly sessionOptions?: SyncSessionOptions;
}

export interface ProfilePipeUpgradeContext extends ProfileSyncUpgradeContext {
  readonly pipeHub: ProfilePipeHub;
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function randomToken(bytes = 12): string {
  return NodeCrypto.randomBytes(bytes).toString("hex");
}

function formatIsoFromMs(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value);
}

function encodeJsonBytes(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(JSON.stringify(value));
}

function decodeJsonBytes(bytes: Uint8Array): unknown | null {
  try {
    return JSON.parse(UTF8_DECODER.decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export function entryToWire(entry: SignedLedgerEntry): WireSignedEntry {
  return {
    ns: entry.ns,
    key: entry.key,
    envelopeVer: entry.envelopeVer,
    profileId: entry.profileId,
    purgeGen: entry.purgeGen,
    hlcWall: entry.hlcWall,
    hlcCnt: entry.hlcCnt,
    originMemberId: entry.originMemberId,
    originReplicaId: entry.originReplicaId,
    originSeq: entry.originSeq,
    schemaVer: entry.schemaVer,
    deleted: entry.deleted,
    valueB64: entry.value !== null ? bytesToBase64(entry.value) : null,
    blobHashes: [...entry.blobHashes],
    contentHash: entry.contentHash,
    entryId: entry.entryId,
    sigB64: bytesToBase64(entry.sig),
  };
}

export function wireToEntry(raw: WireSignedEntry): SignedLedgerEntry {
  return {
    ns: raw.ns,
    key: raw.key,
    envelopeVer: raw.envelopeVer,
    profileId: raw.profileId as ProfileId,
    purgeGen: raw.purgeGen,
    hlcWall: raw.hlcWall,
    hlcCnt: raw.hlcCnt,
    originMemberId: raw.originMemberId as ProfileMemberId,
    originReplicaId: raw.originReplicaId as ProfileReplicaId,
    originSeq: raw.originSeq,
    schemaVer: raw.schemaVer,
    deleted: raw.deleted,
    value: raw.valueB64 !== null ? base64ToBytes(raw.valueB64) : null,
    blobHashes: [...raw.blobHashes],
    contentHash: raw.contentHash,
    entryId: raw.entryId,
    sig: base64ToBytes(raw.sigB64),
  };
}

export function tryWireToEntry(raw: unknown): SignedLedgerEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.ns !== "string" ||
    typeof obj.key !== "string" ||
    typeof obj.envelopeVer !== "number" ||
    !Number.isSafeInteger(obj.envelopeVer) ||
    typeof obj.profileId !== "string" ||
    typeof obj.purgeGen !== "number" ||
    !Number.isSafeInteger(obj.purgeGen) ||
    typeof obj.hlcWall !== "number" ||
    !Number.isSafeInteger(obj.hlcWall) ||
    typeof obj.hlcCnt !== "number" ||
    !Number.isSafeInteger(obj.hlcCnt) ||
    typeof obj.originMemberId !== "string" ||
    typeof obj.originReplicaId !== "string" ||
    typeof obj.originSeq !== "number" ||
    !Number.isSafeInteger(obj.originSeq) ||
    typeof obj.schemaVer !== "number" ||
    !Number.isSafeInteger(obj.schemaVer) ||
    typeof obj.deleted !== "number" ||
    !Number.isSafeInteger(obj.deleted) ||
    (obj.valueB64 !== null && typeof obj.valueB64 !== "string") ||
    !Array.isArray(obj.blobHashes) ||
    !obj.blobHashes.every((hash): hash is string => typeof hash === "string") ||
    typeof obj.contentHash !== "string" ||
    typeof obj.entryId !== "string" ||
    typeof obj.sigB64 !== "string"
  ) {
    return null;
  }
  const value = obj.valueB64 !== null ? tryBase64ToBytes(obj.valueB64) : null;
  if (obj.valueB64 !== null && value === null) return null;
  const sig = tryBase64ToBytes(obj.sigB64);
  if (sig === null) return null;
  return {
    ns: obj.ns,
    key: obj.key,
    envelopeVer: obj.envelopeVer,
    profileId: obj.profileId as ProfileId,
    purgeGen: obj.purgeGen,
    hlcWall: obj.hlcWall,
    hlcCnt: obj.hlcCnt,
    originMemberId: obj.originMemberId as ProfileMemberId,
    originReplicaId: obj.originReplicaId as ProfileReplicaId,
    originSeq: obj.originSeq,
    schemaVer: obj.schemaVer,
    deleted: obj.deleted,
    value,
    blobHashes: [...obj.blobHashes],
    contentHash: obj.contentHash,
    entryId: obj.entryId,
    sig,
  };
}

export function withdrawalToWire(withdrawal: SignedWithdrawal): WireSignedWithdrawal {
  return {
    withdrawId: withdrawal.withdrawId,
    profileId: withdrawal.profileId,
    originMemberId: withdrawal.originMemberId,
    originReplicaId: withdrawal.originReplicaId,
    seqFrom: withdrawal.seqFrom,
    seqTo: withdrawal.seqTo,
    replacements: withdrawal.replacements.map(entryToWire),
    sigB64: bytesToBase64(withdrawal.sig),
  };
}

export function tryWireToWithdrawal(raw: unknown): SignedWithdrawal | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.withdrawId !== "string" ||
    typeof obj.profileId !== "string" ||
    typeof obj.originMemberId !== "string" ||
    typeof obj.originReplicaId !== "string" ||
    typeof obj.seqFrom !== "number" ||
    !Number.isSafeInteger(obj.seqFrom) ||
    typeof obj.seqTo !== "number" ||
    !Number.isSafeInteger(obj.seqTo) ||
    !Array.isArray(obj.replacements) ||
    typeof obj.sigB64 !== "string"
  ) {
    return null;
  }
  const sig = tryBase64ToBytes(obj.sigB64);
  if (sig === null) return null;
  const replacements: Array<SignedLedgerEntry> = [];
  for (const item of obj.replacements) {
    const entry = tryWireToEntry(item);
    if (entry === null) return null;
    replacements.push(entry);
  }
  return {
    withdrawId: obj.withdrawId,
    profileId: obj.profileId as ProfileId,
    originMemberId: obj.originMemberId as ProfileMemberId,
    originReplicaId: obj.originReplicaId as ProfileReplicaId,
    seqFrom: obj.seqFrom,
    seqTo: obj.seqTo,
    replacements,
    sig,
  };
}

function feedItemToWire(item: FeedItem): WireFeedItem {
  if (item.kind === "entry") {
    return { kind: "entry", feedSeq: item.feedSeq, entry: entryToWire(item.entry) };
  }
  return {
    kind: "withdrawal",
    feedSeq: item.feedSeq,
    withdrawal: withdrawalToWire(item.withdrawal),
  };
}

export function maxBlobBytesForNamespace(ns: string, overrideMaxBytes?: number): number {
  const nsCap =
    ns === "theme"
      ? PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES
      : ns === "skill"
        ? PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES
        : ns === "plugin"
          ? PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES
          : PROFILE_SYNC_MAX_SINGLE_FILE_BYTES;
  return overrideMaxBytes !== undefined ? Math.min(nsCap, overrideMaxBytes) : nsCap;
}

export function pipeRoleFor(
  localMemberId: ProfileMemberId,
  peerMemberId: ProfileMemberId,
): Result.Result<"initiator" | "responder", ProfileTransportError> {
  if (localMemberId === peerMemberId) {
    return Result.fail(
      new ProfileTransportError({
        reason: "protocol_error",
        detail: "Cannot open a blind pipe between a member and itself.",
      }),
    );
  }
  return Result.succeed(localMemberId < peerMemberId ? "initiator" : "responder");
}

export function createSessionRegistry(): ProfileSessionRegistry {
  const active = new Map<string, ActiveSessionRecord>();
  const replicaLocks = new Map<string, Semaphore.Semaphore>();

  const lockForReplica = (replicaId: string): Semaphore.Semaphore => {
    let lock = replicaLocks.get(replicaId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      replicaLocks.set(replicaId, lock);
    }
    return lock;
  };

  const registerWithChallenge = Effect.fn("ProfileSync.sessionRegistryRegisterWithChallenge")(
    function* (
      record: ActiveSessionRecord,
      options?: { readonly challengeTimeoutMs?: number },
    ): Effect.fn.Return<SessionRegistrationResult> {
      const challengeTimeoutMs =
        options?.challengeTimeoutMs ?? PROFILE_SYNC_REGISTRY_CHALLENGE_TIMEOUT_MS;
      const lock = lockForReplica(record.replicaId);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const conflictingSessionIds: Array<string> = [];
          let replacedStaleCount = 0;

          const existingForReplica = [...active.values()].filter(
            (existing) =>
              existing.replicaId === record.replicaId && existing.sessionId !== record.sessionId,
          );

          for (const existing of existingForReplica) {
            // Transient oneshot reconcile or blind-pipe session alongside an active persistent
            // session for the same member is normal overlap, not a cloned replica.
            if (
              existing.memberId === record.memberId &&
              existing.mode !== undefined &&
              record.mode !== undefined &&
              existing.mode !== record.mode
            ) {
              continue;
            }

            const isBidirectionalTieBreak =
              existing.memberId === record.memberId &&
              existing.role !== undefined &&
              record.role !== undefined &&
              existing.role !== record.role &&
              existing.mode === "persistent" &&
              record.mode === "persistent" &&
              (record.localMemberId ?? existing.localMemberId) !== undefined;

            if (isBidirectionalTieBreak) {
              const localId = (record.localMemberId ?? existing.localMemberId)!;
              const canonicalRole: "initiator" | "responder" =
                localId < record.memberId ? "initiator" : "responder";
              if (record.role === canonicalRole) {
                active.delete(existing.sessionId);
                if (existing.close !== undefined) {
                  yield* existing.close(1000, "superseded").pipe(Effect.ignore);
                }
                yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
                  reason: "superseded",
                });
                continue;
              }
              // New session loses tie-break; verify the canonical existing session is actually alive before deferring.
              let existingAlive = true;
              if (existing.ping !== undefined) {
                const probe = yield* existing.ping().pipe(
                  Effect.timeoutOption(Duration.millis(challengeTimeoutMs)),
                  Effect.orElseSucceed(() => Option.none<boolean>()),
                );
                existingAlive = Option.isSome(probe) && probe.value === true;
              }
              if (existingAlive) {
                yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
                  reason: "superseded",
                });
                return {
                  duplicateReplicaDetected: false,
                  conflictingSessionIds: [],
                  superseded: true,
                  replacedStaleCount,
                } satisfies SessionRegistrationResult;
              }
              active.delete(existing.sessionId);
              replacedStaleCount += 1;
              if (existing.close !== undefined) {
                yield* existing.close(1001, "replaced_stale_session").pipe(Effect.ignore);
              }
              yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
                reason: "stale_replaced",
              });
              continue;
            }

            // Same-direction duplicate replica: challenge existing session for up to 5s before raising duplicate_replica.
            if (existing.ping !== undefined) {
              const probe = yield* existing.ping().pipe(
                Effect.timeoutOption(Duration.millis(challengeTimeoutMs)),
                Effect.orElseSucceed(() => Option.none<boolean>()),
              );
              const existingAlive = Option.isSome(probe) && probe.value === true;
              if (!existingAlive) {
                active.delete(existing.sessionId);
                replacedStaleCount += 1;
                if (existing.close !== undefined) {
                  yield* existing.close(1001, "replaced_stale_session").pipe(Effect.ignore);
                }
                yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
                  reason: "stale_replaced",
                });
                continue;
              }
            }
            conflictingSessionIds.push(existing.sessionId);
          }

          active.set(record.sessionId, record);
          return {
            duplicateReplicaDetected: conflictingSessionIds.length > 0,
            conflictingSessionIds,
            superseded: false,
            replacedStaleCount,
          } satisfies SessionRegistrationResult;
        }),
      );
    },
  );

  return {
    register: (record) => {
      const conflictingSessionIds: Array<string> = [];
      for (const existing of active.values()) {
        if (existing.replicaId === record.replicaId && existing.sessionId !== record.sessionId) {
          conflictingSessionIds.push(existing.sessionId);
        }
      }
      active.set(record.sessionId, record);
      return {
        duplicateReplicaDetected: conflictingSessionIds.length > 0,
        conflictingSessionIds,
      };
    },
    registerWithChallenge,
    unregister: (sessionId) => {
      active.delete(sessionId);
    },
    isMemberConnected: (memberId) => {
      for (const existing of active.values()) {
        if (existing.memberId === memberId) return true;
      }
      return false;
    },
    getMemberSessions: (memberId) => {
      const matches: Array<ActiveSessionRecord> = [];
      for (const existing of active.values()) {
        if (existing.memberId === memberId) matches.push(existing);
      }
      return matches;
    },
    connectedMemberIds: () => {
      const ids = new Set<ProfileMemberId>();
      for (const existing of active.values()) {
        ids.add(existing.memberId);
      }
      return [...ids];
    },
    listActive: () => [...active.values()],
  };
}

export function createMemoryByteStreamPair(): readonly [SyncByteStream, SyncByteStream] {
  interface EndpointState {
    closed: boolean;
    messageListeners: Set<(bytes: Uint8Array) => void>;
    closeListeners: Set<(info: SyncByteStreamCloseInfo) => void>;
    pendingMessages: Array<Uint8Array>;
    closeInfo: SyncByteStreamCloseInfo | null;
  }

  const makeState = (): EndpointState => ({
    closed: false,
    messageListeners: new Set(),
    closeListeners: new Set(),
    pendingMessages: [],
    closeInfo: null,
  });

  const stateA = makeState();
  const stateB = makeState();

  const deliverMessage = (target: EndpointState, bytes: Uint8Array) => {
    if (target.closed) return;
    if (target.messageListeners.size === 0) {
      target.pendingMessages.push(bytes);
      return;
    }
    for (const listener of Array.from(target.messageListeners)) {
      listener(bytes);
    }
  };

  const deliverClose = (target: EndpointState, info: SyncByteStreamCloseInfo) => {
    if (target.closed) return;
    target.closed = true;
    target.closeInfo = info;
    for (const listener of Array.from(target.closeListeners)) {
      listener(info);
    }
    target.messageListeners.clear();
    target.closeListeners.clear();
  };

  const makeStream = (self: EndpointState, peer: EndpointState): SyncByteStream => ({
    send: (bytes) => {
      if (self.closed || peer.closed) return;
      const copy = Uint8Array.from(bytes);
      queueMicrotask(() => deliverMessage(peer, copy));
    },
    onMessage: (cb) => {
      if (self.closed) return () => undefined;
      self.messageListeners.add(cb);
      if (self.pendingMessages.length > 0) {
        const queued = self.pendingMessages.splice(0, self.pendingMessages.length);
        queueMicrotask(() => {
          for (const frame of queued) {
            if (!self.closed && self.messageListeners.has(cb)) {
              cb(frame);
            }
          }
        });
      }
      return () => {
        self.messageListeners.delete(cb);
      };
    },
    close: (code = 1000, reason = "") => {
      const info: SyncByteStreamCloseInfo = { code, reason };
      deliverClose(self, info);
      queueMicrotask(() => deliverClose(peer, info));
    },
    onClose: (cb) => {
      if (self.closed) {
        const info = self.closeInfo ?? {};
        queueMicrotask(() => cb(info));
        return () => undefined;
      }
      self.closeListeners.add(cb);
      return () => {
        self.closeListeners.delete(cb);
      };
    },
    flush: () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            queueMicrotask(() => queueMicrotask(resolve));
          }),
      ),
    isClosed: () => self.closed,
    bufferedAmount: () => 0,
  });

  return [makeStream(stateA, stateB), makeStream(stateB, stateA)] as const;
}

interface InboundStreamLimits {
  readonly maxFrameBytes?: number;
  readonly maxBufferedFrames?: number;
  readonly maxBufferedBytes?: number;
}

type NormalizedWsPayload =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "invalid" };

function normalizeWsPayload(data: unknown, maxFrameBytes: number): NormalizedWsPayload {
  if (data instanceof Uint8Array) {
    if (data.byteLength > maxFrameBytes) return { kind: "too_large" };
    return { kind: "ok", bytes: Uint8Array.from(data) };
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > maxFrameBytes) return { kind: "too_large" };
    return { kind: "ok", bytes: Uint8Array.from(new Uint8Array(data)) };
  }
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength > maxFrameBytes) return { kind: "too_large" };
    return {
      kind: "ok",
      bytes: Uint8Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
    };
  }
  if (typeof data === "string") {
    if (Buffer.byteLength(data, "utf8") > maxFrameBytes) return { kind: "too_large" };
    return { kind: "ok", bytes: UTF8_ENCODER.encode(data) };
  }
  if (Array.isArray(data)) {
    const buffers = data.filter((chunk): chunk is Uint8Array => chunk instanceof Uint8Array);
    if (buffers.length === data.length) {
      let total = 0;
      for (const buf of buffers) {
        total += buf.byteLength;
        if (total > maxFrameBytes) return { kind: "too_large" };
      }
      return { kind: "ok", bytes: Uint8Array.from(Buffer.concat(buffers)) };
    }
  }
  return { kind: "invalid" };
}

function sendableWsCloseCode(code?: number): number {
  if (code === undefined) return 1000;
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return 1000;
}

function webSocketToSyncByteStream(
  ws: WebSocketLike,
  limits?: InboundStreamLimits,
): SyncByteStream {
  const maxFrameBytes = limits?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES;
  const maxBufferedFrames = limits?.maxBufferedFrames ?? PROFILE_SYNC_MAX_BUFFERED_FRAMES;
  const maxBufferedBytes = limits?.maxBufferedBytes ?? PROFILE_SYNC_MAX_BUFFERED_BYTES;
  try {
    ws.binaryType = "arraybuffer";
  } catch {
    // Some WebSocket implementations do not expose writable binaryType.
  }

  let closed = ws.readyState >= 2;
  let closeInfo: SyncByteStreamCloseInfo | null = null;
  const messageListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(info: SyncByteStreamCloseInfo) => void>();
  const pendingMessages: Array<Uint8Array> = [];
  let pendingBytes = 0;

  const emitClose = (info: SyncByteStreamCloseInfo) => {
    if (closed) return;
    closed = true;
    closeInfo = info;
    pendingMessages.length = 0;
    pendingBytes = 0;
    for (const listener of Array.from(closeListeners)) {
      listener(info);
    }
    messageListeners.clear();
    closeListeners.clear();
  };

  const closeSocketAndEmit = (code: number, reason: string) => {
    const safeCode = sendableWsCloseCode(code);
    const safeReason = reason.slice(0, 120);
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(safeCode, safeReason);
      }
    } catch {
      // Ignore close errors on already-broken sockets.
    }
    emitClose({ code: safeCode, reason: safeReason });
  };

  const emitMessage = (raw: unknown) => {
    if (closed) return;
    const normalized = normalizeWsPayload(raw, maxFrameBytes);
    if (normalized.kind === "too_large") {
      closeSocketAndEmit(1009, "frame_too_large");
      return;
    }
    if (normalized.kind === "invalid") return;
    const bytes = normalized.bytes;
    if (messageListeners.size === 0) {
      if (
        pendingMessages.length >= maxBufferedFrames ||
        pendingBytes + bytes.byteLength > maxBufferedBytes
      ) {
        closeSocketAndEmit(1008, "inbound_queue_overflow");
        return;
      }
      pendingMessages.push(bytes);
      pendingBytes += bytes.byteLength;
      return;
    }
    for (const listener of Array.from(messageListeners)) {
      listener(bytes);
    }
  };

  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("message", (event) => {
      const payload =
        typeof event === "object" && event !== null && "data" in event
          ? (event as { readonly data: unknown }).data
          : event;
      emitMessage(payload);
    });
    ws.addEventListener("close", (event) => {
      const code =
        typeof event === "object" && event !== null && "code" in event
          ? Number((event as { readonly code: unknown }).code)
          : undefined;
      const reason =
        typeof event === "object" && event !== null && "reason" in event
          ? String((event as { readonly reason: unknown }).reason)
          : undefined;
      emitClose({
        ...(code !== undefined && Number.isFinite(code) ? { code } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    });
    ws.addEventListener("error", () => {
      emitClose({ code: 1006, reason: "websocket_error" });
    });
  } else if (typeof ws.on === "function") {
    ws.on("message", (data: unknown) => emitMessage(data));
    ws.on("close", (code: unknown, reason: unknown) => {
      const codeNum = typeof code === "number" ? code : undefined;
      const reasonText =
        reason instanceof Uint8Array
          ? UTF8_DECODER.decode(reason)
          : typeof reason === "string"
            ? reason
            : undefined;
      emitClose({
        ...(codeNum !== undefined ? { code: codeNum } : {}),
        ...(reasonText !== undefined ? { reason: reasonText } : {}),
      });
    });
    ws.on("error", () => {
      emitClose({ code: 1006, reason: "websocket_error" });
    });
  }

  return {
    send: (bytes) => {
      if (closed || ws.readyState !== 1) return;
      try {
        ws.send(bytes);
      } catch {
        emitClose({ code: 1006, reason: "send_failed" });
      }
    },
    onMessage: (cb) => {
      if (closed) return () => undefined;
      messageListeners.add(cb);
      if (pendingMessages.length > 0) {
        const queued = pendingMessages.splice(0, pendingMessages.length);
        pendingBytes = 0;
        queueMicrotask(() => {
          for (const frame of queued) {
            if (!closed && messageListeners.has(cb)) {
              cb(frame);
            }
          }
        });
      }
      return () => {
        messageListeners.delete(cb);
      };
    },
    close: (code, reason) => {
      if (closed) return;
      const safeCode = sendableWsCloseCode(code);
      const safeReason = reason !== undefined ? reason.slice(0, 120) : "";
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(safeCode, safeReason);
        }
      } catch {
        // Ignore close errors on already-broken sockets.
      }
      emitClose({ code: safeCode, reason: safeReason });
    },
    onClose: (cb) => {
      if (closed) {
        const info = closeInfo ?? {};
        queueMicrotask(() => cb(info));
        return () => undefined;
      }
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
    isClosed: () => closed || ws.readyState >= 2,
    bufferedAmount: () => ws.bufferedAmount ?? 0,
  };
}

const effectSocketToSyncByteStream = Effect.fn("ProfileSync.effectSocketToSyncByteStream")(
  function* (socket: Socket.Socket, limits?: InboundStreamLimits) {
    const maxFrameBytes = limits?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES;
    const maxBufferedFrames = limits?.maxBufferedFrames ?? PROFILE_SYNC_MAX_BUFFERED_FRAMES;
    const maxBufferedBytes = limits?.maxBufferedBytes ?? PROFILE_SYNC_MAX_BUFFERED_BYTES;
    const reader = yield* socket.reader.pipe(
      Effect.mapError(
        (cause) =>
          new ProfileTransportError({
            reason: "stream_closed",
            detail: "Failed to acquire WebSocket reader.",
            cause,
          }),
      ),
    );
    const writer = yield* socket.writer;
    type OutboundItem =
      | Uint8Array
      | Socket.CloseEvent
      | { readonly _tag: "Flush"; readonly done: Deferred.Deferred<void> };
    const outbound = yield* Queue.unbounded<OutboundItem>();
    const closeFlushed = yield* Deferred.make<void>();

    let closed = false;
    let closing = false;
    let closeInfo: SyncByteStreamCloseInfo | null = null;
    const messageListeners = new Set<(bytes: Uint8Array) => void>();
    const closeListeners = new Set<(info: SyncByteStreamCloseInfo) => void>();
    const pendingMessages: Array<Uint8Array> = [];
    let pendingBytes = 0;

    const emitClose = (info: SyncByteStreamCloseInfo) => {
      if (closed) return;
      closed = true;
      closing = true;
      closeInfo = info;
      pendingMessages.length = 0;
      pendingBytes = 0;
      for (const listener of Array.from(closeListeners)) {
        listener(info);
      }
      messageListeners.clear();
      closeListeners.clear();
    };

    const emitMessage = (bytes: Uint8Array): boolean => {
      if (closed) return false;
      if (messageListeners.size === 0) {
        if (
          pendingMessages.length >= maxBufferedFrames ||
          pendingBytes + bytes.byteLength > maxBufferedBytes
        ) {
          return false;
        }
        pendingMessages.push(bytes);
        pendingBytes += bytes.byteLength;
        return true;
      }
      for (const listener of Array.from(messageListeners)) {
        listener(bytes);
      }
      return true;
    };

    // Per-frame pump runs for the socket lifetime; tracing every frame would flood spans.
    const pumpOutbound = Effect.fnUntraced(function* () {
      while (true) {
        const item = yield* Queue.take(outbound);
        if (!(item instanceof Uint8Array) && !(item instanceof Socket.CloseEvent)) {
          yield* Deferred.succeed(item.done, undefined);
          continue;
        }
        const result = yield* Effect.result(writer.write(item));
        if (result._tag === "Failure" || item instanceof Socket.CloseEvent) {
          yield* Deferred.succeed(closeFlushed, undefined);
          emitClose(
            item instanceof Socket.CloseEvent
              ? {
                  code: item.code,
                  ...(item.reason !== undefined ? { reason: item.reason } : {}),
                }
              : { code: 1006, reason: "write_failed" },
          );
          return;
        }
      }
    });

    // Per-frame pump runs for the socket lifetime; tracing every frame would flood spans.
    const pumpInbound = Effect.fnUntraced(function* () {
      while (true) {
        const pulled = yield* Effect.result(reader.pull);
        if (pulled._tag === "Failure") {
          yield* Deferred.succeed(closeFlushed, undefined);
          const reason = pulled.failure.reason;
          emitClose(
            reason._tag === "SocketCloseError"
              ? {
                  code: reason.code,
                  ...(reason.closeReason !== undefined ? { reason: reason.closeReason } : {}),
                }
              : { code: 1006, reason: "read_closed" },
          );
          return;
        }
        for (const chunk of pulled.success) {
          const chunkLen =
            typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
          if (chunkLen > maxFrameBytes) {
            Queue.offerUnsafe(outbound, new Socket.CloseEvent(1009, "frame_too_large"));
            yield* Deferred.succeed(closeFlushed, undefined);
            emitClose({ code: 1009, reason: "frame_too_large" });
            return;
          }
          const bytes =
            typeof chunk === "string" ? UTF8_ENCODER.encode(chunk) : Uint8Array.from(chunk);
          if (!emitMessage(bytes)) {
            Queue.offerUnsafe(outbound, new Socket.CloseEvent(1008, "inbound_queue_overflow"));
            yield* Deferred.succeed(closeFlushed, undefined);
            emitClose({ code: 1008, reason: "inbound_queue_overflow" });
            return;
          }
        }
      }
    });

    yield* Effect.forkScoped(pumpOutbound());
    yield* Effect.forkScoped(pumpInbound());
    yield* Effect.addFinalizer(() =>
      Deferred.succeed(closeFlushed, undefined).pipe(
        Effect.andThen(
          Effect.sync(() => {
            emitClose({ code: 1000, reason: "scope_closed" });
          }),
        ),
      ),
    );

    const stream: SyncByteStream = {
      send: (bytes) => {
        if (closed || closing) return;
        Queue.offerUnsafe(outbound, Uint8Array.from(bytes));
      },
      onMessage: (cb) => {
        if (closed) return () => undefined;
        messageListeners.add(cb);
        if (pendingMessages.length > 0) {
          const queued = pendingMessages.splice(0, pendingMessages.length);
          pendingBytes = 0;
          queueMicrotask(() => {
            for (const frame of queued) {
              if (!closed && messageListeners.has(cb)) {
                cb(frame);
              }
            }
          });
        }
        return () => {
          messageListeners.delete(cb);
        };
      },
      close: (code, reason) => {
        if (closed || closing) return;
        closing = true;
        const safeCode = sendableWsCloseCode(code);
        const safeReason = reason !== undefined ? reason.slice(0, 120) : undefined;
        Queue.offerUnsafe(outbound, new Socket.CloseEvent(safeCode, safeReason));
      },
      onClose: (cb) => {
        if (closed) {
          const info = closeInfo ?? {};
          queueMicrotask(() => cb(info));
          return () => undefined;
        }
        closeListeners.add(cb);
        return () => {
          closeListeners.delete(cb);
        };
      },
      // Per-socket flush helper; session span already wraps callers.
      flush: Effect.fnUntraced(function* () {
        if (closed) return;
        if (closing) {
          yield* Deferred.await(closeFlushed).pipe(
            Effect.timeoutOption(Duration.millis(500)),
            Effect.asVoid,
          );
          return;
        }
        const done = yield* Deferred.make<void>();
        Queue.offerUnsafe(outbound, { _tag: "Flush", done });
        yield* Deferred.await(done).pipe(Effect.timeoutOption(Duration.millis(500)), Effect.asVoid);
      }),
      isClosed: () => closed || closing,
      bufferedAmount: () => 0,
    };
    return stream;
  },
);

function buildProfileSyncWsUrl(
  baseUrl: string,
  pathOverride?: string,
): Result.Result<string, ProfileTransportError> {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "http:") {
      parsed.protocol = "ws:";
    } else if (parsed.protocol === "https:") {
      parsed.protocol = "wss:";
    } else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return Result.fail(
        new ProfileTransportError({
          reason: "invalid_route",
          detail: `Unsupported profile sync scheme ${parsed.protocol}.`,
        }),
      );
    }
    if (pathOverride !== undefined) {
      if (
        parsed.pathname === "" ||
        parsed.pathname === "/" ||
        parsed.pathname === PROFILE_SYNC_PATH
      ) {
        parsed.pathname = pathOverride;
      }
    } else if (parsed.pathname === "" || parsed.pathname === "/") {
      parsed.pathname = PROFILE_SYNC_PATH;
    }
    parsed.search = "";
    parsed.hash = "";
    return Result.succeed(parsed.toString());
  } catch (cause) {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Failed to parse peer origin URL for profile sync.",
        cause,
      }),
    );
  }
}

export const dialProfileSyncWebSocket = Effect.fn("ProfileSync.dialProfileSyncWebSocket")(
  function* (
    baseUrl: string,
    options?: {
      readonly connectTimeoutMs?: number;
      readonly maxFrameBytes?: number;
      readonly path?: string;
    },
  ) {
    const wsUrl = yield* Effect.fromResult(buildProfileSyncWsUrl(baseUrl, options?.path));
    const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
    const timeoutMs = options?.connectTimeoutMs ?? PROFILE_SYNC_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const maxFrameBytes = options?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES;
    const maybeStream = yield* Effect.callback<SyncByteStream, ProfileTransportError>((resume) => {
      let settled = false;
      const ws = new NodeWS.WebSocket(wsUrl, {
        maxPayload: maxFrameBytes,
        perMessageDeflate: false,
        headers: { [CLIENT_VERSION_HEADER]: versionPolicy.serverVersion },
      });
      ws.binaryType = "arraybuffer";
      const cleanupHandshakeListeners = () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
        ws.off("unexpected-response", onUnexpectedResponse);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        const stream = webSocketToSyncByteStream(ws as unknown as WebSocketLike, {
          maxFrameBytes,
        });
        cleanupHandshakeListeners();
        resume(Effect.succeed(stream));
      };
      const onUnexpectedResponse = (
        _req: unknown,
        res: { readonly statusCode?: number; resume?: () => void },
      ) => {
        if (settled) return;
        settled = true;
        cleanupHandshakeListeners();
        ws.on("error", () => undefined);
        try {
          res.resume?.();
        } catch {
          // Ignore response drain errors on rejected upgrade.
        }
        const statusCode = res.statusCode ?? 0;
        const reason =
          statusCode === 429
            ? "rate_limited"
            : statusCode === 404 || statusCode === 405 || statusCode === 426
              ? "upgrade_rejected"
              : "connect_failed";
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors on rejected upgrade.
        }
        resume(
          Effect.fail(
            new ProfileTransportError({
              reason,
              detail: `Profile sync WebSocket upgrade rejected with HTTP ${statusCode || "error"}.`,
            }),
          ),
        );
      };
      const onError = () => {
        if (settled) return;
        settled = true;
        cleanupHandshakeListeners();
        resume(
          Effect.fail(
            new ProfileTransportError({
              reason: "connect_failed",
              detail: "Failed to connect WebSocket to profile sync peer.",
            }),
          ),
        );
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanupHandshakeListeners();
        resume(
          Effect.fail(
            new ProfileTransportError({
              reason: "connect_failed",
              detail: "Profile sync WebSocket closed before handshake opened.",
            }),
          ),
        );
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      ws.on("unexpected-response", onUnexpectedResponse);
      return Effect.sync(() => {
        cleanupHandshakeListeners();
        if (!settled && (ws.readyState === 0 || ws.readyState === 1)) {
          ws.on("error", () => undefined);
          try {
            if (ws.readyState === 0) {
              ws.terminate();
            } else {
              ws.close(1000, "cancelled");
            }
          } catch {
            // Ignore close failures during cancellation.
          }
        }
      });
    }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));

    if (Option.isNone(maybeStream)) {
      return yield* new ProfileTransportError({
        reason: "timeout",
        detail: "Timed out connecting WebSocket to profile sync peer.",
      });
    }
    return maybeStream.value;
  },
);

type InboundStreamEvent =
  | { readonly kind: "frame"; readonly bytes: Uint8Array }
  | { readonly kind: "close"; readonly info: SyncByteStreamCloseInfo };

interface AttachedStreamInbox {
  readonly takeEvent: Effect.Effect<InboundStreamEvent>;
  readonly detach: () => void;
}

// Shares the enclosing handshake or session span.
const attachStreamInbox = Effect.fnUntraced(function* (
  stream: SyncByteStream,
  limits?: InboundStreamLimits,
) {
  const maxFrameBytes = limits?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES;
  const maxBufferedFrames = limits?.maxBufferedFrames ?? PROFILE_SYNC_MAX_BUFFERED_FRAMES;
  const maxBufferedBytes = limits?.maxBufferedBytes ?? PROFILE_SYNC_MAX_BUFFERED_BYTES;
  const queue = yield* Queue.bounded<InboundStreamEvent>(maxBufferedFrames + 1);
  let queuedFrames = 0;
  let queuedBytes = 0;
  let overflowed = false;

  const offMsg = stream.onMessage((bytes) => {
    if (overflowed) return;
    if (bytes.byteLength > maxFrameBytes) {
      overflowed = true;
      stream.close(1009, "frame_too_large");
      Queue.offerUnsafe(queue, {
        kind: "close",
        info: { code: 1009, reason: "frame_too_large" },
      });
      return;
    }
    if (queuedFrames >= maxBufferedFrames || queuedBytes + bytes.byteLength > maxBufferedBytes) {
      overflowed = true;
      stream.close(1008, "inbound_queue_overflow");
      Queue.offerUnsafe(queue, {
        kind: "close",
        info: { code: 1008, reason: "inbound_queue_overflow" },
      });
      return;
    }
    queuedFrames += 1;
    queuedBytes += bytes.byteLength;
    Queue.offerUnsafe(queue, { kind: "frame", bytes });
  });
  const offClose = stream.onClose((info) => {
    Queue.offerUnsafe(queue, { kind: "close", info });
  });
  const takeEvent = Effect.tap(Queue.take(queue), (event) =>
    Effect.sync(() => {
      if (event.kind === "frame") {
        queuedFrames = Math.max(0, queuedFrames - 1);
        queuedBytes = Math.max(0, queuedBytes - event.bytes.byteLength);
      }
    }),
  );
  return {
    takeEvent,
    detach: () => {
      offMsg();
      offClose();
    },
  } satisfies AttachedStreamInbox;
});

const readNextFrame =
  /* Used inside handshake and frame loops; parent operation owns tracing. */
  Effect.fnUntraced(function* (inbox: AttachedStreamInbox, timeoutMs: number) {
    const next = yield* inbox.takeEvent.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
    if (Option.isNone(next)) {
      return yield* new ProfileTransportError({
        reason: "timeout",
        detail: "Timed out waiting for peer frame.",
      });
    }
    if (next.value.kind === "close") {
      return yield* new ProfileTransportError({
        reason: "stream_closed",
        detail: `Peer closed stream (${next.value.info.code ?? 0}: ${next.value.info.reason ?? ""}).`,
      });
    }
    if (next.value.bytes.byteLength > PROFILE_SYNC_MAX_FRAME_BYTES) {
      return yield* new ProfileTransportError({
        reason: "protocol_error",
        detail: "Received oversized frame exceeding 1 MiB limit.",
      });
    }
    return next.value.bytes;
  });

function parseHandshakeMessage(bytes: Uint8Array): HandshakeMessage | null {
  if (bytes.byteLength > PROFILE_SYNC_MAX_FRAME_BYTES) return null;
  const parsed = decodeJsonBytes(bytes);
  if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  switch (obj.type) {
    case "hello":
      if (
        typeof obj.protocol === "number" &&
        typeof obj.profileId === "string" &&
        typeof obj.memberId === "string" &&
        typeof obj.ephPubI === "string"
      ) {
        return {
          type: "hello",
          protocol: obj.protocol,
          profileId: obj.profileId,
          memberId: obj.memberId,
          ephPubI: obj.ephPubI,
        };
      }
      return null;
    case "server_auth":
      if (
        typeof obj.protocol === "number" &&
        typeof obj.profileId === "string" &&
        typeof obj.memberId === "string" &&
        typeof obj.ephPubR === "string" &&
        typeof obj.sigR === "string" &&
        typeof obj.serverWallMs === "number" &&
        Number.isSafeInteger(obj.serverWallMs) &&
        obj.serverWallMs >= 0
      ) {
        return {
          type: "server_auth",
          protocol: obj.protocol,
          profileId: obj.profileId,
          memberId: obj.memberId,
          ephPubR: obj.ephPubR,
          sigR: obj.sigR,
          serverWallMs: obj.serverWallMs,
        };
      }
      return null;
    case "client_auth":
      if (
        typeof obj.sigI === "string" &&
        typeof obj.clientWallMs === "number" &&
        Number.isSafeInteger(obj.clientWallMs) &&
        obj.clientWallMs >= 0
      ) {
        return {
          type: "client_auth",
          sigI: obj.sigI,
          clientWallMs: obj.clientWallMs,
        };
      }
      return null;
    case "reject":
      if (typeof obj.reason === "string") {
        return { type: "reject", reason: obj.reason };
      }
      return null;
    default:
      return null;
  }
}

function mapRejectReason(
  reason: string,
): "profile_mismatch" | "unauthorized_member" | "invalid_signature" | "handshake_failed" {
  if (reason === "profile_mismatch") return "profile_mismatch";
  if (reason === "unauthorized_member") return "unauthorized_member";
  if (reason === "invalid_signature") return "invalid_signature";
  return "handshake_failed";
}

function sendRejectAndClose(stream: SyncByteStream, reason: string, code: number): void {
  stream.send(encodeJsonBytes({ type: "reject", reason }));
  stream.close(code, reason);
}

const runSigmaHandshakeInitiatorWithInbox = Effect.fn("ProfileSync.sigmaHandshakeInitiator")(
  function* (stream: SyncByteStream, inbox: AttachedStreamInbox, options: SigmaHandshakeOptions) {
    const timeoutMs = options.handshakeTimeoutMs ?? PROFILE_SYNC_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const ephI = generateEphemeralX25519KeyPair();

    stream.send(
      encodeJsonBytes({
        type: "hello",
        protocol: PROFILE_SYNC_PROTOCOL_VERSION,
        profileId: options.profileId,
        memberId: options.localMemberId,
        ephPubI: bytesToBase64(ephI.pubRaw),
      }),
    );

    const frame = yield* readNextFrame(inbox, timeoutMs);
    const serverMsg = parseHandshakeMessage(frame);
    if (serverMsg === null) {
      stream.close(4002, "invalid_server_auth");
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Received malformed server_auth frame during SIGMA-I handshake.",
      });
    }
    if (serverMsg.type === "reject") {
      stream.close(4001, serverMsg.reason);
      return yield* new ProfileTransportError({
        reason: mapRejectReason(serverMsg.reason),
        detail: `Peer rejected SIGMA-I handshake: ${serverMsg.reason}.`,
      });
    }
    if (serverMsg.type !== "server_auth") {
      stream.close(4002, "unexpected_handshake_message");
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Expected server_auth message during SIGMA-I handshake.",
      });
    }
    if (serverMsg.protocol !== PROFILE_SYNC_PROTOCOL_VERSION) {
      sendRejectAndClose(stream, "unsupported_protocol", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: `Unsupported profile sync protocol ${serverMsg.protocol}.`,
      });
    }
    if (serverMsg.profileId !== options.profileId) {
      sendRejectAndClose(stream, "profile_mismatch", 4001);
      return yield* new ProfileTransportError({
        reason: "profile_mismatch",
        detail: "Responder profileId does not match local profileId.",
      });
    }

    const peerMemberId = serverMsg.memberId as ProfileMemberId;
    if (
      peerMemberId === options.localMemberId ||
      (options.expectedPeerMemberId !== undefined && peerMemberId !== options.expectedPeerMemberId)
    ) {
      sendRejectAndClose(stream, "unauthorized_member", 4003);
      return yield* new ProfileTransportError({
        reason: "unauthorized_member",
        detail: "Responder memberId is invalid or does not match expected peer.",
      });
    }
    const peerIdentity = options.resolveActiveMember(peerMemberId);
    if (peerIdentity === null) {
      sendRejectAndClose(stream, "unauthorized_member", 4003);
      return yield* new ProfileTransportError({
        reason: "unauthorized_member",
        detail: "Responder is not an active member of the local profile roster.",
      });
    }

    const ephPubR = parseRaw32PublicKey(serverMsg.ephPubR);
    const sigR = tryBase64ToBytes(serverMsg.sigR);
    if (ephPubR === null || sigR === null || sigR.byteLength !== 64) {
      sendRejectAndClose(stream, "invalid_signature", 4003);
      return yield* new ProfileTransportError({
        reason: "invalid_signature",
        detail: "Responder ephemeral key or signature has invalid encoding or length.",
      });
    }

    // Responder proves identity and authenticates serverWallMs before initiator discloses sigI.
    const verifiedR = verifySigmaTranscript(
      {
        role: "responder",
        profileId: options.profileId,
        ephPubI: ephI.pubRaw,
        ephPubR,
        memberI: options.localMemberId,
        memberR: peerMemberId,
        responderWallMs: serverMsg.serverWallMs,
      },
      sigR,
      peerIdentity.signPubKeyB64,
    );
    if (!verifiedR) {
      sendRejectAndClose(stream, "invalid_signature", 4003);
      return yield* new ProfileTransportError({
        reason: "invalid_signature",
        detail: "Responder SIGMA-I Ed25519 signature verification failed.",
      });
    }

    const observedLocalWallMs = options.wallNowMs ?? (yield* Clock.currentTimeMillis);
    const sigI = signSigmaTranscript(
      {
        role: "initiator",
        profileId: options.profileId,
        ephPubI: ephI.pubRaw,
        ephPubR,
        memberI: options.localMemberId,
        memberR: peerMemberId,
        responderWallMs: serverMsg.serverWallMs,
        initiatorWallMs: observedLocalWallMs,
      },
      options.keys.signPrivDer,
    );

    const sessionKeysResult = deriveSigmaSessionKeys({
      myEphPrivDer: ephI.privDer,
      peerEphPubRaw: ephPubR,
      profileId: options.profileId,
      ephPubI: ephI.pubRaw,
      ephPubR,
      memberI: options.localMemberId,
      memberR: peerMemberId,
      responderWallMs: serverMsg.serverWallMs,
      initiatorWallMs: observedLocalWallMs,
    });
    if (Result.isFailure(sessionKeysResult)) {
      sendRejectAndClose(stream, "key_derivation_failed", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Failed to derive SIGMA-I initiator session keys.",
        cause: sessionKeysResult.failure,
      });
    }

    stream.send(
      encodeJsonBytes({
        type: "client_auth",
        sigI: bytesToBase64(sigI),
        clientWallMs: observedLocalWallMs,
      }),
    );

    const framer = createSigmaSessionFramer({
      role: "initiator",
      keyI2R: sessionKeysResult.success.keyI2R,
      keyR2I: sessionKeysResult.success.keyR2I,
      profileId: options.profileId,
      transcriptHash: sessionKeysResult.success.transcriptHash,
      createdAtMs: observedLocalWallMs,
    });

    return {
      role: "initiator",
      profileId: options.profileId,
      localMemberId: options.localMemberId,
      peerMemberId,
      peerWallMs: serverMsg.serverWallMs,
      observedLocalWallMs,
      framer,
      transcriptHash: sessionKeysResult.success.transcriptHash,
    } satisfies SigmaHandshakeResult;
  },
);

const runSigmaHandshakeResponderWithInbox = Effect.fn("ProfileSync.sigmaHandshakeResponder")(
  function* (stream: SyncByteStream, inbox: AttachedStreamInbox, options: SigmaHandshakeOptions) {
    const timeoutMs = options.handshakeTimeoutMs ?? PROFILE_SYNC_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const helloFrame = yield* readNextFrame(inbox, timeoutMs);
    const helloMsg = parseHandshakeMessage(helloFrame);
    if (helloMsg === null || helloMsg.type !== "hello") {
      sendRejectAndClose(stream, "invalid_hello", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Expected hello message to initiate SIGMA-I handshake.",
      });
    }
    if (helloMsg.protocol !== PROFILE_SYNC_PROTOCOL_VERSION) {
      sendRejectAndClose(stream, "unsupported_protocol", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: `Unsupported profile sync protocol ${helloMsg.protocol}.`,
      });
    }
    if (helloMsg.profileId !== options.profileId) {
      sendRejectAndClose(stream, "profile_mismatch", 4001);
      return yield* new ProfileTransportError({
        reason: "profile_mismatch",
        detail: "Initiator profileId does not match local profileId.",
      });
    }

    const peerMemberId = helloMsg.memberId as ProfileMemberId;
    if (
      peerMemberId === options.localMemberId ||
      (options.expectedPeerMemberId !== undefined && peerMemberId !== options.expectedPeerMemberId)
    ) {
      sendRejectAndClose(stream, "unauthorized_member", 4003);
      return yield* new ProfileTransportError({
        reason: "unauthorized_member",
        detail: "Initiator memberId is invalid or does not match expected peer.",
      });
    }
    const peerIdentity = options.resolveActiveMember(peerMemberId);
    if (peerIdentity === null) {
      sendRejectAndClose(stream, "unauthorized_member", 4003);
      return yield* new ProfileTransportError({
        reason: "unauthorized_member",
        detail: "Initiator is not an active member of the local profile roster.",
      });
    }

    const ephPubI = parseRaw32PublicKey(helloMsg.ephPubI);
    if (ephPubI === null) {
      sendRejectAndClose(stream, "invalid_hello", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Initiator ephemeral X25519 public key must be 32 bytes.",
      });
    }

    const ephR = generateEphemeralX25519KeyPair();
    const serverWallMs = options.wallNowMs ?? (yield* Clock.currentTimeMillis);
    const sigR = signSigmaTranscript(
      {
        role: "responder",
        profileId: options.profileId,
        ephPubI,
        ephPubR: ephR.pubRaw,
        memberI: peerMemberId,
        memberR: options.localMemberId,
        responderWallMs: serverWallMs,
      },
      options.keys.signPrivDer,
    );

    stream.send(
      encodeJsonBytes({
        type: "server_auth",
        protocol: PROFILE_SYNC_PROTOCOL_VERSION,
        profileId: options.profileId,
        memberId: options.localMemberId,
        ephPubR: bytesToBase64(ephR.pubRaw),
        sigR: bytesToBase64(sigR),
        serverWallMs,
      }),
    );

    const authFrame = yield* readNextFrame(inbox, timeoutMs);
    const clientMsg = parseHandshakeMessage(authFrame);
    if (clientMsg === null) {
      sendRejectAndClose(stream, "invalid_client_auth", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Received malformed client_auth frame during SIGMA-I handshake.",
      });
    }
    if (clientMsg.type === "reject") {
      stream.close(4001, clientMsg.reason);
      return yield* new ProfileTransportError({
        reason: mapRejectReason(clientMsg.reason),
        detail: `Initiator rejected SIGMA-I handshake: ${clientMsg.reason}.`,
      });
    }
    if (clientMsg.type !== "client_auth") {
      sendRejectAndClose(stream, "unexpected_handshake_message", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Expected client_auth message to complete SIGMA-I handshake.",
      });
    }

    const sigI = tryBase64ToBytes(clientMsg.sigI);
    if (sigI === null || sigI.byteLength !== 64) {
      sendRejectAndClose(stream, "invalid_signature", 4003);
      return yield* new ProfileTransportError({
        reason: "invalid_signature",
        detail: "Initiator SIGMA-I signature has invalid encoding or length.",
      });
    }
    const verifiedI = verifySigmaTranscript(
      {
        role: "initiator",
        profileId: options.profileId,
        ephPubI,
        ephPubR: ephR.pubRaw,
        memberI: peerMemberId,
        memberR: options.localMemberId,
        responderWallMs: serverWallMs,
        initiatorWallMs: clientMsg.clientWallMs,
      },
      sigI,
      peerIdentity.signPubKeyB64,
    );
    if (!verifiedI) {
      sendRejectAndClose(stream, "invalid_signature", 4003);
      return yield* new ProfileTransportError({
        reason: "invalid_signature",
        detail: "Initiator SIGMA-I Ed25519 signature verification failed.",
      });
    }

    const observedLocalWallMs = options.wallNowMs ?? (yield* Clock.currentTimeMillis);
    const sessionKeysResult = deriveSigmaSessionKeys({
      myEphPrivDer: ephR.privDer,
      peerEphPubRaw: ephPubI,
      profileId: options.profileId,
      ephPubI,
      ephPubR: ephR.pubRaw,
      memberI: peerMemberId,
      memberR: options.localMemberId,
      responderWallMs: serverWallMs,
      initiatorWallMs: clientMsg.clientWallMs,
    });
    if (Result.isFailure(sessionKeysResult)) {
      sendRejectAndClose(stream, "key_derivation_failed", 4002);
      return yield* new ProfileTransportError({
        reason: "handshake_failed",
        detail: "Failed to derive SIGMA-I responder session keys.",
        cause: sessionKeysResult.failure,
      });
    }

    const framer = createSigmaSessionFramer({
      role: "responder",
      keyI2R: sessionKeysResult.success.keyI2R,
      keyR2I: sessionKeysResult.success.keyR2I,
      profileId: options.profileId,
      transcriptHash: sessionKeysResult.success.transcriptHash,
      createdAtMs: observedLocalWallMs,
    });

    return {
      role: "responder",
      profileId: options.profileId,
      localMemberId: options.localMemberId,
      peerMemberId,
      peerWallMs: clientMsg.clientWallMs,
      observedLocalWallMs,
      framer,
      transcriptHash: sessionKeysResult.success.transcriptHash,
    } satisfies SigmaHandshakeResult;
  },
);

export const runSigmaHandshakeInitiator = Effect.fn("ProfileSync.runSigmaHandshakeInitiator")(
  function* (stream: SyncByteStream, options: SigmaHandshakeOptions) {
    const inbox = yield* attachStreamInbox(stream);
    return yield* runSigmaHandshakeInitiatorWithInbox(stream, inbox, options).pipe(
      Effect.ensuring(Effect.sync(() => inbox.detach())),
    );
  },
);

export const runSigmaHandshakeResponder = Effect.fn("ProfileSync.runSigmaHandshakeResponder")(
  function* (stream: SyncByteStream, options: SigmaHandshakeOptions) {
    const inbox = yield* attachStreamInbox(stream);
    return yield* runSigmaHandshakeResponderWithInbox(stream, inbox, options).pipe(
      Effect.ensuring(Effect.sync(() => inbox.detach())),
    );
  },
);

const loadRosterFromLedger = Effect.fn("ProfileSync.loadRosterFromLedger")(function* (
  ledger: ProfileLedger["Service"],
) {
  const profile = yield* ledger.getProfile().pipe(
    Effect.mapError(
      (cause) =>
        new ProfileTransportError({
          reason: "ledger_failed",
          detail: "Failed to load local profile metadata.",
          cause,
        }),
    ),
  );
  if (profile === null) {
    return yield* new ProfileTransportError({
      reason: "not_initialized",
      detail: "Profile ledger is not initialized.",
    });
  }
  const memberEntries = yield* ledger.listEntries(MEMBER_NAMESPACE).pipe(
    Effect.mapError(
      (cause) =>
        new ProfileTransportError({
          reason: "ledger_failed",
          detail: "Failed to load member entries.",
          cause,
        }),
    ),
  );
  const decisions = yield* ledger.listLocalDecisions().pipe(
    Effect.mapError(
      (cause) =>
        new ProfileTransportError({
          reason: "ledger_failed",
          detail: "Failed to load local roster decisions.",
          cause,
        }),
    ),
  );
  const roster = resolveRoster(memberEntries, profile.founderMemberId, decisions);
  return { profile, roster } as const;
});

function rosterToActiveResolver(roster: ResolvedRoster): ActiveMemberResolver {
  return (memberId) => {
    if (!roster.activeMembers.has(memberId)) return null;
    const identity = roster.identities.get(memberId);
    if (identity === undefined) return null;
    return { memberId, signPubKeyB64: identity.signPubKeyB64 };
  };
}

function memberEntryMergePriority(entry: SignedLedgerEntry): number {
  if (entry.ns !== MEMBER_NAMESPACE) return 2;
  const parsed = parseMemberKey(entry.key);
  if (parsed !== null && parsed.kind === "admit") return 0;
  return 1;
}

function excludedOriginsFromRoster(roster: ResolvedRoster): ReadonlySet<ProfileMemberId> {
  const excluded = new Set<ProfileMemberId>(roster.removedMembers);
  for (const id of roster.unkeptChildren) excluded.add(id);
  for (const id of roster.disputedMembers) excluded.add(id);
  return excluded;
}

function parseSyncWireMessage(bytes: Uint8Array): SyncWireMessage | null {
  if (bytes.byteLength > PROFILE_SYNC_MAX_FRAME_BYTES) return null;
  const parsed = decodeJsonBytes(bytes);
  if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  switch (obj.type) {
    case "hello_meta":
      return typeof obj.replicaId === "string" &&
        typeof obj.localMaxSeq === "number" &&
        typeof obj.observedPeerSeq === "number" &&
        typeof obj.wallMs === "number" &&
        typeof obj.digests === "object" &&
        obj.digests !== null &&
        !Array.isArray(obj.digests)
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "seq_ack":
      return typeof obj.forReplicaId === "string" && typeof obj.observedMaxSeq === "number"
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "nudge":
      return typeof obj.feedSeq === "number" ? (obj as unknown as SyncWireMessage) : null;
    case "pull":
      return typeof obj.afterFeedSeq === "number" && typeof obj.limit === "number"
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "pull_resp":
      return Array.isArray(obj.items) &&
        typeof obj.nextFeedSeq === "number" &&
        typeof obj.hasMore === "boolean"
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "manifest_req":
      return typeof obj.ns === "string" ? (obj as unknown as SyncWireMessage) : null;
    case "manifest_resp":
      return typeof obj.ns === "string" && Array.isArray(obj.items)
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "entries_req":
      return Array.isArray(obj.entryIds) &&
        obj.entryIds.every((id): id is string => typeof id === "string")
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "entries_resp":
      return Array.isArray(obj.entries) ? (obj as unknown as SyncWireMessage) : null;
    case "blobs_req":
      return Array.isArray(obj.hashes) &&
        obj.hashes.every((h): h is string => typeof h === "string")
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "blobs_resp":
      return Array.isArray(obj.blobs) ? (obj as unknown as SyncWireMessage) : null;
    case "blob_chunk":
      return typeof obj.hash === "string" &&
        typeof obj.offset === "number" &&
        Number.isSafeInteger(obj.offset) &&
        typeof obj.totalBytes === "number" &&
        Number.isSafeInteger(obj.totalBytes) &&
        typeof obj.dataBase64 === "string"
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "digests_req":
      return typeof obj.reqId === "string"
        ? { type: "digests_req", reqId: obj.reqId }
        : { type: "digests_req" };
    case "digests_resp":
      return typeof obj.digests === "object" &&
        obj.digests !== null &&
        !Array.isArray(obj.digests) &&
        Object.values(obj.digests).every((value) => typeof value === "string")
        ? (obj as unknown as SyncWireMessage)
        : null;
    case "ping":
    case "pong":
      return typeof obj.wallMs === "number" ? (obj as unknown as SyncWireMessage) : null;
    case "sync_done":
      return { type: "sync_done" };
    default:
      return null;
  }
}

function chunkArray<T>(items: ReadonlyArray<T>, chunkSize: number): Array<ReadonlyArray<T>> {
  const out: Array<ReadonlyArray<T>> = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    out.push(items.slice(i, i + chunkSize));
  }
  return out;
}

export const startPersistentSyncSession = Effect.fn("ProfileSync.startPersistentSyncSession")(
  function* (
    stream: SyncByteStream,
    role: "initiator" | "responder",
    ledger: ProfileLedger["Service"],
    keys: MemberKeyPair,
    options?: SyncSessionOptions,
  ) {
    const inbox = yield* attachStreamInbox(stream);
    yield* Effect.addFinalizer(() => Effect.sync(() => inbox.detach()));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (stream.isClosed?.() !== true) {
          stream.close(1000, "scope_closed");
        }
      }),
    );

    // Session helpers below share the enclosing startPersistentSyncSession span.
    const getWallNowMs = Effect.fnUntraced(function* () {
      return options?.wallNowMs !== undefined
        ? options.wallNowMs()
        : yield* Clock.currentTimeMillis;
    });

    const initialLoaded = yield* loadRosterFromLedger(ledger);
    const localProfile = initialLoaded.profile;
    let currentRoster = initialLoaded.roster;
    let lastRosterFeedSeq = localProfile.nextFeedSeq;

    const handshakeNowMs = yield* getWallNowMs();
    const handshakeOptions: SigmaHandshakeOptions = {
      profileId: localProfile.profileId,
      localMemberId: localProfile.memberId,
      keys,
      resolveActiveMember: rosterToActiveResolver(currentRoster),
      ...(options?.expectedPeerMemberId !== undefined
        ? { expectedPeerMemberId: options.expectedPeerMemberId }
        : {}),
      wallNowMs: handshakeNowMs,
      ...(options?.handshakeTimeoutMs !== undefined
        ? { handshakeTimeoutMs: options.handshakeTimeoutMs }
        : {}),
    };

    const handshake =
      role === "initiator"
        ? yield* runSigmaHandshakeInitiatorWithInbox(stream, inbox, handshakeOptions)
        : yield* runSigmaHandshakeResponderWithInbox(stream, inbox, handshakeOptions);
    options?.onAuthenticated?.();

    const clockReport: AuthenticatedClockReport = {
      sourceId: `peer:${handshake.peerMemberId}`,
      sourceKind: "sigma_peer",
      reportedRemoteWallMs: handshake.peerWallMs,
      observedLocalWallMs: handshake.observedLocalWallMs,
      observedAtMs: handshake.observedLocalWallMs,
    };
    options?.clockTracker?.recordReport(clockReport);
    options?.onClockReport?.(clockReport);

    const requestTimeoutMs = options?.requestTimeoutMs ?? PROFILE_SYNC_DEFAULT_REQUEST_TIMEOUT_MS;
    const maxChunkBytes = options?.maxChunkBytes ?? PROFILE_SYNC_BLOB_CHUNK_BYTES;
    const sessionId = `sess-${randomToken(12)}`;

    let reqCounter = 0;
    const nextReqId = (): string => {
      reqCounter += 1;
      return `${role[0]}-${reqCounter}`;
    };

    const sendEncrypted = Effect.fnUntraced(function* (message: SyncWireMessage) {
      if (sessionClosed || stream.isClosed?.() === true) {
        return yield* (
          sessionCloseError ??
          new ProfileTransportError({
            reason: "stream_closed",
            detail: "SIGMA-I session is closed.",
          })
        );
      }
      const nowMs = yield* getWallNowMs();
      const encrypted = handshake.framer.encryptFrame(encodeJsonBytes(message), nowMs);
      if (Result.isFailure(encrypted)) {
        stream.close(4008, encrypted.failure.reason);
        return yield* new ProfileTransportError({
          reason: "protocol_error",
          detail: "Failed to encrypt outgoing SIGMA-I session frame.",
          cause: encrypted.failure,
        });
      }
      stream.send(encrypted.success);
      if (message.type === "blob_chunk" || message.type === "blobs_resp") {
        yield* FeatureMetrics.sample(
          FeatureMetrics.profileSyncBytes,
          encrypted.success.byteLength,
          {
            direction: "sent",
            kind: "blob",
          },
        );
      } else if (
        message.type === "pull_resp" ||
        message.type === "manifest_resp" ||
        message.type === "entries_resp"
      ) {
        yield* FeatureMetrics.sample(
          FeatureMetrics.profileSyncBytes,
          encrypted.success.byteLength,
          {
            direction: "sent",
            kind: "delta",
          },
        );
      }
    });

    const peerHelloDeferred = yield* Deferred.make<
      Extract<SyncWireMessage, { readonly type: "hello_meta" }>,
      ProfileTransportError
    >();
    const peerSeqAckDeferred = yield* Deferred.make<
      Extract<SyncWireMessage, { readonly type: "seq_ack" }>,
      ProfileTransportError
    >();
    const peerSyncDoneDeferred = yield* Deferred.make<void, ProfileTransportError>();
    const closedDeferred = yield* Deferred.make<void>();
    const closedInfoDeferred = yield* Deferred.make<SyncByteStreamCloseInfo>();
    let latestCloseInfo: SyncByteStreamCloseInfo = {};
    let sessionClosed = false;
    let sessionCloseError: ProfileTransportError | null = null;
    const pullSemaphore = yield* Semaphore.make(1);

    const pendingResponses = new Map<
      string,
      Deferred.Deferred<SyncWireMessage, ProfileTransportError>
    >();
    const pendingBlobChunks = new Map<
      string,
      {
        readonly totalBytes: number;
        readonly buffer: Uint8Array;
        receivedBytes: number;
        readonly deferred: Deferred.Deferred<Uint8Array, ProfileTransportError>;
      }
    >();

    const failAllPending = Effect.fnUntraced(function* (
      error: ProfileTransportError,
      closeInfo?: SyncByteStreamCloseInfo,
    ) {
      sessionClosed = true;
      sessionCloseError ??= error;
      if (closeInfo !== undefined) {
        latestCloseInfo = closeInfo;
      }
      options?.sessionRegistry?.unregister(sessionId);
      yield* Deferred.fail(peerHelloDeferred, error);
      yield* Deferred.fail(peerSeqAckDeferred, error);
      yield* Deferred.fail(peerSyncDoneDeferred, error);
      for (const deferred of pendingResponses.values()) {
        yield* Deferred.fail(deferred, error);
      }
      pendingResponses.clear();
      for (const state of pendingBlobChunks.values()) {
        yield* Deferred.fail(state.deferred, error);
      }
      pendingBlobChunks.clear();
      yield* Deferred.succeed(closedInfoDeferred, latestCloseInfo);
      yield* Deferred.succeed(closedDeferred, undefined);
    });

    const requestMessage = Effect.fnUntraced(function* <TType extends SyncWireMessage["type"]>(
      buildRequest: (reqId: string) => SyncWireMessage,
      expectedType: TType,
    ) {
      if (sessionClosed || stream.isClosed?.() === true) {
        return yield* (
          sessionCloseError ??
          new ProfileTransportError({
            reason: "stream_closed",
            detail: "SIGMA-I session is closed.",
          })
        );
      }
      const reqId = nextReqId();
      const deferred = yield* Deferred.make<SyncWireMessage, ProfileTransportError>();
      pendingResponses.set(reqId, deferred);
      yield* sendEncrypted(buildRequest(reqId)).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            pendingResponses.delete(reqId);
          }),
        ),
      );
      const result = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(Duration.millis(requestTimeoutMs)),
        Effect.ensuring(
          Effect.sync(() => {
            pendingResponses.delete(reqId);
          }),
        ),
      );
      if (Option.isNone(result)) {
        return yield* new ProfileTransportError({
          reason: "timeout",
          detail: `Timed out waiting for ${expectedType} response from peer.`,
        });
      }
      if (result.value.type !== expectedType) {
        return yield* new ProfileTransportError({
          reason: "protocol_error",
          detail: `Expected ${expectedType} response, received ${result.value.type}.`,
        });
      }
      return result.value as Extract<SyncWireMessage, { readonly type: TType }>;
    });

    const refreshRoster = Effect.fnUntraced(function* () {
      const reloaded = yield* loadRosterFromLedger(ledger);
      currentRoster = reloaded.roster;
      lastRosterFeedSeq = reloaded.profile.nextFeedSeq;
      return reloaded;
    });

    const assertPeerStillActive = Effect.fnUntraced(function* () {
      const profile = yield* ledger.getProfile().pipe(Effect.orElseSucceed(() => null));
      if (profile === null) {
        const err = new ProfileTransportError({
          reason: "unauthorized_member",
          detail: "Local sync profile is no longer active.",
        });
        stream.close(4003, "member_removed");
        if (stream.flush !== undefined) {
          yield* stream.flush().pipe(Effect.ignore);
        }
        yield* failAllPending(err, { code: 4003, reason: "member_removed" });
        return false;
      }
      if (profile.nextFeedSeq !== lastRosterFeedSeq) {
        yield* refreshRoster().pipe(Effect.ignore);
      }
      if (!currentRoster.activeMembers.has(handshake.peerMemberId)) {
        const err = new ProfileTransportError({
          reason: "unauthorized_member",
          detail: `Peer member ${handshake.peerMemberId} is no longer active in the profile roster.`,
        });
        stream.close(4003, "member_removed");
        if (stream.flush !== undefined) {
          yield* stream.flush().pipe(Effect.ignore);
        }
        yield* failAllPending(err, { code: 4003, reason: "member_removed" });
        return false;
      }
      return true;
    });

    const mergeEntriesBatch = Effect.fnUntraced(function* (
      entries: ReadonlyArray<SignedLedgerEntry>,
    ) {
      if (entries.length === 0) {
        return {
          mergedCount: 0,
          changedNamespaces: new Set<string>(),
          maxEntryHlcWallMs: null as number | null,
        };
      }
      const ordered = [...entries].sort(
        (left, right) =>
          memberEntryMergePriority(left) - memberEntryMergePriority(right) ||
          left.originSeq - right.originSeq,
      );
      let remaining: Array<SignedLedgerEntry> = ordered;
      let mergedCount = 0;
      let sawMemberChange = false;
      const changedNamespaces = new Set<string>();
      let maxEntryHlcWallMs: number | null = null;
      const mergedByClass = new Map<FeatureMetrics.ProfileSyncEntryClass, number>();
      const nowMs = yield* getWallNowMs();

      const excludedOrigins = excludedOriginsFromRoster(currentRoster);

      // Retry unknown_origin entries while admit edges make progress so multi-hop admit chains converge in one batch.
      let progress = true;
      while (progress && remaining.length > 0) {
        progress = false;
        const deferred: Array<SignedLedgerEntry> = [];
        for (const entry of remaining) {
          const mergeRes = yield* Effect.result(
            ledger.mergeEntry(entry, {
              wallNowMs: nowMs,
              removedMembers: excludedOrigins,
            }),
          );
          if (mergeRes._tag === "Success") {
            if (mergeRes.success.outcome === "applied") {
              mergedCount += 1;
              changedNamespaces.add(entry.ns);
              if (maxEntryHlcWallMs === null || entry.hlcWall > maxEntryHlcWallMs) {
                maxEntryHlcWallMs = entry.hlcWall;
              }
              const entryClass = FeatureMetrics.profileSyncEntryClass(entry.ns);
              mergedByClass.set(entryClass, (mergedByClass.get(entryClass) ?? 0) + 1);
              progress = true;
              if (entry.ns === MEMBER_NAMESPACE) {
                sawMemberChange = true;
              }
            }
          } else if (
            mergeRes.failure._tag === "InvalidEnvelopeError" &&
            mergeRes.failure.reason === "unknown_origin"
          ) {
            deferred.push(entry);
          }
        }
        remaining = deferred;
      }

      for (const [entryClass, count] of mergedByClass) {
        yield* FeatureMetrics.count(
          FeatureMetrics.profileSyncEntries,
          { direction: "merged", class: entryClass },
          count,
        );
      }

      if (sawMemberChange) {
        yield* refreshRoster();
        for (const removedMemberId of currentRoster.removedMembers) {
          yield* ledger.purgeRemovedOriginEntries(removedMemberId).pipe(Effect.ignore);
        }
        for (const unkeptMemberId of currentRoster.unkeptChildren) {
          yield* ledger.purgeRemovedOriginEntries(unkeptMemberId).pipe(Effect.ignore);
        }
        if (!currentRoster.activeMembers.has(handshake.peerMemberId)) {
          const err = new ProfileTransportError({
            reason: "unauthorized_member",
            detail: `Peer member ${handshake.peerMemberId} was removed from the profile roster.`,
          });
          stream.close(4003, "member_removed");
          if (stream.flush !== undefined) {
            yield* stream.flush().pipe(Effect.ignore);
          }
          yield* failAllPending(err, { code: 4003, reason: "member_removed" });
          return yield* err;
        }
      }
      return { mergedCount, changedNamespaces, maxEntryHlcWallMs };
    });

    const pullFromPeer = Effect.fn("ProfileSync.sessionPullFromPeer")(function* () {
      return yield* pullSemaphore.withPermits(1)(
        Effect.gen(function* () {
          let cursor = yield* ledger.getCursor(handshake.peerMemberId).pipe(
            Effect.mapError(
              (cause) =>
                new ProfileTransportError({
                  reason: "ledger_failed",
                  detail: "Failed to read peer sync cursor.",
                  cause,
                }),
            ),
          );
          let totalMerged = 0;
          let totalWithdrawals = 0;
          const changedNamespaces = new Set<string>();
          let maxEntryHlcWallMs: number | null = null;
          let hasMore = true;

          const absorbMerge = (res: {
            readonly mergedCount: number;
            readonly changedNamespaces: ReadonlySet<string>;
            readonly maxEntryHlcWallMs: number | null;
          }) => {
            totalMerged += res.mergedCount;
            for (const ns of res.changedNamespaces) changedNamespaces.add(ns);
            if (
              res.maxEntryHlcWallMs !== null &&
              (maxEntryHlcWallMs === null || res.maxEntryHlcWallMs > maxEntryHlcWallMs)
            ) {
              maxEntryHlcWallMs = res.maxEntryHlcWallMs;
            }
          };

          while (hasMore) {
            const resp = yield* requestMessage(
              (reqId) => ({ type: "pull", reqId, afterFeedSeq: cursor, limit: 200 }),
              "pull_resp",
            );
            const batchEntries: Array<SignedLedgerEntry> = [];
            const batchWithdrawals: Array<SignedWithdrawal> = [];

            for (const item of resp.items) {
              if (item.kind === "entry") {
                const decoded = tryWireToEntry(item.entry);
                if (decoded === null) {
                  stream.close(4002, "invalid_wire_payload");
                  return yield* new ProfileTransportError({
                    reason: "protocol_error",
                    detail: "Received malformed entry payload in pull_resp.",
                  });
                }
                batchEntries.push(decoded);
              } else {
                const decoded = tryWireToWithdrawal(item.withdrawal);
                if (decoded === null) {
                  stream.close(4002, "invalid_wire_payload");
                  return yield* new ProfileTransportError({
                    reason: "protocol_error",
                    detail: "Received malformed withdrawal payload in pull_resp.",
                  });
                }
                batchWithdrawals.push(decoded);
              }
            }

            // Merge member entries before withdrawals so new member keys exist for verification.
            const memberEntries = batchEntries.filter((entry) => entry.ns === MEMBER_NAMESPACE);
            const nonMemberEntries = batchEntries.filter((entry) => entry.ns !== MEMBER_NAMESPACE);
            absorbMerge(yield* mergeEntriesBatch(memberEntries));

            const nowMs = yield* getWallNowMs();
            const excludedOrigins = excludedOriginsFromRoster(currentRoster);
            for (const withdrawal of batchWithdrawals) {
              const applyRes = yield* Effect.result(
                ledger.applyWithdrawWithReplacements(withdrawal, {
                  wallNowMs: nowMs,
                  removedMembers: excludedOrigins,
                }),
              );
              if (applyRes._tag === "Success" && applyRes.success.applied) {
                totalWithdrawals += 1;
                totalMerged += applyRes.success.appliedReplacements.length;
                for (const replacement of applyRes.success.appliedReplacements) {
                  changedNamespaces.add(replacement.ns);
                  if (maxEntryHlcWallMs === null || replacement.hlcWall > maxEntryHlcWallMs) {
                    maxEntryHlcWallMs = replacement.hlcWall;
                  }
                }
              }
            }

            absorbMerge(yield* mergeEntriesBatch(nonMemberEntries));

            cursor = Math.max(cursor, resp.nextFeedSeq);
            yield* ledger.setCursor(handshake.peerMemberId, cursor).pipe(
              Effect.mapError(
                (cause) =>
                  new ProfileTransportError({
                    reason: "ledger_failed",
                    detail: "Failed to update peer sync cursor.",
                    cause,
                  }),
              ),
            );
            hasMore = resp.hasMore && resp.items.length > 0;
          }

          return {
            mergedEntries: totalMerged,
            appliedWithdrawals: totalWithdrawals,
            changedNamespaces: [...changedNamespaces],
            maxEntryHlcWallMs,
          };
        }),
      );
    });

    const syncMissingBlobs = Effect.fn("ProfileSync.sessionSyncMissingBlobs")(function* () {
      const allEntries = yield* ledger.listEntries().pipe(
        Effect.mapError(
          (cause) =>
            new ProfileTransportError({
              reason: "ledger_failed",
              detail: "Failed to list entries for eager blob sync.",
              cause,
            }),
        ),
      );

      // Eagerly sync blobs for all entries, including unknown namespaces (Forward-Compat Floor).
      const capByHash = new Map<
        string,
        { readonly ns: string; readonly key: string; readonly cap: number }
      >();
      for (const entry of allEntries) {
        const entryCap = maxBlobBytesForNamespace(entry.ns, options?.maxBlobBytes);
        for (const hash of entry.blobHashes) {
          const existing = capByHash.get(hash);
          if (existing === undefined || entryCap > existing.cap) {
            capByHash.set(hash, { ns: entry.ns, key: entry.key, cap: entryCap });
          }
        }
      }

      const missingHashes: Array<string> = [];
      for (const hash of [...capByHash.keys()].sort(compareLex)) {
        const has = yield* ledger.hasBlob(hash).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileTransportError({
                reason: "ledger_failed",
                detail: "Failed to check blob presence in ledger.",
                cause,
              }),
          ),
        );
        if (!has) {
          missingHashes.push(hash);
        }
      }

      let syncedBlobs = 0;
      const rejectedBlobs: Array<{ readonly hash: string; readonly reason: string }> = [];
      const nowMs = yield* getWallNowMs();

      const recordOversizedAttention = Effect.fnUntraced(function* (
        hash: string,
        meta: { readonly ns: string; readonly key: string; readonly cap: number },
        actualBytes?: number,
      ) {
        rejectedBlobs.push({ hash, reason: "too_large" });
        yield* ledger
          .upsertAttention({
            id: `too_large:${meta.ns}:${meta.key}:${hash}`,
            ns: meta.ns,
            key: meta.key,
            kind: "too_large",
            detailJson: stringifyJson({
              hash,
              capBytes: meta.cap,
              ...(actualBytes !== undefined ? { actualBytes } : {}),
            }),
            createdAt: formatIsoFromMs(nowMs),
          })
          .pipe(Effect.ignore);
      });

      const storeVerifiedBlob = Effect.fnUntraced(function* (hash: string, bytes: Uint8Array) {
        const meta = capByHash.get(hash);
        if (meta === undefined) return;
        if (bytes.byteLength > meta.cap) {
          yield* recordOversizedAttention(hash, meta, bytes.byteLength);
          return;
        }
        if (sha256Hex(bytes) !== hash) {
          rejectedBlobs.push({ hash, reason: "hash_mismatch" });
          return;
        }
        yield* ledger.putBlob(bytes, nowMs).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileTransportError({
                reason: "ledger_failed",
                detail: "Failed to persist synced blob.",
                cause,
              }),
          ),
        );
        yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, bytes.byteLength, {
          direction: "received",
          kind: "blob",
        });
        syncedBlobs += 1;
      });

      for (const batch of chunkArray(missingHashes, 16)) {
        const resp = yield* requestMessage(
          (reqId) => ({ type: "blobs_req", reqId, hashes: batch }),
          "blobs_resp",
        );

        for (const item of resp.blobs) {
          const decoded = tryBase64ToBytes(item.bytesBase64);
          if (decoded === null) {
            rejectedBlobs.push({ hash: item.hash, reason: "invalid_encoding" });
            continue;
          }
          yield* storeVerifiedBlob(item.hash, decoded);
        }

        if (resp.chunkedHashes !== undefined) {
          for (const hash of resp.chunkedHashes) {
            const state = pendingBlobChunks.get(hash);
            if (state === undefined) continue;
            const assembled = yield* Deferred.await(state.deferred).pipe(
              Effect.timeoutOption(Duration.millis(requestTimeoutMs)),
              Effect.ensuring(
                Effect.sync(() => {
                  pendingBlobChunks.delete(hash);
                }),
              ),
            );
            if (Option.isSome(assembled)) {
              yield* storeVerifiedBlob(hash, assembled.value);
            }
          }
        }

        if (resp.rejected !== undefined) {
          for (const rej of resp.rejected) {
            const meta = capByHash.get(rej.hash);
            if (rej.reason === "too_large" && meta !== undefined) {
              yield* recordOversizedAttention(rej.hash, meta);
            } else {
              rejectedBlobs.push(rej);
            }
          }
        }
      }

      return { syncedBlobs, rejectedBlobs };
    });

    const reconcileDigestsAgainst = Effect.fn("ProfileSync.sessionReconcileDigests")(function* (
      peerDigests: Readonly<Record<string, string>>,
    ) {
      const localDigests = yield* ledger.computeNamespaceDigests().pipe(
        Effect.mapError(
          (cause) =>
            new ProfileTransportError({
              reason: "ledger_failed",
              detail: "Failed to compute local namespace digests.",
              cause,
            }),
        ),
      );

      const differingNamespaces = Object.keys(peerDigests)
        .filter((ns) => localDigests[ns] !== peerDigests[ns])
        .sort((left, right) => {
          if (left === MEMBER_NAMESPACE && right !== MEMBER_NAMESPACE) return -1;
          if (right === MEMBER_NAMESPACE && left !== MEMBER_NAMESPACE) return 1;
          return compareLex(left, right);
        });

      let mergedEntries = 0;
      for (const ns of differingNamespaces) {
        const manifestResp = yield* requestMessage(
          (reqId) => ({ type: "manifest_req", reqId, ns }),
          "manifest_resp",
        );
        const localManifest = yield* ledger.listManifest(ns).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileTransportError({
                reason: "ledger_failed",
                detail: `Failed to list local manifest for namespace ${ns}.`,
                cause,
              }),
          ),
        );
        const localIds = new Set(localManifest.map((item) => item.entryId));
        const missingEntryIds = manifestResp.items
          .map((item) => item.entryId)
          .filter((entryId) => !localIds.has(entryId));

        for (const idBatch of chunkArray(missingEntryIds, 100)) {
          const entriesResp = yield* requestMessage(
            (reqId) => ({ type: "entries_req", reqId, entryIds: idBatch }),
            "entries_resp",
          );
          const decodedEntries: Array<SignedLedgerEntry> = [];
          for (const rawEntry of entriesResp.entries) {
            const decoded = tryWireToEntry(rawEntry);
            if (decoded === null) {
              stream.close(4002, "invalid_wire_payload");
              return yield* new ProfileTransportError({
                reason: "protocol_error",
                detail: "Received malformed entry payload in entries_resp.",
              });
            }
            decodedEntries.push(decoded);
          }
          const batchRes = yield* mergeEntriesBatch(decodedEntries);
          mergedEntries += batchRes.mergedCount;
        }
      }

      const blobOutcome = yield* syncMissingBlobs();
      return {
        mergedEntries,
        syncedBlobs: blobOutcome.syncedBlobs,
        rejectedBlobs: blobOutcome.rejectedBlobs,
      };
    });

    let resolvedPeerReplicaId: ProfileReplicaId | null = null;
    let initialSyncFinished = false;
    let nudgePullRunning = false;
    let nudgePullQueued = false;
    const drainNudgePulls = Effect.fnUntraced(function* () {
      while (true) {
        nudgePullQueued = false;
        const pulled = yield* Effect.result(pullFromPeer());
        if (pulled._tag === "Success") {
          const blobs = yield* syncMissingBlobs().pipe(
            Effect.orElseSucceed(() => ({ syncedBlobs: 0, rejectedBlobs: [] })),
          );
          if (
            options?.onLiveSyncUpdate !== undefined &&
            resolvedPeerReplicaId !== null &&
            (pulled.success.mergedEntries > 0 ||
              pulled.success.appliedWithdrawals > 0 ||
              blobs.syncedBlobs > 0)
          ) {
            yield* options
              .onLiveSyncUpdate({
                peerMemberId: handshake.peerMemberId,
                peerReplicaId: resolvedPeerReplicaId,
                mergedEntries: pulled.success.mergedEntries,
                appliedWithdrawals: pulled.success.appliedWithdrawals,
                syncedBlobs: blobs.syncedBlobs,
                changedNamespaces: pulled.success.changedNamespaces,
                maxEntryHlcWallMs: pulled.success.maxEntryHlcWallMs,
              })
              .pipe(Effect.ignore);
          }
        }
        if (!nudgePullQueued) {
          nudgePullRunning = false;
          return;
        }
      }
    });

    // Inbound dispatcher runs per encrypted frame for the session lifetime.
    const handleInboundMessage = Effect.fnUntraced(function* (msg: SyncWireMessage) {
      switch (msg.type) {
        case "hello_meta": {
          yield* Deferred.succeed(peerHelloDeferred, msg);
          const observedMaxSeq = yield* ledger
            .getMaxObservedOriginSeq(msg.replicaId as ProfileReplicaId, handshake.peerMemberId)
            .pipe(Effect.orElseSucceed(() => 0));
          yield* sendEncrypted({
            type: "seq_ack",
            forReplicaId: msg.replicaId,
            observedMaxSeq,
          }).pipe(Effect.ignore);
          return;
        }
        case "seq_ack": {
          yield* Deferred.succeed(peerSeqAckDeferred, msg);
          return;
        }
        case "sync_done": {
          yield* Deferred.succeed(peerSyncDoneDeferred, undefined);
          return;
        }
        case "nudge": {
          if (!(yield* assertPeerStillActive())) return;
          if (!initialSyncFinished || nudgePullRunning) {
            nudgePullQueued = true;
            return;
          }
          nudgePullRunning = true;
          yield* Effect.forkScoped(
            drainNudgePulls().pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  nudgePullRunning = false;
                }),
              ),
              Effect.ignore,
            ),
          );
          return;
        }
        case "pull": {
          if (!(yield* assertPeerStillActive())) return;
          const pulled = yield* ledger.pullFeed(msg.afterFeedSeq, msg.limit).pipe(
            Effect.orElseSucceed(() => ({
              items: [] as ReadonlyArray<FeedItem>,
              nextFeedSeq: msg.afterFeedSeq,
              hasMore: false,
            })),
          );
          yield* sendEncrypted({
            type: "pull_resp",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            items: pulled.items.map(feedItemToWire),
            nextFeedSeq: pulled.nextFeedSeq,
            hasMore: pulled.hasMore,
          }).pipe(Effect.ignore);
          return;
        }
        case "manifest_req": {
          if (!(yield* assertPeerStillActive())) return;
          const items = yield* ledger
            .listManifest(msg.ns)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ManifestEntry>));
          yield* sendEncrypted({
            type: "manifest_resp",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            ns: msg.ns,
            items,
          }).pipe(Effect.ignore);
          return;
        }
        case "entries_req": {
          if (!(yield* assertPeerStillActive())) return;
          const found: Array<WireSignedEntry> = [];
          for (const entryId of msg.entryIds) {
            const entry = yield* ledger
              .getEntryById(entryId)
              .pipe(Effect.orElseSucceed(() => null));
            if (entry !== null) {
              found.push(entryToWire(entry));
            }
          }
          yield* sendEncrypted({
            type: "entries_resp",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            entries: found,
          }).pipe(Effect.ignore);
          return;
        }
        case "blobs_req": {
          if (!(yield* assertPeerStillActive())) return;
          const inlineBlobs: Array<{ readonly hash: string; readonly bytesBase64: string }> = [];
          const chunkedPayloads: Array<{ readonly hash: string; readonly bytes: Uint8Array }> = [];
          const rejected: Array<{ readonly hash: string; readonly reason: string }> = [];

          // Look up per-namespace cap from referencing entries so oversized blobs are rejected gracefully.
          const allEntries = yield* ledger
            .listEntries()
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SignedLedgerEntry>));
          const capByHash = new Map<string, number>();
          for (const entry of allEntries) {
            const cap = maxBlobBytesForNamespace(entry.ns, options?.maxBlobBytes);
            for (const hash of entry.blobHashes) {
              const prev = capByHash.get(hash);
              if (prev === undefined || cap > prev) capByHash.set(hash, cap);
            }
          }

          let inlineBytes = 0;
          for (const hash of msg.hashes) {
            const bytes = yield* ledger.getBlob(hash).pipe(Effect.orElseSucceed(() => null));
            if (bytes === null) continue;
            const cap =
              capByHash.get(hash) ?? maxBlobBytesForNamespace("default", options?.maxBlobBytes);
            if (bytes.byteLength > cap) {
              rejected.push({ hash, reason: "too_large" });
              continue;
            }
            if (
              bytes.byteLength > maxChunkBytes ||
              inlineBytes + bytes.byteLength > maxChunkBytes
            ) {
              chunkedPayloads.push({ hash, bytes });
            } else {
              inlineBytes += bytes.byteLength;
              inlineBlobs.push({ hash, bytesBase64: bytesToBase64(bytes) });
            }
          }

          for (const chunked of chunkedPayloads) {
            for (let offset = 0; offset < chunked.bytes.byteLength; offset += maxChunkBytes) {
              const slice = chunked.bytes.subarray(
                offset,
                Math.min(offset + maxChunkBytes, chunked.bytes.byteLength),
              );
              yield* sendEncrypted({
                type: "blob_chunk",
                ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
                hash: chunked.hash,
                offset,
                totalBytes: chunked.bytes.byteLength,
                dataBase64: bytesToBase64(slice),
              }).pipe(Effect.ignore);
            }
          }

          yield* sendEncrypted({
            type: "blobs_resp",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            blobs: inlineBlobs,
            ...(chunkedPayloads.length > 0
              ? { chunkedHashes: chunkedPayloads.map((item) => item.hash) }
              : {}),
            ...(rejected.length > 0 ? { rejected } : {}),
          }).pipe(Effect.ignore);
          return;
        }
        case "blob_chunk": {
          const chunkBytes = tryBase64ToBytes(msg.dataBase64);
          if (chunkBytes === null) return;
          let state = pendingBlobChunks.get(msg.hash);
          if (state === undefined) {
            const maxAllowed = options?.maxBlobBytes ?? PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES;
            if (msg.totalBytes <= 0 || msg.totalBytes > maxAllowed) {
              return;
            }
            const deferred = yield* Deferred.make<Uint8Array, ProfileTransportError>();
            state = {
              totalBytes: msg.totalBytes,
              buffer: new Uint8Array(msg.totalBytes),
              receivedBytes: 0,
              deferred,
            };
            pendingBlobChunks.set(msg.hash, state);
          }
          if (msg.offset >= 0 && msg.offset + chunkBytes.byteLength <= state.totalBytes) {
            state.buffer.set(chunkBytes, msg.offset);
            state.receivedBytes += chunkBytes.byteLength;
            if (state.receivedBytes >= state.totalBytes) {
              yield* Deferred.succeed(state.deferred, state.buffer);
            }
          }
          return;
        }
        case "digests_req": {
          if (!(yield* assertPeerStillActive())) return;
          const digests = yield* ledger
            .computeNamespaceDigests()
            .pipe(Effect.orElseSucceed(() => ({}) as Readonly<Record<string, string>>));
          yield* sendEncrypted({
            type: "digests_resp",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            digests,
          }).pipe(Effect.ignore);
          return;
        }
        case "ping": {
          const nowMs = yield* getWallNowMs();
          yield* sendEncrypted({
            type: "pong",
            ...(msg.reqId !== undefined ? { reqId: msg.reqId } : {}),
            wallMs: nowMs,
          }).pipe(Effect.ignore);
          return;
        }
        case "pull_resp":
        case "manifest_resp":
        case "entries_resp":
        case "blobs_resp":
        case "digests_resp":
        case "pong": {
          if (msg.reqId !== undefined) {
            const waiter = pendingResponses.get(msg.reqId);
            if (waiter !== undefined) {
              yield* Deferred.succeed(waiter, msg);
            }
          }
          return;
        }
      }
    });

    // Main encrypted frame reader loop shares the session span.
    const readerLoop = Effect.fnUntraced(function* () {
      while (true) {
        const event = yield* inbox.takeEvent;
        if (event.kind === "close") {
          const isSuperseded = event.info.reason === "superseded";
          yield* failAllPending(
            new ProfileTransportError({
              reason: isSuperseded ? "superseded" : "stream_closed",
              detail: isSuperseded
                ? "Peer closed redundant SIGMA-I session as superseded."
                : "Peer closed encrypted SIGMA-I session.",
            }),
            event.info,
          );
          return;
        }
        const nowMs = yield* getWallNowMs();
        const decrypted = handshake.framer.decryptFrame(event.bytes, nowMs);
        if (Result.isFailure(decrypted)) {
          stream.close(4008, decrypted.failure.reason);
          yield* failAllPending(
            new ProfileTransportError({
              reason: "protocol_error",
              detail: "Encrypted SIGMA-I frame authentication failed.",
              cause: decrypted.failure,
            }),
          );
          return;
        }
        const msg = parseSyncWireMessage(decrypted.success);
        if (msg === null) {
          stream.close(4002, "invalid_wire_message");
          yield* failAllPending(
            new ProfileTransportError({
              reason: "protocol_error",
              detail: "Received malformed encrypted wire message.",
            }),
          );
          return;
        }
        if (
          msg.type === "pull_resp" ||
          msg.type === "manifest_resp" ||
          msg.type === "entries_resp"
        ) {
          yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, event.bytes.byteLength, {
            direction: "received",
            kind: "delta",
          });
        }
        yield* handleInboundMessage(msg);
      }
    });

    yield* Effect.forkScoped(readerLoop());

    const localDigests = yield* ledger.computeNamespaceDigests().pipe(
      Effect.mapError(
        (cause) =>
          new ProfileTransportError({
            reason: "ledger_failed",
            detail: "Failed to compute initial namespace digests.",
            cause,
          }),
      ),
    );
    const knownPeerReplica = currentRoster.latestReplicas.get(handshake.peerMemberId)?.replicaId;
    const observedPeerSeq =
      knownPeerReplica !== undefined
        ? yield* ledger
            .getMaxObservedOriginSeq(knownPeerReplica, handshake.peerMemberId)
            .pipe(Effect.orElseSucceed(() => 0))
        : 0;
    const helloWallMs = yield* getWallNowMs();

    yield* sendEncrypted({
      type: "hello_meta",
      replicaId: localProfile.replicaId,
      localMaxSeq: Math.max(0, localProfile.nextOriginSeq - 1),
      observedPeerSeq,
      wallMs: helloWallMs,
      digests: localDigests,
    });

    const peerHelloOpt = yield* Deferred.await(peerHelloDeferred).pipe(
      Effect.timeoutOption(Duration.millis(requestTimeoutMs)),
    );
    if (Option.isNone(peerHelloOpt)) {
      return yield* new ProfileTransportError({
        reason: "timeout",
        detail: "Timed out waiting for peer hello_meta.",
      });
    }
    const peerHello = peerHelloOpt.value;
    const peerReplicaId = peerHello.replicaId as ProfileReplicaId;
    resolvedPeerReplicaId = peerReplicaId;

    const sessionPing = Effect.fn("ProfileSync.sessionPing")(function* () {
      const nowMs = yield* getWallNowMs();
      const pong = yield* requestMessage(
        (reqId) => ({ type: "ping", reqId, wallMs: nowMs }),
        "pong",
      );
      return { remoteWallMs: pong.wallMs };
    });
    const sessionSendNudge = Effect.fn("ProfileSync.sessionSendNudge")(function* (feedSeq: number) {
      yield* sendEncrypted({ type: "nudge", feedSeq });
    });
    const sessionPullNow = Effect.fn("ProfileSync.sessionPullNow")(function* () {
      const res = yield* pullFromPeer();
      yield* syncMissingBlobs();
      return res.mergedEntries;
    });
    const sessionReconcileNow = Effect.fn("ProfileSync.sessionReconcileNow")(function* () {
      const resp = yield* requestMessage(
        (reqId) => ({ type: "digests_req", reqId }),
        "digests_resp",
      );
      const res = yield* reconcileDigestsAgainst(resp.digests);
      return { mergedEntries: res.mergedEntries, syncedBlobs: res.syncedBlobs };
    });
    const sessionClose = (code = 1000, reason = "done") =>
      Effect.sync(() => {
        stream.close(code, reason);
      });

    let duplicateReplicaDetected = false;
    if (options?.sessionRegistry !== undefined) {
      const reg = yield* options.sessionRegistry.registerWithChallenge(
        {
          sessionId,
          memberId: handshake.peerMemberId,
          replicaId: peerReplicaId,
          connectedAtMs: helloWallMs,
          localMemberId: localProfile.memberId,
          role,
          mode: options.mode ?? "oneshot",
          ping: () =>
            sessionPing().pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          close: sessionClose,
          sendNudge: (feedSeq) => sessionSendNudge(feedSeq).pipe(Effect.ignore),
          pullFromPeer: sessionPullNow,
          reconcileDigests: sessionReconcileNow,
        },
        options.challengeTimeoutMs !== undefined
          ? { challengeTimeoutMs: options.challengeTimeoutMs }
          : undefined,
      );
      if (reg.superseded) {
        stream.close(1000, "superseded");
        if (stream.flush !== undefined) {
          yield* stream.flush().pipe(Effect.ignore);
        }
        return yield* new ProfileTransportError({
          reason: "superseded",
          detail: "Redundant bidirectional persistent session superseded by canonical initiator.",
        });
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          options.sessionRegistry?.unregister(sessionId);
        }),
      );
      if (reg.duplicateReplicaDetected) {
        duplicateReplicaDetected = true;
        yield* ledger
          .upsertAttention({
            id: `duplicate_replica_session:${peerReplicaId}`,
            ns: MEMBER_NAMESPACE,
            key: `${handshake.peerMemberId}/replica`,
            kind: "duplicate_replica",
            detailJson: stringifyJson({
              reason: "concurrent_replica_session",
              memberId: handshake.peerMemberId,
              replicaId: peerReplicaId,
              conflictingSessionIds: reg.conflictingSessionIds,
            }),
            createdAt: formatIsoFromMs(helloWallMs),
          })
          .pipe(Effect.ignore);
        options.onDuplicateReplica?.({
          memberId: handshake.peerMemberId,
          replicaId: peerReplicaId,
          conflictingSessionIds: reg.conflictingSessionIds,
        });
      }
    }

    const peerSeqAckOpt = yield* Deferred.await(peerSeqAckDeferred).pipe(
      Effect.timeoutOption(Duration.millis(requestTimeoutMs)),
    );
    const peerObservedOurMaxSeq = Option.isSome(peerSeqAckOpt)
      ? Math.max(peerHello.observedPeerSeq, peerSeqAckOpt.value.observedMaxSeq)
      : peerHello.observedPeerSeq;

    const pulled = yield* pullFromPeer();
    const reconciled = yield* reconcileDigestsAgainst(peerHello.digests);

    if (
      options?.onLiveSyncUpdate !== undefined &&
      (pulled.mergedEntries > 0 ||
        reconciled.mergedEntries > 0 ||
        pulled.appliedWithdrawals > 0 ||
        reconciled.syncedBlobs > 0)
    ) {
      yield* options
        .onLiveSyncUpdate({
          peerMemberId: handshake.peerMemberId,
          peerReplicaId,
          mergedEntries: pulled.mergedEntries + reconciled.mergedEntries,
          appliedWithdrawals: pulled.appliedWithdrawals,
          syncedBlobs: reconciled.syncedBlobs,
          changedNamespaces: pulled.changedNamespaces,
          maxEntryHlcWallMs: pulled.maxEntryHlcWallMs,
        })
        .pipe(Effect.ignore);
    }

    yield* sendEncrypted({ type: "sync_done" });
    if (stream.flush !== undefined) {
      yield* stream.flush();
    }
    const peerDoneOpt = yield* Deferred.await(peerSyncDoneDeferred).pipe(
      Effect.timeoutOption(Duration.millis(requestTimeoutMs)),
    );
    if (Option.isNone(peerDoneOpt)) {
      return yield* new ProfileTransportError({
        reason: "timeout",
        detail: "Timed out waiting for peer initial sync completion.",
      });
    }

    initialSyncFinished = true;
    if (nudgePullQueued && !nudgePullRunning) {
      nudgePullRunning = true;
      yield* Effect.forkScoped(
        drainNudgePulls().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              nudgePullRunning = false;
            }),
          ),
          Effect.ignore,
        ),
      );
    }

    if (options?.plannedReconnectMs !== undefined && options.plannedReconnectMs > 0) {
      yield* Effect.forkScoped(
        Effect.sleep(Duration.millis(options.plannedReconnectMs)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (stream.isClosed?.() === true) return Effect.void;
              return FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
                reason: "planned_reconnect",
              }).pipe(Effect.andThen(sessionClose(1000, "planned_rekey")));
            }),
          ),
          Effect.ignore,
        ),
      );
    }

    if (options?.keepaliveIntervalMs !== undefined && options.keepaliveIntervalMs > 0) {
      const keepaliveIntervalMs = options.keepaliveIntervalMs;
      yield* Effect.forkScoped(
        Effect.sleep(Duration.millis(keepaliveIntervalMs)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (stream.isClosed?.() === true) return Effect.void;
              return sessionPing().pipe(
                Effect.timeoutOption(Duration.millis(Math.min(requestTimeoutMs, 10_000))),
                Effect.flatMap((pongOpt) =>
                  Option.isNone(pongOpt) ? sessionClose(1001, "keepalive_timeout") : Effect.void,
                ),
                Effect.catch(() => sessionClose(1001, "keepalive_failed")),
              );
            }),
          ),
          Effect.repeat(Schedule.forever),
          Effect.ignore,
        ),
      );
    }

    const initialSync: SyncSessionResult = {
      role,
      peerMemberId: handshake.peerMemberId,
      peerReplicaId,
      peerLocalMaxSeq: peerHello.localMaxSeq,
      peerObservedOurMaxSeq,
      clockReport,
      mergedEntries: pulled.mergedEntries + reconciled.mergedEntries,
      appliedWithdrawals: pulled.appliedWithdrawals,
      syncedBlobs: reconciled.syncedBlobs,
      rejectedBlobs: reconciled.rejectedBlobs,
      duplicateReplicaDetected,
    };

    const handle: PersistentSyncSessionHandle = {
      sessionId,
      initialSync,
      sendNudge: sessionSendNudge,
      pullFromPeer: sessionPullNow,
      reconcileDigests: sessionReconcileNow,
      ping: sessionPing,
      close: sessionClose,
      awaitClosed: Deferred.await(closedDeferred),
      awaitClosedInfo: Deferred.await(closedInfoDeferred),
    };
    return handle;
  },
);

export const syncSession = Effect.fn("ProfileSync.syncSession")(function* (
  stream: SyncByteStream,
  role: "initiator" | "responder",
  ledger: ProfileLedger["Service"],
  keys: MemberKeyPair,
  options?: SyncSessionOptions,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* startPersistentSyncSession(stream, role, ledger, keys, options);
      if (stream.flush !== undefined) {
        yield* stream.flush();
      }
      yield* handle.close(1000, "sync_complete");
      if (stream.flush !== undefined) {
        yield* stream.flush();
      }
      return handle.initialSync;
    }),
  );
});

export function validateOfferedLoopbackUrl(
  rawUrl: string,
): Result.Result<string, ProfileTransportError> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route is not a valid URL.",
        cause,
      }),
    );
  }
  if (parsed.protocol !== "http:") {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route must use http:// loopback URL.",
      }),
    );
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route must not include credentials, query, or hash.",
      }),
    );
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route must not include a custom path.",
      }),
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "[::1]" && host !== "::1") {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route must target 127.0.0.1 or [::1].",
      }),
    );
  }
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
    return Result.fail(
      new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered SSH tunnel route must specify an explicit TCP port between 1 and 65535.",
      }),
    );
  }
  const normalizedHost = host === "::1" ? "[::1]" : host;
  return Result.succeed(`http://${normalizedHost}:${portNum}`);
}

export function createOfferRouteRegistry(): ProfileOfferRouteRegistry {
  // Strictly RAM-only: SSH loopback tunnel routes must never be persisted to origins_json or SQLite.
  const routes = new Map<ProfileMemberId, OfferedRouteRecord>();

  const pruneSync = (nowMs: number): number => {
    let removed = 0;
    for (const [memberId, record] of routes) {
      if (record.expiresAtMs <= nowMs) {
        routes.delete(memberId);
        removed += 1;
      }
    }
    return removed;
  };

  const offerRoute = Effect.fn("ProfileSync.offerRoute")(function* (input: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly ttlMs?: number;
    readonly nowMs?: number;
  }) {
    const normalizedUrl = yield* Effect.fromResult(validateOfferedLoopbackUrl(input.url));
    const ttlMs = input.ttlMs ?? PROFILE_SYNC_DEFAULT_OFFER_ROUTE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return yield* new ProfileTransportError({
        reason: "invalid_route",
        detail: "Offered route TTL must be a positive duration in milliseconds.",
      });
    }
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    pruneSync(nowMs);
    const record: OfferedRouteRecord = {
      memberId: input.memberId,
      url: normalizedUrl,
      offeredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    routes.set(input.memberId, record);
    return record;
  });

  const getRoute = Effect.fn("ProfileSync.getOfferedRoute")(function* (
    memberId: ProfileMemberId,
    nowMs?: number,
  ) {
    const currentMs = nowMs ?? (yield* Clock.currentTimeMillis);
    pruneSync(currentMs);
    return routes.get(memberId)?.url ?? null;
  });

  const removeRoute = Effect.fn("ProfileSync.removeOfferedRoute")((memberId: ProfileMemberId) =>
    Effect.sync(() => routes.delete(memberId)),
  );

  const listRoutes = Effect.fn("ProfileSync.listOfferedRoutes")(function* (nowMs?: number) {
    const currentMs = nowMs ?? (yield* Clock.currentTimeMillis);
    pruneSync(currentMs);
    return [...routes.values()];
  });

  const pruneExpired = Effect.fn("ProfileSync.pruneOfferedRoutes")(function* (nowMs?: number) {
    const currentMs = nowMs ?? (yield* Clock.currentTimeMillis);
    return pruneSync(currentMs);
  });

  return {
    offerRoute,
    getRoute,
    removeRoute,
    listRoutes,
    pruneExpired,
  };
}

function resolvePipeLimits(limits?: ProfilePipeLimits): Required<ProfilePipeLimits> {
  return {
    maxActivePipes: limits?.maxActivePipes ?? PROFILE_SYNC_PIPE_MAX_ACTIVE,
    idleTimeoutMs: limits?.idleTimeoutMs ?? PROFILE_SYNC_PIPE_IDLE_TIMEOUT_MS,
    maxLifetimeMs: limits?.maxLifetimeMs ?? PROFILE_SYNC_PIPE_MAX_LIFETIME_MS,
    maxFrameBytes: limits?.maxFrameBytes ?? PROFILE_SYNC_PIPE_MAX_FRAME_BYTES,
    maxBytesPerSec: limits?.maxBytesPerSec ?? PROFILE_SYNC_PIPE_MAX_BYTES_PER_SEC,
  };
}

interface ByteRateWindow {
  windowStartMs: number;
  bytesInWindow: number;
}

function checkByteRateLimit(
  window: ByteRateWindow,
  nowMs: number,
  chunkBytes: number,
  maxBytesPerSec: number,
): boolean {
  if (nowMs - window.windowStartMs >= 1_000) {
    window.windowStartMs = nowMs;
    window.bytesInWindow = 0;
  }
  window.bytesInWindow += chunkBytes;
  return window.bytesInWindow <= maxBytesPerSec;
}

export const createBlindBinaryPipe = Effect.fn("ProfileSync.createBlindBinaryPipe")(function* (
  streamA: SyncByteStream,
  streamB: SyncByteStream,
  limitsInput?: ProfilePipeLimits,
) {
  const limits = resolvePipeLimits(limitsInput);
  const startMs = yield* Clock.currentTimeMillis;

  type PipeEvent =
    | { readonly from: "A" | "B"; readonly kind: "frame"; readonly bytes: Uint8Array }
    | { readonly from: "A" | "B"; readonly kind: "close"; readonly info: SyncByteStreamCloseInfo };

  const events = yield* Queue.unbounded<PipeEvent>();
  const offMsgA = streamA.onMessage((bytes) => {
    Queue.offerUnsafe(events, { from: "A", kind: "frame", bytes });
  });
  const offMsgB = streamB.onMessage((bytes) => {
    Queue.offerUnsafe(events, { from: "B", kind: "frame", bytes });
  });
  const offCloseA = streamA.onClose((info) => {
    Queue.offerUnsafe(events, { from: "A", kind: "close", info });
  });
  const offCloseB = streamB.onClose((info) => {
    Queue.offerUnsafe(events, { from: "B", kind: "close", info });
  });

  const cleanup = Effect.sync(() => {
    offMsgA();
    offMsgB();
    offCloseA();
    offCloseB();
  });

  const rateAtoB: ByteRateWindow = { windowStartMs: startMs, bytesInWindow: 0 };
  const rateBtoA: ByteRateWindow = { windowStartMs: startMs, bytesInWindow: 0 };
  let framesAtoB = 0;
  let framesBtoA = 0;
  let bytesAtoB = 0;
  let bytesBtoA = 0;

  return yield* Effect.gen(function* () {
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remainingLifetimeMs = limits.maxLifetimeMs - (nowMs - startMs);
      if (remainingLifetimeMs <= 0) {
        streamA.close(1000, "pipe_lifetime_exceeded");
        streamB.close(1000, "pipe_lifetime_exceeded");
        return {
          framesAtoB,
          framesBtoA,
          bytesAtoB,
          bytesBtoA,
          closedReason: "max_lifetime",
        } satisfies BlindBinaryPipeResult;
      }

      const waitMs = Math.min(limits.idleTimeoutMs, remainingLifetimeMs);
      const next = yield* Queue.take(events).pipe(Effect.timeoutOption(Duration.millis(waitMs)));
      if (Option.isNone(next)) {
        const afterMs = yield* Clock.currentTimeMillis;
        const reason = afterMs - startMs >= limits.maxLifetimeMs ? "max_lifetime" : "idle_timeout";
        streamA.close(1000, reason);
        streamB.close(1000, reason);
        return {
          framesAtoB,
          framesBtoA,
          bytesAtoB,
          bytesBtoA,
          closedReason: reason,
        } satisfies BlindBinaryPipeResult;
      }

      const event = next.value;
      if (event.kind === "close") {
        const other = event.from === "A" ? streamB : streamA;
        other.close(event.info.code ?? 1000, event.info.reason ?? "peer_closed");
        return {
          framesAtoB,
          framesBtoA,
          bytesAtoB,
          bytesBtoA,
          closedReason: `closed_by_${event.from}:${event.info.reason ?? ""}`,
        } satisfies BlindBinaryPipeResult;
      }

      if (event.bytes.byteLength > limits.maxFrameBytes) {
        streamA.close(1009, "pipe_frame_too_large");
        streamB.close(1009, "pipe_frame_too_large");
        return yield* new ProfileTransportError({
          reason: "pipe_frame_too_large",
          detail: `Blind pipe frame of ${event.bytes.byteLength} bytes exceeded limit ${limits.maxFrameBytes}.`,
        });
      }

      const frameNowMs = yield* Clock.currentTimeMillis;
      const rateWindow = event.from === "A" ? rateAtoB : rateBtoA;
      if (
        !checkByteRateLimit(rateWindow, frameNowMs, event.bytes.byteLength, limits.maxBytesPerSec)
      ) {
        streamA.close(1008, "pipe_rate_exceeded");
        streamB.close(1008, "pipe_rate_exceeded");
        return yield* new ProfileTransportError({
          reason: "pipe_rate_exceeded",
          detail: "Blind pipe exceeded 16 MiB/s transfer rate cap.",
        });
      }

      const target = event.from === "A" ? streamB : streamA;
      // Blind forwarding: zero payload inspection and zero decryption.
      target.send(event.bytes);
      if (event.from === "A") {
        framesAtoB += 1;
        bytesAtoB += event.bytes.byteLength;
      } else {
        framesBtoA += 1;
        bytesBtoA += event.bytes.byteLength;
      }
    }
  }).pipe(Effect.ensuring(cleanup));
});

export function createProfilePipeHub(limitsInput?: ProfilePipeLimits): ProfilePipeHub {
  const limits = resolvePipeLimits(limitsInput);
  let activePipes = 0;

  const runServerPipe = Effect.fn("ProfileSync.runServerPipe")(function* (
    stream: SyncByteStream,
    peerMemberId: ProfileMemberId,
    ledger: ProfileLedger["Service"],
    keys: MemberKeyPair,
    options?: SyncSessionOptions,
  ) {
    if (activePipes >= limits.maxActivePipes) {
      stream.close(1013, "pipe_limit_exceeded");
      return yield* new ProfileTransportError({
        reason: "pipe_limit_exceeded",
        detail: `Server reached max concurrent blind pipes (${limits.maxActivePipes}).`,
      });
    }

    const profile = yield* ledger.getProfile().pipe(
      Effect.mapError(
        (cause) =>
          new ProfileTransportError({
            reason: "ledger_failed",
            detail: "Failed to load local profile for blind pipe.",
            cause,
          }),
      ),
    );
    if (profile === null) {
      stream.close(4003, "not_initialized");
      return yield* new ProfileTransportError({
        reason: "not_initialized",
        detail: "Profile ledger is not initialized for blind pipe.",
      });
    }

    const role = yield* Effect.fromResult(pipeRoleFor(profile.memberId, peerMemberId));
    activePipes += 1;

    const runGuardedPipe = Effect.scoped(
      Effect.gen(function* () {
        const [innerStream, sessionStream] = createMemoryByteStreamPair();
        const startMs = yield* Clock.currentTimeMillis;
        const inboundRate: ByteRateWindow = { windowStartMs: startMs, bytesInWindow: 0 };
        const outboundRate: ByteRateWindow = { windowStartMs: startMs, bytesInWindow: 0 };

        type GuardEvent =
          | { readonly dir: "in" | "out"; readonly kind: "frame"; readonly bytes: Uint8Array }
          | {
              readonly dir: "in" | "out";
              readonly kind: "close";
              readonly info: SyncByteStreamCloseInfo;
            };

        const events = yield* Queue.unbounded<GuardEvent>();
        const offInMsg = stream.onMessage((bytes) => {
          Queue.offerUnsafe(events, { dir: "in", kind: "frame", bytes });
        });
        const offOutMsg = innerStream.onMessage((bytes) => {
          Queue.offerUnsafe(events, { dir: "out", kind: "frame", bytes });
        });
        const offInClose = stream.onClose((info) => {
          Queue.offerUnsafe(events, { dir: "in", kind: "close", info });
        });
        const offOutClose = innerStream.onClose((info) => {
          Queue.offerUnsafe(events, { dir: "out", kind: "close", info });
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            offInMsg();
            offOutMsg();
            offInClose();
            offOutClose();
            innerStream.close(1000, "pipe_cleanup");
          }),
        );

        // Enforce frame size, sliding 1s byte rate, idle timeout, and max lifetime on the server pipe.
        const guardLoop = Effect.fnUntraced(function* () {
          while (true) {
            const nowMs = yield* Clock.currentTimeMillis;
            const remainingMs = limits.maxLifetimeMs - (nowMs - startMs);
            if (remainingMs <= 0) {
              stream.close(1000, "pipe_lifetime_exceeded");
              innerStream.close(1000, "pipe_lifetime_exceeded");
              return;
            }
            const next = yield* Queue.take(events).pipe(
              Effect.timeoutOption(Duration.millis(Math.min(limits.idleTimeoutMs, remainingMs))),
            );
            if (Option.isNone(next)) {
              stream.close(1000, "pipe_idle_timeout");
              innerStream.close(1000, "pipe_idle_timeout");
              return;
            }
            const event = next.value;
            if (event.kind === "close") {
              if (event.dir === "in") {
                innerStream.close(event.info.code, event.info.reason);
              } else {
                stream.close(event.info.code, event.info.reason);
              }
              return;
            }
            if (event.bytes.byteLength > limits.maxFrameBytes) {
              stream.close(1009, "pipe_frame_too_large");
              innerStream.close(1009, "pipe_frame_too_large");
              return;
            }
            const frameNowMs = yield* Clock.currentTimeMillis;
            const rateWindow = event.dir === "in" ? inboundRate : outboundRate;
            if (
              !checkByteRateLimit(
                rateWindow,
                frameNowMs,
                event.bytes.byteLength,
                limits.maxBytesPerSec,
              )
            ) {
              stream.close(1008, "pipe_rate_exceeded");
              innerStream.close(1008, "pipe_rate_exceeded");
              return;
            }
            if (event.dir === "in") {
              innerStream.send(event.bytes);
            } else {
              stream.send(event.bytes);
            }
          }
        });

        const flushPipeOutbound = Effect.gen(function* () {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                queueMicrotask(() => queueMicrotask(resolve));
              }),
          );
          const remainingEvents = yield* Queue.takeAll(events);
          for (const ev of remainingEvents) {
            if (ev.kind === "frame" && ev.dir === "out") {
              stream.send(ev.bytes);
            }
          }
          if (stream.flush !== undefined) {
            yield* stream.flush();
          }
        });

        yield* Effect.forkScoped(guardLoop());
        return yield* syncSession(sessionStream, role, ledger, keys, {
          ...options,
          expectedPeerMemberId: peerMemberId,
          maxChunkBytes: Math.min(
            options?.maxChunkBytes ?? PROFILE_SYNC_BLOB_CHUNK_BYTES,
            Math.floor(limits.maxFrameBytes / 2),
          ),
        }).pipe(Effect.ensuring(flushPipeOutbound));
      }),
    );

    const maybeResult = yield* runGuardedPipe.pipe(
      Effect.timeoutOption(Duration.millis(limits.maxLifetimeMs)),
      Effect.ensuring(
        Effect.sync(() => {
          activePipes = Math.max(0, activePipes - 1);
          stream.close(1000, "pipe_finished");
        }),
      ),
    );

    if (Option.isNone(maybeResult)) {
      return yield* new ProfileTransportError({
        reason: "timeout",
        detail: "Blind pipe exceeded maximum lifetime limit.",
      });
    }
    return maybeResult.value;
  });

  return {
    activePipeCount: () => activePipes,
    limits,
    runServerPipe,
  };
}

export function createProfileDialer(input: {
  readonly ledger: ProfileLedger["Service"];
  readonly keys: MemberKeyPair;
  readonly offerRoutes: ProfileOfferRouteRegistry;
  readonly sessionOptions?: SyncSessionOptions;
  readonly dialStream?: (url: string) => Effect.Effect<SyncByteStream, ProfileTransportError>;
  readonly dialPersistentStream?: (
    url: string,
  ) => Effect.Effect<SyncByteStream, ProfileTransportError>;
  readonly resolveExtraPeerUrls?: (
    memberId: ProfileMemberId,
    environmentId: EnvironmentId,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly persistentEnabled?: boolean;
  readonly plannedReconnectMs?: number;
  readonly keepaliveIntervalMs?: number;
  readonly higherIdDialGraceMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly onPersistentConnected?: (event: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly result: SyncSessionResult;
  }) => Effect.Effect<void>;
}): ProfileDialer {
  const dialStream = input.dialStream ?? dialProfileSyncWebSocket;
  const dialPersistentStream =
    input.dialPersistentStream ??
    ((url: string) => dialProfileSyncWebSocket(url, { path: PROFILE_SYNC_PERSISTENT_PATH }));
  const persistentEnabled = input.persistentEnabled ?? input.dialPersistentStream !== undefined;
  const reconcileIntervalMs =
    input.reconcileIntervalMs ?? PROFILE_SYNC_DEFAULT_RECONCILE_INTERVAL_MS;
  const baseBackoffMs = input.baseBackoffMs ?? 2_000;
  const maxBackoffMs = input.maxBackoffMs ?? 5 * 60 * 1000;
  const higherIdDialGraceMs = input.higherIdDialGraceMs ?? PROFILE_SYNC_HIGHER_ID_DIAL_GRACE_MS;
  const keepaliveIntervalMs = input.keepaliveIntervalMs ?? PROFILE_SYNC_KEEPALIVE_INTERVAL_MS;

  const backoffByMember = new Map<
    ProfileMemberId,
    { failures: number; nextRetryAtMs: number; lastSyncedAtMs: number | null }
  >();
  const persistentFallbackUntilByMember = new Map<ProfileMemberId, number>();
  const persistentFibers = new Map<ProfileMemberId, Fiber.Fiber<void, never>>();
  const persistentConnectWaiters = new Map<ProfileMemberId, Deferred.Deferred<boolean>>();

  const resolvePeerUrls = Effect.fnUntraced(function* (
    memberId: ProfileMemberId,
    roster: ResolvedRoster,
    offeredByMember: ReadonlyMap<ProfileMemberId, string>,
  ) {
    const urls: Array<string> = [];
    const offeredUrl = offeredByMember.get(memberId);
    if (offeredUrl !== undefined) {
      urls.push(offeredUrl);
    }
    const selfRecord = roster.selfRecords.get(memberId);
    if (selfRecord !== undefined) {
      for (const origin of selfRecord.origins) {
        if (!urls.includes(origin)) urls.push(origin);
      }
    }
    const identity = roster.identities.get(memberId);
    if (identity !== undefined && input.resolveExtraPeerUrls !== undefined) {
      const extraUrls = yield* input
        .resolveExtraPeerUrls(memberId, identity.environmentId)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const extraUrl of extraUrls) {
        if (!urls.includes(extraUrl)) urls.push(extraUrl);
      }
    }
    return urls;
  });

  const recordFailureBackoff = (
    memberId: ProfileMemberId,
    nowMs: number,
    error: ProfileTransportError | undefined,
  ) => {
    const prev = backoffByMember.get(memberId);
    const failures = (prev?.failures ?? 0) + 1;
    const rawDelay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(failures - 1, 10));
    const delayMs =
      error?.reason === "rate_limited"
        ? Math.max(PROFILE_SYNC_RATE_LIMIT_MIN_BACKOFF_MS, rawDelay)
        : rawDelay;
    backoffByMember.set(memberId, {
      failures,
      nextRetryAtMs: nowMs + delayMs,
      lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
    });
    return delayMs;
  };

  const resetBackoff = (memberId?: ProfileMemberId): void => {
    if (memberId !== undefined) {
      const prev = backoffByMember.get(memberId);
      if (prev !== undefined) {
        backoffByMember.set(memberId, {
          failures: 0,
          nextRetryAtMs: 0,
          lastSyncedAtMs: prev.lastSyncedAtMs,
        });
      }
      return;
    }
    for (const [id, prev] of backoffByMember) {
      backoffByMember.set(id, {
        failures: 0,
        nextRetryAtMs: 0,
        lastSyncedAtMs: prev.lastSyncedAtMs,
      });
    }
  };

  const runPersistentPeerLoop = Effect.fn("ProfileSync.dialerPersistentPeerLoop")(function* (
    targetMemberId: ProfileMemberId,
  ) {
    let waitedHigherIdGrace = false;
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const loaded = yield* loadRosterFromLedger(input.ledger).pipe(Effect.option);
      if (Option.isNone(loaded)) return;
      const { profile, roster } = loaded.value;
      if (!roster.activeMembers.has(targetMemberId) || targetMemberId === profile.memberId) {
        return;
      }
      const selfRecord = roster.selfRecords.get(targetMemberId);
      const supportsPersistent =
        selfRecord?.capabilities?.includes(PROFILE_SYNC_CAPABILITY_PERSISTENT_V1) === true;
      if (!supportsPersistent) {
        return;
      }
      const fallbackUntil = persistentFallbackUntilByMember.get(targetMemberId) ?? 0;
      if (nowMs < fallbackUntil) {
        return;
      }

      const offeredRoutes = yield* input.offerRoutes.listRoutes(nowMs);
      const offeredByMember = new Map<ProfileMemberId, string>();
      for (const route of offeredRoutes) {
        offeredByMember.set(route.memberId, route.url);
      }
      const urls = yield* resolvePeerUrls(targetMemberId, roster, offeredByMember);
      if (urls.length === 0) {
        return;
      }

      const registry = input.sessionOptions?.sessionRegistry;
      if (registry?.isMemberConnected(targetMemberId) === true) {
        waitedHigherIdGrace = false;
        yield* Effect.sleep(Duration.millis(Math.min(3_000, Math.max(250, baseBackoffMs))));
        continue;
      }

      // Deterministic single-initiator preference: higher-ID waits briefly so lower-ID connects first
      // on symmetric networks, while still initiating if the lower-ID peer cannot reach us (NAT).
      if (profile.memberId > targetMemberId && !waitedHigherIdGrace && higherIdDialGraceMs > 0) {
        waitedHigherIdGrace = true;
        yield* Effect.sleep(Duration.millis(higherIdDialGraceMs));
        if (registry?.isMemberConnected(targetMemberId) === true) {
          continue;
        }
      }

      const backoff = backoffByMember.get(targetMemberId);
      if (backoff !== undefined && nowMs < backoff.nextRetryAtMs) {
        yield* Effect.sleep(Duration.millis(Math.max(50, backoff.nextRetryAtMs - nowMs)));
        continue;
      }

      let lastError: ProfileTransportError | undefined;
      let established = false;
      let closedReason: string | undefined;
      let shouldStopFallback = false;

      const connectWaiter = yield* Deferred.make<boolean>();
      persistentConnectWaiters.set(targetMemberId, connectWaiter);

      for (const url of urls) {
        const sessionAttempt = yield* Effect.result(
          Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* Effect.acquireRelease(dialPersistentStream(url), (acquired) =>
                Effect.sync(() => {
                  if (acquired.isClosed?.() !== true) {
                    acquired.close(1000, "scope_closed");
                  }
                }),
              );
              const handle = yield* startPersistentSyncSession(
                stream,
                "initiator",
                input.ledger,
                input.keys,
                {
                  ...input.sessionOptions,
                  mode: "persistent",
                  expectedPeerMemberId: targetMemberId,
                  plannedReconnectMs: input.plannedReconnectMs ?? computePlannedReconnectMs(),
                  keepaliveIntervalMs,
                },
              );
              const connectedAtMs = yield* Clock.currentTimeMillis;
              backoffByMember.set(targetMemberId, {
                failures: 0,
                nextRetryAtMs: 0,
                lastSyncedAtMs: connectedAtMs,
              });
              if (input.onPersistentConnected !== undefined) {
                yield* input
                  .onPersistentConnected({
                    memberId: targetMemberId,
                    url,
                    result: handle.initialSync,
                  })
                  .pipe(Effect.ignore);
              }
              yield* Deferred.succeed(connectWaiter, true);
              if (persistentConnectWaiters.get(targetMemberId) === connectWaiter) {
                persistentConnectWaiters.delete(targetMemberId);
              }
              const closeInfo =
                handle.awaitClosedInfo !== undefined
                  ? yield* handle.awaitClosedInfo
                  : yield* handle.awaitClosed.pipe(Effect.as({} as SyncByteStreamCloseInfo));
              return closeInfo;
            }),
          ),
        );

        if (sessionAttempt._tag === "Success") {
          established = true;
          closedReason = sessionAttempt.success.reason;
          break;
        }
        lastError = sessionAttempt.failure;
        if (lastError.reason === "superseded") {
          established = true;
          closedReason = "superseded";
          break;
        }
        if (lastError.reason === "upgrade_rejected") {
          shouldStopFallback = true;
          break;
        }
      }

      yield* Deferred.succeed(connectWaiter, established);
      if (persistentConnectWaiters.get(targetMemberId) === connectWaiter) {
        persistentConnectWaiters.delete(targetMemberId);
      }

      if (shouldStopFallback || closedReason === "sync_complete") {
        const failNow = yield* Clock.currentTimeMillis;
        persistentFallbackUntilByMember.set(
          targetMemberId,
          failNow + PROFILE_SYNC_PERSISTENT_FALLBACK_TTL_MS,
        );
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
          reason: "upgrade_rejected",
        });
        return;
      }

      if (established) {
        waitedHigherIdGrace = false;
        if (closedReason === "planned_rekey") {
          // Planned proactive reconnect before 60m SIGMA cliff: reconnect immediately with fresh keys.
          continue;
        }
        if (closedReason === "superseded") {
          yield* Effect.sleep(Duration.millis(Math.min(3_000, Math.max(250, baseBackoffMs))));
          continue;
        }
        // Unexpected disconnect after an active session: brief backoff before redialing.
        yield* Effect.sleep(Duration.millis(Math.min(baseBackoffMs, 2_000)));
        continue;
      }

      const failNow = yield* Clock.currentTimeMillis;
      const delayMs = recordFailureBackoff(targetMemberId, failNow, lastError);
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  });

  const ensurePersistentSessions = Effect.fn("ProfileSync.dialerEnsurePersistentSessions")(
    function* (options?: { readonly memberId?: ProfileMemberId; readonly resetBackoff?: boolean }) {
      if (!persistentEnabled) return;
      if (options?.resetBackoff === true) {
        resetBackoff(options.memberId);
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const { profile, roster } = yield* loadRosterFromLedger(input.ledger);
      const offeredRoutes = yield* input.offerRoutes.listRoutes(nowMs);
      const offeredByMember = new Map<ProfileMemberId, string>();
      for (const route of offeredRoutes) {
        offeredByMember.set(route.memberId, route.url);
      }

      // Stop fibers for members that are no longer active.
      for (const [memberId, fiber] of persistentFibers) {
        if (!roster.activeMembers.has(memberId)) {
          persistentFibers.delete(memberId);
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      }

      for (const memberId of [...roster.activeMembers].sort(compareLex)) {
        if (memberId === profile.memberId) continue;
        if (options?.memberId !== undefined && memberId !== options.memberId) continue;
        if (persistentFibers.has(memberId)) continue;

        const selfRecord = roster.selfRecords.get(memberId);
        const supportsPersistent =
          selfRecord?.capabilities?.includes(PROFILE_SYNC_CAPABILITY_PERSISTENT_V1) === true;
        if (!supportsPersistent) {
          continue;
        }
        const fallbackUntil = persistentFallbackUntilByMember.get(memberId) ?? 0;
        if (nowMs < fallbackUntil) continue;

        const urls = yield* resolvePeerUrls(memberId, roster, offeredByMember);
        if (urls.length === 0) continue;

        const fiber = yield* Effect.forkScoped(
          runPersistentPeerLoop(memberId).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (persistentFibers.get(memberId) === fiber) {
                  persistentFibers.delete(memberId);
                }
              }),
            ),
            Effect.ignore,
          ),
        );
        persistentFibers.set(memberId, fiber);
      }
    },
  );

  const stopPersistentSessions = Effect.fn("ProfileSync.dialerStopPersistentSessions")(
    function* () {
      const running = [...persistentFibers.values()];
      persistentFibers.clear();
      for (const fiber of running) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      }
    },
  );

  const reconcileNow = Effect.fn("ProfileSync.dialerReconcileNow")(function* (options?: {
    readonly memberId?: ProfileMemberId;
    readonly force?: boolean;
    readonly nowMs?: number;
  }) {
    const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
    const { profile, roster } = yield* loadRosterFromLedger(input.ledger);
    const offeredRoutes = yield* input.offerRoutes.listRoutes(nowMs);
    const offeredByMember = new Map<ProfileMemberId, string>();
    for (const route of offeredRoutes) {
      offeredByMember.set(route.memberId, route.url);
    }

    const targets: Array<{
      readonly memberId: ProfileMemberId;
      readonly urls: ReadonlyArray<string>;
      readonly supportsPersistent: boolean;
    }> = [];
    for (const memberId of [...roster.activeMembers].sort(compareLex)) {
      if (memberId === profile.memberId) continue;
      if (options?.memberId !== undefined && memberId !== options.memberId) continue;

      const urls = yield* resolvePeerUrls(memberId, roster, offeredByMember);
      if (urls.length === 0) continue;

      const backoff = backoffByMember.get(memberId);
      if (!options?.force && backoff !== undefined && nowMs < backoff.nextRetryAtMs) {
        continue;
      }
      const selfRecord = roster.selfRecords.get(memberId);
      const supportsPersistent =
        selfRecord?.capabilities?.includes(PROFILE_SYNC_CAPABILITY_PERSISTENT_V1) === true;
      targets.push({ memberId, urls, supportsPersistent });
    }

    const outcomes: Array<ProfileDialerPeerOutcome> = [];
    const registry = input.sessionOptions?.sessionRegistry;
    for (const target of targets) {
      // If persistent supervisor is actively connecting right now, wait briefly before deciding whether to fall back.
      let activePersistent = registry
        ?.getMemberSessions(target.memberId)
        .find((session) => session.mode === "persistent" && session.pullFromPeer !== undefined);
      if (
        activePersistent === undefined &&
        persistentEnabled &&
        target.supportsPersistent &&
        persistentFibers.has(target.memberId)
      ) {
        const waiter = persistentConnectWaiters.get(target.memberId);
        if (waiter !== undefined) {
          yield* Deferred.await(waiter).pipe(Effect.timeoutOption(Duration.millis(500)));
        } else {
          yield* Effect.sleep(Duration.millis(40));
        }
        activePersistent = registry
          ?.getMemberSessions(target.memberId)
          .find((session) => session.mode === "persistent" && session.pullFromPeer !== undefined);
        if (
          activePersistent === undefined &&
          options?.force !== true &&
          persistentFibers.has(target.memberId)
        ) {
          continue;
        }
      }
      // Reuse an already-open persistent session instead of dialing a redundant socket.
      if (activePersistent?.pullFromPeer !== undefined) {
        const pullAttempt = yield* Effect.result(
          Effect.gen(function* () {
            const pulledEntries = yield* activePersistent.pullFromPeer!();
            const reconciled =
              activePersistent.reconcileDigests !== undefined
                ? yield* activePersistent.reconcileDigests()
                : { mergedEntries: 0, syncedBlobs: 0 };
            return {
              mergedEntries: pulledEntries + reconciled.mergedEntries,
              syncedBlobs: reconciled.syncedBlobs,
            };
          }),
        );
        if (pullAttempt._tag === "Success") {
          backoffByMember.set(target.memberId, {
            failures: 0,
            nextRetryAtMs: 0,
            lastSyncedAtMs: nowMs,
          });
          outcomes.push({
            memberId: target.memberId,
            url: target.urls[0]!,
            ok: true,
            result: {
              role: activePersistent.role ?? "initiator",
              peerMemberId: target.memberId,
              peerReplicaId: activePersistent.replicaId,
              peerLocalMaxSeq: 0,
              peerObservedOurMaxSeq: 0,
              clockReport: {
                sourceId: `peer:${target.memberId}`,
                sourceKind: "sigma_peer",
                reportedRemoteWallMs: nowMs,
                observedLocalWallMs: nowMs,
                observedAtMs: nowMs,
              },
              mergedEntries: pullAttempt.success.mergedEntries,
              appliedWithdrawals: 0,
              syncedBlobs: pullAttempt.success.syncedBlobs,
              rejectedBlobs: [],
              duplicateReplicaDetected: false,
            },
          });
          continue;
        }
        // Persistent pull failed (e.g. broken half-open socket): tear it down before falling back to oneshot.
        if (activePersistent.close !== undefined) {
          yield* activePersistent.close(1001, "pull_failed").pipe(Effect.ignore);
        }
        registry?.unregister(activePersistent.sessionId);
      }

      if (persistentEnabled && !target.supportsPersistent) {
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessionFallback, {
          reason: "peer_legacy",
        });
      }

      let lastError: ProfileTransportError | undefined;
      let dialedUrl = target.urls[0]!;
      let succeeded = false;

      for (const url of target.urls) {
        dialedUrl = url;
        const attempt = yield* Effect.result(
          Effect.acquireUseRelease(
            dialStream(url),
            (stream) =>
              syncSession(stream, "initiator", input.ledger, input.keys, {
                ...input.sessionOptions,
                mode: "oneshot",
                expectedPeerMemberId: target.memberId,
              }),
            (stream) =>
              Effect.sync(() => {
                if (stream.isClosed?.() !== true) {
                  stream.close(1000, "oneshot_done");
                }
              }),
          ),
        );
        if (attempt._tag === "Success") {
          backoffByMember.set(target.memberId, {
            failures: 0,
            nextRetryAtMs: 0,
            lastSyncedAtMs: nowMs,
          });
          outcomes.push({
            memberId: target.memberId,
            url,
            ok: true,
            result: attempt.success,
          });
          succeeded = true;
          break;
        }
        lastError = attempt.failure;
      }

      if (!succeeded) {
        recordFailureBackoff(target.memberId, nowMs, lastError);
        outcomes.push({
          memberId: target.memberId,
          url: dialedUrl,
          ok: false,
          ...(lastError !== undefined ? { error: lastError } : {}),
        });
      }
    }

    return outcomes;
  });

  const start = Effect.fn("ProfileSync.dialerStart")(function* () {
    if (persistentEnabled) {
      yield* ensurePersistentSessions().pipe(Effect.ignore);
    }
    return yield* Effect.forkScoped(
      Effect.gen(function* () {
        if (persistentEnabled) {
          yield* ensurePersistentSessions().pipe(Effect.ignore);
        }
        yield* reconcileNow().pipe(Effect.ignore);
      }).pipe(Effect.repeat(Schedule.spaced(Duration.millis(reconcileIntervalMs))), Effect.asVoid),
    );
  });

  return {
    reconcileNow,
    start,
    ensurePersistentSessions,
    stopPersistentSessions,
    resetBackoff,
    getBackoffState: (memberId) => {
      const state = backoffByMember.get(memberId);
      return state !== undefined ? { ...state } : null;
    },
  };
}

function tryDeclineSocketCompression(request: HttpServerRequest.HttpServerRequest): void {
  try {
    // Only invoke when backed by Node's IncomingMessage; unit mocks without one are unaffected.
    NodeHttpServerRequest.toIncomingMessage(request);
    declineSocketCompression(request);
  } catch {
    // Request is not a Node IncomingMessage.
  }
}

function hasForbiddenRpcAuthCredentials(
  request: HttpServerRequest.HttpServerRequest,
  parsedUrl: URL | undefined,
): boolean {
  if (request.headers.authorization !== undefined) return true;
  if (request.headers["x-oni-peer-link"] !== undefined) return true;
  if (parsedUrl !== undefined) {
    if (
      parsedUrl.searchParams.has("wsTicket") ||
      parsedUrl.searchParams.has("token") ||
      parsedUrl.searchParams.has("peerLink")
    ) {
      return true;
    }
  }
  return false;
}

function sessionOutcomeForTransportError(
  error: ProfileTransportError,
): "rejected" | "disconnected" | "failed" {
  switch (error.reason) {
    case "profile_mismatch":
    case "unauthorized_member":
    case "invalid_signature":
    case "pipe_limit_exceeded":
    case "upgrade_rejected":
    case "rate_limited":
      return "rejected";
    case "stream_closed":
    case "pipe_closed":
    case "superseded":
      return "disconnected";
    default:
      return "failed";
  }
}

export interface PreAuthConnectionLimiter {
  active: number;
  readonly limit: number;
  readonly perIpLimit: number;
  readonly activeByIp: Map<string, number>;
  readonly maxFrameBytes: number;
}

export function createPreAuthConnectionLimiter(options?: {
  readonly maxPreAuthConnections?: number;
  readonly maxPreAuthConnectionsPerIp?: number;
  readonly maxFrameBytes?: number;
}): PreAuthConnectionLimiter {
  return {
    active: 0,
    limit: options?.maxPreAuthConnections ?? PROFILE_SYNC_MAX_PRE_AUTH_CONNECTIONS,
    perIpLimit: options?.maxPreAuthConnectionsPerIp ?? PROFILE_SYNC_MAX_PRE_AUTH_PER_IP,
    activeByIp: new Map<string, number>(),
    maxFrameBytes: options?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES,
  };
}

function extractPreAuthRemoteIp(request: HttpServerRequest.HttpServerRequest): string {
  try {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    const raw = incoming.socket?.remoteAddress;
    if (typeof raw === "string" && raw.length > 0) {
      return raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
    }
  } catch {
    // Non-Node test requests fall back to HttpServerRequest.remoteAddress.
  }
  const fallback = Option.getOrUndefined(request.remoteAddress);
  if (typeof fallback === "string" && fallback.length > 0) {
    return fallback.startsWith("::ffff:") ? fallback.slice("::ffff:".length) : fallback;
  }
  return "unknown";
}

const handleProfileSyncUpgrade = Effect.fn("ProfileSync.handleProfileSyncUpgrade")(function* (
  request: HttpServerRequest.HttpServerRequest,
  context: ProfileSyncUpgradeContext,
  mode: "oneshot" | "persistent" = "oneshot",
  preAuthLimiter?: PreAuthConnectionLimiter,
) {
  // Never serve /profile-sync over the PublicAccess Tailscale Funnel listener.
  if (yield* IsPublicRequest) {
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: "direct",
      outcome: "rejected",
    });
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }
  // Defense-in-depth: refuse any path variant that bypassed routedUpgrade's 1 MiB WebSocketServer.
  if (!isProfileSyncUpgradePath(request.url)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("WebSocket upgrade required.", { status: 426 });
  }
  const parsedUrl = Option.getOrUndefined(requestUrl(request));
  // Reject RPC session tokens and peer links; authenticate exclusively via SIGMA-I member keys.
  if (hasForbiddenRpcAuthCredentials(request, parsedUrl)) {
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: "direct",
      outcome: "rejected",
    });
    return HttpServerResponse.text("Profile sync authenticates exclusively with SIGMA-I.", {
      status: 403,
    });
  }
  const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
  const versionFailure = yield* versionPolicy
    .checkClientRequest({
      request,
      surface: "profile_sync",
      mode: "normal",
      explicitClientVersion: parsedUrl?.searchParams.get(CLIENT_VERSION_QUERY_PARAM),
    })
    .pipe(
      Effect.as<HttpServerResponse.HttpServerResponse | undefined>(undefined),
      Effect.catchTags({
        EnvironmentVersionIncompatibleError: (error) =>
          FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
            transport: "direct",
            outcome: "rejected",
          }).pipe(Effect.andThen(HttpServerRespondable.toResponse(error))),
      }),
    );
  if (versionFailure !== undefined) {
    return versionFailure;
  }

  const remoteIp = preAuthLimiter !== undefined ? extractPreAuthRemoteIp(request) : "";
  const activeForIp =
    preAuthLimiter !== undefined ? (preAuthLimiter.activeByIp.get(remoteIp) ?? 0) : 0;
  if (
    preAuthLimiter !== undefined &&
    (preAuthLimiter.active >= preAuthLimiter.limit || activeForIp >= preAuthLimiter.perIpLimit)
  ) {
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: "direct",
      outcome: "rejected",
    });
    return HttpServerResponse.text("Too many unauthenticated profile sync connections.", {
      status: 429,
    });
  }

  let releasedPreAuthSlot = false;
  if (preAuthLimiter !== undefined) {
    preAuthLimiter.active += 1;
    preAuthLimiter.activeByIp.set(remoteIp, activeForIp + 1);
  }
  const releasePreAuthSlot = () => {
    if (preAuthLimiter === undefined || releasedPreAuthSlot) return;
    releasedPreAuthSlot = true;
    preAuthLimiter.active = Math.max(0, preAuthLimiter.active - 1);
    const nextForIp = (preAuthLimiter.activeByIp.get(remoteIp) ?? 1) - 1;
    if (nextForIp <= 0) {
      preAuthLimiter.activeByIp.delete(remoteIp);
    } else {
      preAuthLimiter.activeByIp.set(remoteIp, nextForIp);
    }
  };

  const maxFrameBytes = preAuthLimiter?.maxFrameBytes ?? PROFILE_SYNC_MAX_FRAME_BYTES;
  const sessionOptions: SyncSessionOptions = {
    ...context.sessionOptions,
    onAuthenticated: () => {
      releasePreAuthSlot();
      context.sessionOptions?.onAuthenticated?.();
    },
  };

  return yield* Effect.gen(function* () {
    tryDeclineSocketCompression(request);
    const socket = yield* request.upgrade.pipe(
      Effect.mapError(
        (cause) =>
          new ProfileTransportError({
            reason: "handshake_failed",
            detail: "Failed to upgrade /profile-sync WebSocket request.",
            cause,
          }),
      ),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* effectSocketToSyncByteStream(socket, { maxFrameBytes });
        if (mode === "persistent") {
          const handle = yield* startPersistentSyncSession(
            stream,
            "responder",
            context.ledger,
            context.keys,
            {
              ...sessionOptions,
              mode: "persistent",
              plannedReconnectMs: sessionOptions.plannedReconnectMs ?? computePlannedReconnectMs(),
              keepaliveIntervalMs:
                sessionOptions.keepaliveIntervalMs ?? PROFILE_SYNC_KEEPALIVE_INTERVAL_MS,
            },
          );
          yield* handle.awaitClosed;
        } else {
          yield* syncSession(stream, "responder", context.ledger, context.keys, {
            ...sessionOptions,
            mode: "oneshot",
          });
        }
      }),
    ).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
          transport: "direct",
          outcome: "ok",
        }),
      ),
      Effect.tapError((error) =>
        error.reason === "superseded"
          ? Effect.void
          : FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
              transport: "direct",
              outcome: sessionOutcomeForTransportError(error),
            }),
      ),
      Effect.ignore,
    );

    return HttpServerResponse.empty();
  }).pipe(Effect.ensuring(Effect.sync(releasePreAuthSlot)));
});

export function makeProfileSyncRouteLayer(
  resolveContext: () => Effect.Effect<ProfileSyncUpgradeContext | null>,
  mode: "oneshot" | "persistent" = "oneshot",
  routeOptions?: {
    readonly path?: string;
    readonly maxPreAuthConnections?: number;
    readonly maxPreAuthConnectionsPerIp?: number;
    readonly maxFrameBytes?: number;
    readonly preAuthLimiter?: PreAuthConnectionLimiter;
  },
) {
  const preAuthLimiter: PreAuthConnectionLimiter =
    routeOptions?.preAuthLimiter ?? createPreAuthConnectionLimiter(routeOptions);
  const routePath =
    routeOptions?.path ??
    (mode === "persistent" ? PROFILE_SYNC_PERSISTENT_PATH : PROFILE_SYNC_PATH);
  return HttpRouter.add(
    "GET",
    routePath as `/${string}`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const context = yield* resolveContext();
      if (context === null) {
        return HttpServerResponse.text("Profile sync is not active.", { status: 404 });
      }
      return yield* handleProfileSyncUpgrade(request, context, mode, preAuthLimiter).pipe(
        Effect.orElseSucceed(() => HttpServerResponse.text("Upgrade failed.", { status: 500 })),
      );
    }),
  );
}

const handleProfilePipeUpgrade = Effect.fn("ProfileSync.handleProfilePipeUpgrade")(function* (
  request: HttpServerRequest.HttpServerRequest,
  context: ProfilePipeUpgradeContext,
) {
  if (yield* IsPublicRequest) {
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: "blind_pipe",
      outcome: "rejected",
    });
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }
  if (!isProfileSyncUpgradePath(request.url)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("WebSocket upgrade required.", { status: 426 });
  }
  const parsedUrl = Option.getOrUndefined(requestUrl(request));
  const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
  yield* versionPolicy.checkClientRequest({
    request,
    surface: "profile_sync",
    mode: "normal",
    explicitClientVersion: parsedUrl?.searchParams.get(CLIENT_VERSION_QUERY_PARAM),
  });

  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateWebSocketUpgrade(request, "profile-pipe").pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(AuthAccessWriteScope)) {
    return yield* failEnvironmentScopeRequired(AuthAccessWriteScope);
  }

  const peerMemberId = parsedUrl?.searchParams.get("peerMemberId")?.trim() ?? "";
  if (peerMemberId.length === 0) {
    return HttpServerResponse.text("Missing peerMemberId parameter.", { status: 400 });
  }
  if (context.pipeHub.activePipeCount() >= context.pipeHub.limits.maxActivePipes) {
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: "blind_pipe",
      outcome: "rejected",
    });
    return HttpServerResponse.text("Too many active profile pipes.", { status: 429 });
  }

  tryDeclineSocketCompression(request);
  const socket = yield* request.upgrade.pipe(
    Effect.mapError(
      (cause) =>
        new ProfileTransportError({
          reason: "handshake_failed",
          detail: "Failed to upgrade /profile-sync/pipe WebSocket request.",
          cause,
        }),
    ),
  );

  yield* Effect.scoped(
    Effect.gen(function* () {
      const stream = yield* effectSocketToSyncByteStream(socket, {
        maxFrameBytes: context.pipeHub.limits.maxFrameBytes,
      });
      yield* context.pipeHub.runServerPipe(
        stream,
        peerMemberId as ProfileMemberId,
        context.ledger,
        context.keys,
        context.sessionOptions,
      );
    }),
  ).pipe(
    Effect.tap(() =>
      FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
        transport: "blind_pipe",
        outcome: "ok",
      }),
    ),
    Effect.tapError((error) =>
      FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
        transport: "blind_pipe",
        outcome: sessionOutcomeForTransportError(error),
      }),
    ),
    Effect.ignore,
  );

  return HttpServerResponse.empty();
});

export function makeProfilePipeRouteLayer(
  resolveContext: () => Effect.Effect<ProfilePipeUpgradeContext | null>,
) {
  return HttpRouter.add(
    "GET",
    PROFILE_SYNC_PIPE_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const context = yield* resolveContext();
      if (context === null) {
        return HttpServerResponse.text("Profile sync pipe is not active.", { status: 404 });
      }
      return yield* handleProfilePipeUpgrade(request, context).pipe(
        Effect.catchTags({
          EnvironmentVersionIncompatibleError: HttpServerRespondable.toResponse,
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          ProfileTransportError: () =>
            Effect.succeed(HttpServerResponse.text("Pipe upgrade failed.", { status: 500 })),
        }),
      );
    }),
  );
}
