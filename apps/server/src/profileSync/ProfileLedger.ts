// oxlint-disable effecttsgo/node-builtin-import -- ProfileLedger manages standalone profile.sqlite with synchronous=FULL authoring durability.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  type IsoDateTime,
  KNOWN_PROFILE_NAMESPACES,
  type KnownProfileNamespace,
  PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS,
  PROFILE_SYNC_ENVELOPE_VERSION,
  PROFILE_SYNC_PROTOCOL_VERSION,
  type ProfileId,
  type ProfileMemberId,
  type ProfileReplicaId,
  type ProfileSyncClockState,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  advanceHlcForWrite,
  computeRepairedHlcWall,
  isFutureClockEntry,
  observeRemoteHlc,
} from "./ProfileClock.ts";
import {
  base64ToBytes,
  bytesToBase64,
  computeContentHash,
  computeEntryId,
  concatBytes,
  lp,
  sha256Hex,
  signEntry,
  signWithdraw,
  verifyEntry,
  verifyWithdraw,
} from "./ProfileCrypto.ts";
import {
  MAX_ADMITS_PER_ADMITTER,
  MAX_PROFILE_MEMBERS,
  MEMBER_NAMESPACE,
  PROFILE_MIN_PROTOCOL_KEY,
  PROFILE_NAMESPACE,
  type ResolvedRoster,
  admitCanonicalMatches,
  admitIdentityMatches,
  decodeMemberAdmitValue,
  decodeMemberRemovedValue,
  decodeMemberReplicaValue,
  encodeMemberRemovedValue,
  memberAdmitKey,
  memberRemovedKey,
  parseMemberKey,
  removedCanonicalMatches,
  resolveRoster,
  validateMemberEntry,
} from "./ProfileMembership.ts";

export const DEFAULT_BLOB_GC_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_INSTRUCTION_HISTORY_LIMIT = 20;

export const KNOWN_MAX_SCHEMA_VER = {
  profile: 1,
  member: 1,
  settings: 1,
  "settings-exec": 1,
  provider: 1,
  "provider-exec": 1,
  "provider-pool": 1,
  "model-favorite": 1,
  "model-pref": 1,
  instructions: 1,
  memory: 1,
  client: 1,
  "client-pref": 1,
  "client-device": 1,
  "member-digest": 1,
  keybinding: 1,
  theme: 1,
  "theme-css": 1,
  "theme-default": 1,
  "repo-settings": 1,
  "repo-exec": 1,
  mcp: 1,
  "mcp-switch": 1,
  plugin: 1,
  skill: 1,
  workflow: 1,
  schedule: 1,
  "text-generator": 1,
  "usage-source": 1,
  "source-control-exec": 1,
  "device-host": 1,
  "issue-tracker-account": 1,
  relay: 1,
  credential: 1,
} as const satisfies Readonly<Record<KnownProfileNamespace, number>>;

const KNOWN_NAMESPACE_SET = new Set<string>(KNOWN_PROFILE_NAMESPACES);
const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const HEX_64_GLOBAL_PATTERN = /[0-9a-f]{64}/g;
const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

export function isKnownProfileNamespace(ns: string): ns is KnownProfileNamespace {
  return KNOWN_NAMESPACE_SET.has(ns);
}

export function isUnsupportedSchemaVersion(ns: string, schemaVer: number): boolean {
  if (!isKnownProfileNamespace(ns)) return false;
  return schemaVer > KNOWN_MAX_SCHEMA_VER[ns];
}

export class ProfileLedgerError extends Schema.TaggedError<ProfileLedgerError>()(
  "ProfileLedgerError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile ledger ${this.operation} failed: ${this.detail}`;
  }
}

export class ProfileNotInitializedError extends Schema.TaggedError<ProfileNotInitializedError>()(
  "ProfileNotInitializedError",
  {
    operation: Schema.String,
  },
) {
  override get message(): string {
    return `Profile ledger is not initialized for ${this.operation}.`;
  }
}

export class SchemaVersionReadOnlyError extends Schema.TaggedError<SchemaVersionReadOnlyError>()(
  "SchemaVersionReadOnlyError",
  {
    ns: Schema.String,
    key: Schema.String,
    entrySchemaVer: Schema.Number,
    maxSupportedSchemaVer: Schema.Number,
  },
) {
  override get message(): string {
    return `Entry ${this.ns}/${this.key} has schema_ver ${this.entrySchemaVer}, above supported ${this.maxSupportedSchemaVer}; update Onicode to edit.`;
  }
}

export class ProfileProtocolTooOldError extends Schema.TaggedError<ProfileProtocolTooOldError>()(
  "ProfileProtocolTooOldError",
  {
    localProtocol: Schema.Number,
    minProtocol: Schema.Number,
  },
) {
  override get message(): string {
    return `Local protocol ${this.localProtocol} is below profile min_protocol ${this.minProtocol}.`;
  }
}

export class InvalidEnvelopeError extends Schema.TaggedError<InvalidEnvelopeError>()(
  "InvalidEnvelopeError",
  {
    reason: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid profile sync envelope (${this.reason}): ${this.detail}`;
  }
}

export const ProfileLedgerWriteErrorSchema = Schema.Union([
  ProfileLedgerError,
  ProfileNotInitializedError,
  SchemaVersionReadOnlyError,
  ProfileProtocolTooOldError,
  InvalidEnvelopeError,
]);
export type ProfileLedgerWriteError = typeof ProfileLedgerWriteErrorSchema.Type;
const isProfileLedgerWriteError = Schema.is(ProfileLedgerWriteErrorSchema);
const isProfileNotInitializedError = Schema.is(ProfileNotInitializedError);
const isInvalidEnvelopeError = Schema.is(InvalidEnvelopeError);
const isProfileProtocolTooOldError = Schema.is(ProfileProtocolTooOldError);

export interface ProfileStateRow {
  readonly profileId: ProfileId;
  readonly founderMemberId: ProfileMemberId;
  readonly memberId: ProfileMemberId;
  readonly replicaId: ProfileReplicaId;
  readonly nextOriginSeq: number;
  readonly nextFeedSeq: number;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly protocol: number;
  readonly minProtocol: number;
  readonly clockState: ProfileSyncClockState;
}

export interface SignedLedgerEntry {
  readonly ns: string;
  readonly key: string;
  readonly envelopeVer: number;
  readonly profileId: ProfileId;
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
  readonly contentHash: string;
  readonly entryId: string;
  readonly sig: Uint8Array;
  readonly feedSeq?: number;
}

export interface SignedWithdrawal {
  readonly withdrawId: string;
  readonly profileId: ProfileId;
  readonly originMemberId: ProfileMemberId;
  readonly originReplicaId: ProfileReplicaId;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly replacements: ReadonlyArray<SignedLedgerEntry>;
  readonly sig: Uint8Array;
  readonly feedSeq?: number;
}

export interface AuthorEntryInput {
  readonly ns: string;
  readonly key: string;
  readonly value: Uint8Array | null;
  readonly deleted?: number;
  readonly schemaVer?: number;
  readonly blobHashes?: ReadonlyArray<string>;
  readonly incrementPurgeGen?: boolean;
  readonly forceNewHlc?: boolean;
  readonly wallNowMs: number;
  readonly signPrivDer: Uint8Array;
  readonly bypassMinProtocolCheck?: boolean;
}

export interface AuthorBatchItem {
  readonly ns: string;
  readonly key: string;
  readonly value: Uint8Array | null;
  readonly deleted?: number;
  readonly schemaVer?: number;
  readonly blobHashes?: ReadonlyArray<string>;
  readonly incrementPurgeGen?: boolean;
  readonly forceNewHlc?: boolean;
  /** When true, skips authoring atomically inside the SQLite transaction if any row (live or tombstoned) already exists. */
  readonly absentOnly?: boolean;
}

export type SignPubKeyResolver = (memberId: ProfileMemberId) => Uint8Array | string | null;

export interface MergeEntryOptions {
  readonly wallNowMs: number;
  readonly resolveSignPubKey?: SignPubKeyResolver;
  readonly removedMembers?: ReadonlySet<ProfileMemberId>;
  readonly toleranceMs?: number;
}

export type MergeEntryOutcome =
  | {
      readonly outcome: "applied";
      readonly entry: SignedLedgerEntry;
      readonly replaced: SignedLedgerEntry | null;
      readonly duplicateReplicaDetected: boolean;
    }
  | {
      readonly outcome: "duplicate";
      readonly entry: SignedLedgerEntry;
    }
  | {
      readonly outcome: "lost";
      readonly winner: SignedLedgerEntry;
      readonly loser: SignedLedgerEntry;
      readonly duplicateReplicaDetected: boolean;
    }
  | {
      readonly outcome: "ignored_withdrawn";
    }
  | {
      readonly outcome: "ignored_removed_origin";
    }
  | {
      readonly outcome: "invalid";
      readonly entry: SignedLedgerEntry;
      readonly reason: string;
      readonly detail: string;
    };

export interface ApplyWithdrawalResult {
  readonly applied: boolean;
  readonly alreadyApplied: boolean;
  readonly ignoredRemovedOrigin: boolean;
  readonly withdrawnKeys: ReadonlyArray<{ readonly ns: string; readonly key: string }>;
  readonly appliedReplacements: ReadonlyArray<SignedLedgerEntry>;
}

export interface ManifestEntry {
  readonly key: string;
  readonly entryId: string;
}

export type FeedItem =
  | { readonly kind: "entry"; readonly feedSeq: number; readonly entry: SignedLedgerEntry }
  | {
      readonly kind: "withdrawal";
      readonly feedSeq: number;
      readonly withdrawal: SignedWithdrawal;
    };

export interface PullFeedResult {
  readonly items: ReadonlyArray<FeedItem>;
  readonly nextFeedSeq: number;
  readonly hasMore: boolean;
}

export interface ApprovalRecord {
  readonly ns: string;
  readonly key: string;
  readonly execHash: string;
  readonly snapshot: Uint8Array;
  readonly approvedAt: string;
}

export interface SkillAutoAcceptRecord {
  readonly skillSlug: string;
  readonly originSignPubHex: string;
  readonly grantedAt: string;
}

export interface MemberExecTrustRecord {
  readonly originMemberId: ProfileMemberId;
  readonly originSignPubHex: string;
  readonly grantedAt: string;
}

export interface InstructionHistoryRecord {
  readonly id: string;
  readonly scopeKey: string;
  readonly savedAt: string;
  readonly originMemberId: ProfileMemberId;
  readonly text: string;
}

export interface SettingsRestoreLogRecord {
  readonly id: string;
  readonly ns: string;
  readonly key: string;
  readonly prevValue: Uint8Array | null;
  readonly replacedAt: string;
  readonly byMemberId: ProfileMemberId;
  readonly diffSummary: string | null;
}

export interface LocalDecisionRecord {
  readonly kind: string;
  readonly targetId: string;
  readonly decision: string;
  readonly decidedAt: string;
}

export interface AttentionRecord {
  readonly id: string;
  readonly ns: string;
  readonly key: string;
  readonly kind: string;
  readonly detailJson: string;
  readonly createdAt: string;
}

export interface RelayPeerStateRecord {
  readonly memberId: ProfileMemberId;
  readonly lastSeenHeadSeq: number;
  readonly lastSeenHeadHash: string;
  readonly lastSeenAt: number;
}

export interface RelayBlobIndexRecord {
  readonly blobSha256: string;
  readonly uploaderMemberId: ProfileMemberId;
  readonly objId: string;
  readonly blobCek: Uint8Array;
  readonly uploadedAt: number;
  readonly unreferencedSince: number | null;
}

export interface AppliedProjectionHashRecord {
  readonly ns: string;
  readonly key: string;
  readonly entryId: string;
  readonly contentHash: string;
}

export interface BlobGcResult {
  readonly deletedCount: number;
  readonly freedBytes: number;
  readonly retainedCount: number;
}

export interface StartCleanEpochInput {
  readonly newProfileId: ProfileId;
  readonly newReplicaId: ProfileReplicaId;
  readonly founderMemberId: ProfileMemberId;
  readonly memberId: ProfileMemberId;
  readonly wallNowMs: number;
  readonly signPrivDer: Uint8Array;
  readonly activeMemberEntries: ReadonlyArray<AuthorBatchItem>;
  /** Strict allowlist (`${ns}/${key}` -> approved `entryId`) so unapproved Class B entries are never re-signed into a clean epoch. */
  readonly approvedClassBEntryIds?: ReadonlyMap<string, string>;
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function compareEntries(
  left: Pick<
    SignedLedgerEntry,
    "purgeGen" | "hlcWall" | "hlcCnt" | "originMemberId" | "originReplicaId" | "entryId"
  >,
  right: Pick<
    SignedLedgerEntry,
    "purgeGen" | "hlcWall" | "hlcCnt" | "originMemberId" | "originReplicaId" | "entryId"
  >,
): number {
  if (left.purgeGen !== right.purgeGen) return left.purgeGen < right.purgeGen ? -1 : 1;
  if (left.hlcWall !== right.hlcWall) return left.hlcWall < right.hlcWall ? -1 : 1;
  if (left.hlcCnt !== right.hlcCnt) return left.hlcCnt < right.hlcCnt ? -1 : 1;
  return (
    compareLex(left.originMemberId, right.originMemberId) ||
    compareLex(left.originReplicaId, right.originReplicaId) ||
    compareLex(left.entryId, right.entryId)
  );
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  profile_id TEXT NOT NULL,
  founder_member_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  next_origin_seq INTEGER NOT NULL,
  next_feed_seq INTEGER NOT NULL DEFAULT 1,
  hlc_wall INTEGER NOT NULL,
  hlc_cnt INTEGER NOT NULL,
  protocol INTEGER NOT NULL DEFAULT 1,
  min_protocol INTEGER NOT NULL DEFAULT 1,
  clock_state TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS entries (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  envelope_ver INTEGER NOT NULL DEFAULT 1,
  purge_gen INTEGER NOT NULL DEFAULT 0,
  hlc_wall INTEGER NOT NULL,
  hlc_cnt INTEGER NOT NULL,
  origin_member_id TEXT NOT NULL,
  origin_replica_id TEXT NOT NULL,
  origin_seq INTEGER NOT NULL,
  schema_ver INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  value BLOB,
  blob_hashes_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  sig BLOB NOT NULL,
  feed_seq INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
);
CREATE INDEX IF NOT EXISTS idx_entries_feed ON entries(feed_seq);
CREATE INDEX IF NOT EXISTS idx_entries_ns_key ON entries(ns, key);
DROP INDEX IF EXISTS idx_entries_origin_seq;
CREATE INDEX IF NOT EXISTS idx_entries_member_replica_seq_v2 ON entries(origin_member_id, origin_replica_id, origin_seq);

CREATE TABLE IF NOT EXISTS future_fallback_entries (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  envelope_ver INTEGER NOT NULL DEFAULT 1,
  purge_gen INTEGER NOT NULL DEFAULT 0,
  hlc_wall INTEGER NOT NULL,
  hlc_cnt INTEGER NOT NULL,
  origin_member_id TEXT NOT NULL,
  origin_replica_id TEXT NOT NULL,
  origin_seq INTEGER NOT NULL,
  schema_ver INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  value BLOB,
  blob_hashes_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  sig BLOB NOT NULL,
  feed_seq INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
);
CREATE INDEX IF NOT EXISTS idx_future_fallback_feed ON future_fallback_entries(feed_seq);

CREATE TABLE IF NOT EXISTS origin_seq_seen (
  origin_member_id TEXT NOT NULL,
  origin_replica_id TEXT NOT NULL,
  origin_seq INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY (origin_member_id, origin_replica_id, origin_seq)
);

CREATE TABLE IF NOT EXISTS withdrawals (
  withdraw_id TEXT PRIMARY KEY,
  origin_member_id TEXT NOT NULL,
  origin_replica_id TEXT NOT NULL,
  seq_from INTEGER NOT NULL,
  seq_to INTEGER NOT NULL,
  raw_signed_json BLOB NOT NULL,
  received_at INTEGER NOT NULL,
  feed_seq INTEGER NOT NULL
);
DROP INDEX IF EXISTS idx_withdrawals_replica;
CREATE INDEX IF NOT EXISTS idx_withdrawals_member_replica_v2 ON withdrawals(origin_member_id, origin_replica_id, seq_from, seq_to);
CREATE INDEX IF NOT EXISTS idx_withdrawals_feed ON withdrawals(feed_seq);

CREATE TABLE IF NOT EXISTS blobs (
  hash TEXT PRIMARY KEY,
  bytes BLOB NOT NULL,
  size INTEGER NOT NULL,
  last_referenced_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS machine_override_keys (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  set_at TEXT NOT NULL,
  PRIMARY KEY (ns, key)
);

CREATE TABLE IF NOT EXISTS approvals (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  exec_hash TEXT NOT NULL,
  snapshot BLOB NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (ns, key)
);

CREATE TABLE IF NOT EXISTS skill_auto_accept (
  skill_slug TEXT NOT NULL,
  origin_sign_pub_hex TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (skill_slug, origin_sign_pub_hex)
);

CREATE TABLE IF NOT EXISTS member_exec_trust (
  origin_member_id TEXT PRIMARY KEY,
  origin_sign_pub_hex TEXT NOT NULL,
  granted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cursors (
  peer_member_id TEXT PRIMARY KEY,
  feed_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS instruction_history (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  origin_member_id TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_instruction_history_scope ON instruction_history(scope_key, saved_at DESC);

CREATE TABLE IF NOT EXISTS settings_restore_log (
  id TEXT PRIMARY KEY,
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  prev_value BLOB,
  replaced_at TEXT NOT NULL,
  by_member_id TEXT NOT NULL,
  diff_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_settings_restore_log_ns_key ON settings_restore_log(ns, key, replaced_at DESC);

CREATE TABLE IF NOT EXISTS local_decisions (
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (kind, target_id)
);

CREATE TABLE IF NOT EXISTS attention (
  id TEXT PRIMARY KEY,
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_peer_state (
  member_id TEXT PRIMARY KEY,
  last_seen_head_seq INTEGER NOT NULL,
  last_seen_head_hash TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_blob_index (
  blob_sha256 TEXT PRIMARY KEY,
  uploader_member_id TEXT NOT NULL,
  obj_id TEXT NOT NULL,
  blob_cek BLOB NOT NULL,
  uploaded_at INTEGER NOT NULL,
  unreferenced_since INTEGER
);

CREATE TABLE IF NOT EXISTS applied_projection_hashes (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (ns, key)
);
`;

interface SerializedEntryJson {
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

interface SerializedWithdrawalJson {
  readonly withdrawId: string;
  readonly profileId: string;
  readonly originMemberId: string;
  readonly originReplicaId: string;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly replacements: ReadonlyArray<SerializedEntryJson>;
  readonly sigB64: string;
}

function serializeEntry(entry: SignedLedgerEntry): SerializedEntryJson {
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
    blobHashes: entry.blobHashes,
    contentHash: entry.contentHash,
    entryId: entry.entryId,
    sigB64: bytesToBase64(entry.sig),
  };
}

function deserializeEntry(raw: SerializedEntryJson): SignedLedgerEntry {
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
    blobHashes: raw.blobHashes,
    contentHash: raw.contentHash,
    entryId: raw.entryId,
    sig: base64ToBytes(raw.sigB64),
  };
}

function encodeWithdrawalJsonBytes(withdrawal: SignedWithdrawal): Uint8Array {
  const payload: SerializedWithdrawalJson = {
    withdrawId: withdrawal.withdrawId,
    profileId: withdrawal.profileId,
    originMemberId: withdrawal.originMemberId,
    originReplicaId: withdrawal.originReplicaId,
    seqFrom: withdrawal.seqFrom,
    seqTo: withdrawal.seqTo,
    replacements: withdrawal.replacements.map(serializeEntry),
    sigB64: bytesToBase64(withdrawal.sig),
  };
  return UTF8_ENCODER.encode(JSON.stringify(payload));
}

function decodeWithdrawalJsonBytes(bytes: Uint8Array, feedSeq: number): SignedWithdrawal {
  const parsed = JSON.parse(UTF8_DECODER.decode(bytes)) as SerializedWithdrawalJson;
  return {
    withdrawId: parsed.withdrawId,
    profileId: parsed.profileId as ProfileId,
    originMemberId: parsed.originMemberId as ProfileMemberId,
    originReplicaId: parsed.originReplicaId as ProfileReplicaId,
    seqFrom: parsed.seqFrom,
    seqTo: parsed.seqTo,
    replacements: parsed.replacements.map(deserializeEntry),
    sig: base64ToBytes(parsed.sigB64),
    feedSeq,
  };
}

function encodeBlobHashesJson(hashes: ReadonlyArray<string>): string {
  return JSON.stringify([...hashes].sort(compareLex));
}

function decodeBlobHashesJson(json: string): ReadonlyArray<string> {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseMinProtocolPayload(value: Uint8Array | null): number | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(UTF8_DECODER.decode(value)) as unknown;
    if (typeof parsed === "number" && Number.isInteger(parsed) && parsed >= 1) {
      return parsed;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "minProtocol" in parsed &&
      typeof (parsed as { minProtocol: unknown }).minProtocol === "number"
    ) {
      const valueNum = (parsed as { minProtocol: number }).minProtocol;
      return Number.isInteger(valueNum) && valueNum >= 1 ? valueNum : null;
    }
    return null;
  } catch {
    return null;
  }
}

function stringifyDetail(detail: Record<string, unknown>): string {
  return JSON.stringify(detail);
}

function normalizeBlobHashes(hashes: ReadonlyArray<string>): ReadonlyArray<string> | null {
  const unique = new Set<string>();
  for (const hash of hashes) {
    if (!HEX_64_PATTERN.test(hash)) return null;
    unique.add(hash);
  }
  return [...unique].sort(compareLex);
}

function isSortedUniqueBlobHashes(hashes: ReadonlyArray<string>): boolean {
  for (let i = 0; i < hashes.length; i += 1) {
    const current = hashes[i]!;
    if (!HEX_64_PATTERN.test(current)) return false;
    if (i > 0 && compareLex(hashes[i - 1]!, current) >= 0) return false;
  }
  return true;
}

function bytesEqual(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === null && right === null) return true;
  if (left === null || right === null || left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function stringArraysEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function decodeProfileRow(row: Record<string, NodeSqlite.SQLOutputValue>): ProfileStateRow {
  return {
    profileId: String(row.profile_id) as ProfileId,
    founderMemberId: String(row.founder_member_id) as ProfileMemberId,
    memberId: String(row.member_id) as ProfileMemberId,
    replicaId: String(row.replica_id) as ProfileReplicaId,
    nextOriginSeq: Number(row.next_origin_seq),
    nextFeedSeq: Number(row.next_feed_seq),
    hlcWall: Number(row.hlc_wall),
    hlcCnt: Number(row.hlc_cnt),
    protocol: Number(row.protocol),
    minProtocol: Number(row.min_protocol),
    clockState: String(row.clock_state) as ProfileSyncClockState,
  };
}

function decodeEntryRow(
  row: Record<string, NodeSqlite.SQLOutputValue>,
  profileId: ProfileId,
): SignedLedgerEntry {
  return {
    ns: String(row.ns),
    key: String(row.key),
    envelopeVer: Number(row.envelope_ver),
    profileId,
    purgeGen: Number(row.purge_gen),
    hlcWall: Number(row.hlc_wall),
    hlcCnt: Number(row.hlc_cnt),
    originMemberId: String(row.origin_member_id) as ProfileMemberId,
    originReplicaId: String(row.origin_replica_id) as ProfileReplicaId,
    originSeq: Number(row.origin_seq),
    schemaVer: Number(row.schema_ver),
    deleted: Number(row.deleted),
    value: row.value instanceof Uint8Array ? Uint8Array.from(row.value) : null,
    blobHashes: decodeBlobHashesJson(String(row.blob_hashes_json)),
    contentHash: String(row.content_hash),
    entryId: String(row.entry_id),
    sig: row.sig instanceof Uint8Array ? Uint8Array.from(row.sig) : new Uint8Array(),
    feedSeq: Number(row.feed_seq),
  };
}

function initDatabase(dbPath: string): NodeSqlite.DatabaseSync {
  if (dbPath !== ":memory:") {
    NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
  }
  const db = new NodeSqlite.DatabaseSync(dbPath, { allowExtension: false });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const existingTables = db
      .prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'")
      .get();
    if (Number(existingTables?.count ?? 0) === 0) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    }
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    db.exec(SCHEMA_SQL);
    // Migrate pre-existing origin_seq_seen tables to scope sequences by (origin_member_id, origin_replica_id).
    const originSeqCols = db.prepare("PRAGMA table_info(origin_seq_seen)").all();
    if (!originSeqCols.some((col) => String(col.name) === "origin_member_id")) {
      db.exec(`
        DROP TABLE origin_seq_seen;
        CREATE TABLE origin_seq_seen (
          origin_member_id TEXT NOT NULL,
          origin_replica_id TEXT NOT NULL,
          origin_seq INTEGER NOT NULL,
          entry_id TEXT NOT NULL,
          PRIMARY KEY (origin_member_id, origin_replica_id, origin_seq)
        );
        INSERT OR IGNORE INTO origin_seq_seen (origin_member_id, origin_replica_id, origin_seq, entry_id)
        SELECT origin_member_id, origin_replica_id, origin_seq, entry_id FROM entries;
      `);
    }
    // Clean up local derived rows for the retired "secret-provider" namespace.
    // Replicated tables (`entries`, `future_fallback_entries`, `withdrawals`, `origin_seq_seen`)
    // remain intact so digest convergence with historical ledgers stays stable.
    db.exec(`
      DELETE FROM approvals WHERE ns = 'secret-provider';
      DELETE FROM attention WHERE ns = 'secret-provider';
      DELETE FROM applied_projection_hashes WHERE ns = 'secret-provider';
      DELETE FROM machine_override_keys WHERE ns = 'secret-provider';
      DELETE FROM settings_restore_log WHERE ns = 'secret-provider';
    `);
    if (dbPath !== ":memory:" && HostProcess.Platform.defaultValue() !== "win32") {
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          if (NodeFS.existsSync(file)) {
            NodeFS.chmodSync(file, 0o600);
          }
        } catch {
          // Best-effort owner-only permissions for profile ledger database files.
        }
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class ProfileLedger extends Context.Service<
  ProfileLedger,
  {
    readonly getProfile: () => Effect.Effect<ProfileStateRow | null, ProfileLedgerError>;
    readonly initializeProfile: (input: {
      readonly profileId: ProfileId;
      readonly founderMemberId: ProfileMemberId;
      readonly memberId: ProfileMemberId;
      readonly replicaId: ProfileReplicaId;
      readonly wallNowMs: number;
      readonly protocol?: number;
    }) => Effect.Effect<ProfileStateRow, ProfileLedgerError>;
    readonly setClockState: (
      clockState: ProfileSyncClockState,
    ) => Effect.Effect<void, ProfileLedgerError | ProfileNotInitializedError>;
    readonly rotateLocalReplica: (input: {
      readonly newReplicaId: ProfileReplicaId;
    }) => Effect.Effect<ProfileStateRow, ProfileLedgerError | ProfileNotInitializedError>;
    readonly isBelowMinProtocol: () => Effect.Effect<boolean, ProfileLedgerError>;
    readonly authorEntry: (
      input: AuthorEntryInput,
    ) => Effect.Effect<SignedLedgerEntry, ProfileLedgerWriteError>;
    readonly authorBatch: (input: {
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly wallNowMs: number;
      readonly signPrivDer: Uint8Array;
      readonly bypassMinProtocolCheck?: boolean;
    }) => Effect.Effect<ReadonlyArray<SignedLedgerEntry>, ProfileLedgerWriteError>;
    readonly authorBatchDetailed: (input: {
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly wallNowMs: number;
      readonly signPrivDer: Uint8Array;
      readonly bypassMinProtocolCheck?: boolean;
    }) => Effect.Effect<
      ReadonlyArray<{ readonly entry: SignedLedgerEntry; readonly mutated: boolean }>,
      ProfileLedgerWriteError
    >;
    readonly mergeEntry: (
      entry: SignedLedgerEntry,
      options: MergeEntryOptions,
    ) => Effect.Effect<MergeEntryOutcome, ProfileLedgerWriteError>;
    readonly mergeBatch: (
      entries: ReadonlyArray<SignedLedgerEntry>,
      options: MergeEntryOptions,
    ) => Effect.Effect<ReadonlyArray<MergeEntryOutcome>, ProfileLedgerWriteError>;
    readonly authorWithdrawWithReplacements: (input: {
      readonly seqFrom: number;
      readonly seqTo: number;
      readonly wallNowMs: number;
      readonly measuredSkewMs: number;
      readonly signPrivDer: Uint8Array;
    }) => Effect.Effect<SignedWithdrawal, ProfileLedgerWriteError>;
    readonly applyWithdrawWithReplacements: (
      withdrawal: SignedWithdrawal,
      options: MergeEntryOptions,
    ) => Effect.Effect<ApplyWithdrawalResult, ProfileLedgerWriteError>;
    readonly reauthorEntriesOf: (input: {
      readonly targetMemberId: ProfileMemberId;
      readonly signPrivDer: Uint8Array;
    }) => Effect.Effect<
      ReadonlyArray<SignedLedgerEntry>,
      ProfileLedgerError | ProfileNotInitializedError
    >;
    readonly purgeRemovedOriginEntries: (
      removedMemberId: ProfileMemberId,
    ) => Effect.Effect<
      { readonly purgedEntries: number; readonly purgedWithdrawals: number },
      ProfileLedgerError | ProfileNotInitializedError
    >;
    readonly removeMemberAtomic: (input: {
      readonly targetMemberId: ProfileMemberId;
      readonly removerMemberId: ProfileMemberId;
      readonly keepAdmitted: ReadonlyArray<ProfileMemberId>;
      readonly keepAdmitItems: ReadonlyArray<AuthorBatchItem>;
      /** Strict allowlist (`${ns}/${key}` -> approved `entryId`) for re-authoring live Class B entries inside the tx. */
      readonly approvedClassBEntryIds?: ReadonlyMap<string, string>;
      readonly reason?: string;
      readonly wallNowMs: number;
      readonly removedAt: IsoDateTime;
      readonly signPrivDer: Uint8Array;
    }) => Effect.Effect<
      {
        readonly authoredEntries: ReadonlyArray<SignedLedgerEntry>;
        readonly reauthored: ReadonlyArray<SignedLedgerEntry>;
        readonly purgedEntries: number;
        readonly purgedWithdrawals: number;
        readonly unkeptChildren: ReadonlyArray<ProfileMemberId>;
      },
      | ProfileLedgerError
      | ProfileNotInitializedError
      | InvalidEnvelopeError
      | ProfileProtocolTooOldError
    >;
    readonly getEntry: (
      ns: string,
      key: string,
    ) => Effect.Effect<SignedLedgerEntry | null, ProfileLedgerError>;
    readonly getEntryById: (
      entryId: string,
    ) => Effect.Effect<SignedLedgerEntry | null, ProfileLedgerError>;
    readonly listEntries: (
      ns?: string,
    ) => Effect.Effect<ReadonlyArray<SignedLedgerEntry>, ProfileLedgerError>;
    readonly listFutureClockEntries: (
      wallNowMs: number,
      toleranceMs?: number,
    ) => Effect.Effect<ReadonlyArray<SignedLedgerEntry>, ProfileLedgerError>;
    readonly countTombstones: () => Effect.Effect<number, ProfileLedgerError>;
    readonly getMaxObservedOriginSeq: (
      replicaId: ProfileReplicaId,
      originMemberId?: ProfileMemberId,
    ) => Effect.Effect<number, ProfileLedgerError>;
    readonly computeNamespaceDigests: () => Effect.Effect<
      Readonly<Record<string, string>>,
      ProfileLedgerError
    >;
    readonly listManifest: (
      ns: string,
    ) => Effect.Effect<ReadonlyArray<ManifestEntry>, ProfileLedgerError>;
    readonly pullFeed: (
      afterFeedSeq: number,
      limit?: number,
    ) => Effect.Effect<PullFeedResult, ProfileLedgerError>;
    readonly putBlob: (
      bytes: Uint8Array,
      nowMs: number,
    ) => Effect.Effect<{ readonly hash: string; readonly size: number }, ProfileLedgerError>;
    readonly getBlob: (hash: string) => Effect.Effect<Uint8Array | null, ProfileLedgerError>;
    readonly hasBlob: (hash: string) => Effect.Effect<boolean, ProfileLedgerError>;
    readonly getTotalBlobBytes: () => Effect.Effect<number, ProfileLedgerError>;
    readonly gcUnreferencedBlobs: (
      nowMs: number,
      gracePeriodMs?: number,
    ) => Effect.Effect<BlobGcResult, ProfileLedgerError>;
    readonly setMachineOverrideKey: (
      ns: string,
      key: string,
      setAt: string,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly clearMachineOverrideKey: (
      ns: string,
      key: string,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly clearAllMachineOverrideKeys: () => Effect.Effect<number, ProfileLedgerError>;
    readonly hasMachineOverrideKey: (
      ns: string,
      key: string,
    ) => Effect.Effect<boolean, ProfileLedgerError>;
    readonly listMachineOverrideKeys: (
      ns?: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly ns: string; readonly key: string; readonly setAt: string }>,
      ProfileLedgerError
    >;
    readonly putApproval: (record: ApprovalRecord) => Effect.Effect<void, ProfileLedgerError>;
    readonly getApproval: (
      ns: string,
      key: string,
    ) => Effect.Effect<ApprovalRecord | null, ProfileLedgerError>;
    readonly deleteApproval: (ns: string, key: string) => Effect.Effect<void, ProfileLedgerError>;
    readonly listApprovals: () => Effect.Effect<ReadonlyArray<ApprovalRecord>, ProfileLedgerError>;
    readonly grantSkillAutoAccept: (
      record: SkillAutoAcceptRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly revokeSkillAutoAccept: (
      skillSlug: string,
      originSignPubHex?: string,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly hasSkillAutoAccept: (
      skillSlug: string,
      originSignPubHex: string,
    ) => Effect.Effect<boolean, ProfileLedgerError>;
    readonly listSkillAutoAccepts: () => Effect.Effect<
      ReadonlyArray<SkillAutoAcceptRecord>,
      ProfileLedgerError
    >;
    readonly grantMemberExecTrust: (
      record: MemberExecTrustRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly revokeMemberExecTrust: (
      originMemberId: ProfileMemberId,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly clearAllMemberExecTrust: () => Effect.Effect<void, ProfileLedgerError>;
    readonly listMemberExecTrust: () => Effect.Effect<
      ReadonlyArray<MemberExecTrustRecord>,
      ProfileLedgerError
    >;
    readonly getCursor: (
      peerMemberId: ProfileMemberId,
    ) => Effect.Effect<number, ProfileLedgerError>;
    readonly setCursor: (
      peerMemberId: ProfileMemberId,
      feedSeq: number,
      options?: { readonly allowDecrease?: boolean },
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly appendInstructionHistory: (
      record: InstructionHistoryRecord,
      maxPerScope?: number,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly listInstructionHistory: (
      scopeKey: string,
    ) => Effect.Effect<ReadonlyArray<InstructionHistoryRecord>, ProfileLedgerError>;
    readonly appendSettingsRestoreLog: (
      record: SettingsRestoreLogRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly listSettingsRestoreLog: (
      ns?: string,
      key?: string,
    ) => Effect.Effect<ReadonlyArray<SettingsRestoreLogRecord>, ProfileLedgerError>;
    readonly pruneSettingsRestoreLog: (
      cutoffIso: string,
    ) => Effect.Effect<number, ProfileLedgerError>;
    readonly setLocalDecision: (
      record: LocalDecisionRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly getLocalDecision: (
      kind: string,
      targetId: string,
    ) => Effect.Effect<LocalDecisionRecord | null, ProfileLedgerError>;
    readonly deleteLocalDecision: (
      kind: string,
      targetId: string,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly listLocalDecisions: (
      kind?: string,
    ) => Effect.Effect<ReadonlyArray<LocalDecisionRecord>, ProfileLedgerError>;
    readonly upsertAttention: (record: AttentionRecord) => Effect.Effect<void, ProfileLedgerError>;
    readonly deleteAttention: (id: string) => Effect.Effect<void, ProfileLedgerError>;
    readonly listAttention: (
      kind?: string,
    ) => Effect.Effect<ReadonlyArray<AttentionRecord>, ProfileLedgerError>;
    readonly getRelayPeerState: (
      memberId: ProfileMemberId,
    ) => Effect.Effect<RelayPeerStateRecord | null, ProfileLedgerError>;
    readonly upsertRelayPeerState: (
      record: RelayPeerStateRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly listRelayPeerStates: () => Effect.Effect<
      ReadonlyArray<RelayPeerStateRecord>,
      ProfileLedgerError
    >;
    readonly getRelayBlobIndex: (
      blobSha256: string,
    ) => Effect.Effect<RelayBlobIndexRecord | null, ProfileLedgerError>;
    readonly upsertRelayBlobIndex: (
      record: RelayBlobIndexRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly deleteRelayBlobIndex: (blobSha256: string) => Effect.Effect<void, ProfileLedgerError>;
    readonly listUnreferencedRelayBlobs: (
      olderThanMs: number,
    ) => Effect.Effect<ReadonlyArray<RelayBlobIndexRecord>, ProfileLedgerError>;
    readonly listAppliedProjectionHashes: () => Effect.Effect<
      ReadonlyArray<AppliedProjectionHashRecord>,
      ProfileLedgerError
    >;
    readonly setAppliedProjectionHash: (
      input: AppliedProjectionHashRecord,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly deleteAppliedProjectionHash: (
      ns: string,
      key: string,
    ) => Effect.Effect<void, ProfileLedgerError>;
    readonly clearAppliedProjectionHashes: () => Effect.Effect<void, ProfileLedgerError>;
    readonly startCleanEpoch: (
      input: StartCleanEpochInput,
    ) => Effect.Effect<
      { readonly profile: ProfileStateRow; readonly authoredCount: number },
      ProfileLedgerWriteError
    >;
    readonly importBackupAtomic: (input: {
      readonly profileId: ProfileId;
      readonly founderMemberId: ProfileMemberId;
      readonly memberId: ProfileMemberId;
      readonly replicaId: ProfileReplicaId;
      readonly wallNowMs: number;
      readonly protocol?: number;
      readonly blobs: ReadonlyArray<{ readonly hash: string; readonly bytes: Uint8Array }>;
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly signPrivDer: Uint8Array;
    }) => Effect.Effect<ProfileStateRow, ProfileLedgerWriteError>;
    readonly getPragmas: () => Effect.Effect<
      {
        readonly journalMode: string;
        readonly foreignKeys: number;
        readonly autoVacuum: number;
        readonly synchronous: number;
      },
      ProfileLedgerError
    >;
  }
>()("onicode/profileSync/ProfileLedger") {}

function createLedgerOnDatabase(db: NodeSqlite.DatabaseSync): ProfileLedger["Service"] {
  const withTx = <A>(durability: "full" | "normal", fn: () => A): A => {
    // SQLite forbids changing synchronous mode inside a transaction; toggle outside BEGIN/COMMIT.
    if (durability === "full") {
      db.exec("PRAGMA synchronous = FULL;");
    }
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Preserve the original failure when rollback itself fails.
        }
      }
      throw error;
    } finally {
      if (durability === "full") {
        db.exec("PRAGMA synchronous = NORMAL;");
      }
    }
  };

  const readProfileSync = (): ProfileStateRow | null => {
    const row = db.prepare("SELECT * FROM profile WHERE id = 1").get();
    return row === undefined ? null : decodeProfileRow(row);
  };

  const readEntrySync = (
    ns: string,
    key: string,
    profileId: ProfileId,
  ): SignedLedgerEntry | null => {
    const row = db.prepare("SELECT * FROM entries WHERE ns = ? AND key = ?").get(ns, key);
    return row === undefined ? null : decodeEntryRow(row, profileId);
  };

  const readFallbackEntrySync = (
    ns: string,
    key: string,
    profileId: ProfileId,
  ): SignedLedgerEntry | null => {
    const row = db
      .prepare("SELECT * FROM future_fallback_entries WHERE ns = ? AND key = ?")
      .get(ns, key);
    return row === undefined ? null : decodeEntryRow(row, profileId);
  };

  const upsertFallbackEntryRowSync = (entry: SignedLedgerEntry, feedSeq: number): void => {
    db.prepare(
      `INSERT INTO future_fallback_entries (
         ns, key, envelope_ver, purge_gen, hlc_wall, hlc_cnt,
         origin_member_id, origin_replica_id, origin_seq, schema_ver,
         deleted, value, blob_hashes_json, content_hash, entry_id, sig, feed_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ns, key) DO UPDATE SET
         envelope_ver = excluded.envelope_ver,
         purge_gen = excluded.purge_gen,
         hlc_wall = excluded.hlc_wall,
         hlc_cnt = excluded.hlc_cnt,
         origin_member_id = excluded.origin_member_id,
         origin_replica_id = excluded.origin_replica_id,
         origin_seq = excluded.origin_seq,
         schema_ver = excluded.schema_ver,
         deleted = excluded.deleted,
         value = excluded.value,
         blob_hashes_json = excluded.blob_hashes_json,
         content_hash = excluded.content_hash,
         entry_id = excluded.entry_id,
         sig = excluded.sig,
         feed_seq = excluded.feed_seq`,
    ).run(
      entry.ns,
      entry.key,
      entry.envelopeVer,
      entry.purgeGen,
      entry.hlcWall,
      entry.hlcCnt,
      entry.originMemberId,
      entry.originReplicaId,
      entry.originSeq,
      entry.schemaVer,
      entry.deleted,
      entry.value,
      encodeBlobHashesJson(entry.blobHashes),
      entry.contentHash,
      entry.entryId,
      entry.sig,
      feedSeq,
    );
  };

  const recomputeMinProtocolInTxSync = (): number => {
    const row = db
      .prepare("SELECT value FROM entries WHERE ns = ? AND key = ? AND deleted = 0")
      .get(PROFILE_NAMESPACE, PROFILE_MIN_PROTOCOL_KEY);
    const nextMin =
      row !== undefined && row.value instanceof Uint8Array
        ? (parseMinProtocolPayload(row.value) ?? 1)
        : 1;
    db.prepare("UPDATE profile SET min_protocol = ? WHERE id = 1").run(nextMin);
    return nextMin;
  };

  interface RosterStateSnapshot {
    readonly hasRoster: boolean;
    readonly roster: ResolvedRoster;
    readonly admitCountByAdmitter: ReadonlyMap<ProfileMemberId, number>;
  }

  const readRosterStateSync = (profile: ProfileStateRow): RosterStateSnapshot => {
    const memberRows = db.prepare("SELECT * FROM entries WHERE ns = ?").all(MEMBER_NAMESPACE);
    const memberEntries = memberRows.map((row) => decodeEntryRow(row, profile.profileId));
    const admitCountByAdmitter = new Map<ProfileMemberId, number>();
    for (const entry of memberEntries) {
      const parsed = parseMemberKey(entry.key);
      if (parsed !== null && parsed.kind === "admit") {
        admitCountByAdmitter.set(
          parsed.admitter,
          (admitCountByAdmitter.get(parsed.admitter) ?? 0) + 1,
        );
      }
    }
    const decisionRows = db
      .prepare(
        "SELECT kind, target_id, decision FROM local_decisions WHERE kind IN ('mutual_removal', 'disputed_removal')",
      )
      .all();
    const decisions = decisionRows.map((row) => ({
      kind: String(row.kind),
      targetId: String(row.target_id),
      decision: String(row.decision),
    }));
    return {
      hasRoster: memberEntries.length > 0,
      roster: resolveRoster(memberEntries, profile.founderMemberId, decisions),
      admitCountByAdmitter,
    };
  };

  const buildExcludedOriginsSync = (
    rosterState: RosterStateSnapshot,
    extraRemoved?: ReadonlySet<ProfileMemberId>,
  ): Set<ProfileMemberId> => {
    const excluded = new Set<ProfileMemberId>();
    if (extraRemoved !== undefined) {
      for (const id of extraRemoved) excluded.add(id);
    }
    if (rosterState.hasRoster) {
      for (const id of rosterState.roster.removedMembers) excluded.add(id);
      for (const id of rosterState.roster.unkeptChildren) excluded.add(id);
      for (const id of rosterState.roster.disputedMembers) excluded.add(id);
    }
    return excluded;
  };

  const isWithdrawnSync = (
    originMemberId: string,
    originReplicaId: string,
    originSeq: number,
  ): boolean => {
    const row = db
      .prepare(
        "SELECT 1 AS hit FROM withdrawals WHERE origin_member_id = ? AND origin_replica_id = ? AND seq_from <= ? AND seq_to >= ? LIMIT 1",
      )
      .get(originMemberId, originReplicaId, originSeq, originSeq);
    return row !== undefined;
  };

  // Pin conflict checks by founder BFS depth (never HLC), excluding same-key equivocation and founder overrides.
  const findCanonicalAdmitConflictSync = (
    targetMemberId: ProfileMemberId,
    incomingAdmitter: ProfileMemberId,
    profile: ProfileStateRow,
    rosterState: RosterStateSnapshot,
  ) => {
    if (incomingAdmitter === profile.founderMemberId) {
      return null;
    }
    if (targetMemberId === profile.founderMemberId) {
      const selfRow = db
        .prepare("SELECT value FROM entries WHERE ns = ? AND key = ? AND deleted = 0 LIMIT 1")
        .get(MEMBER_NAMESPACE, memberAdmitKey(targetMemberId, targetMemberId));
      if (selfRow !== undefined && selfRow.value instanceof Uint8Array) {
        return decodeMemberAdmitValue(selfRow.value);
      }
    }
    const incomingDepth =
      rosterState.roster.memberDepth.get(incomingAdmitter) ?? Number.MAX_SAFE_INTEGER;
    const rows = db
      .prepare(
        "SELECT key, origin_member_id, value FROM entries WHERE ns = ? AND key LIKE ? AND deleted = 0",
      )
      .all(MEMBER_NAMESPACE, `${targetMemberId}/admit/%`);
    let best: {
      readonly depth: number;
      readonly admitter: ProfileMemberId;
      readonly payload: NonNullable<ReturnType<typeof decodeMemberAdmitValue>>;
    } | null = null;
    for (const row of rows) {
      const parsed = parseMemberKey(String(row.key));
      if (
        parsed === null ||
        parsed.kind !== "admit" ||
        parsed.memberId !== targetMemberId ||
        parsed.admitter === incomingAdmitter
      ) {
        continue;
      }
      if (
        rosterState.hasRoster &&
        !rosterState.roster.activeMembers.has(parsed.admitter) &&
        parsed.admitter !== profile.founderMemberId
      ) {
        continue;
      }
      if (!(row.value instanceof Uint8Array)) continue;
      const decoded = decodeMemberAdmitValue(row.value);
      if (decoded === null) continue;
      const depth =
        parsed.admitter === profile.founderMemberId
          ? 0
          : (rosterState.roster.memberDepth.get(parsed.admitter) ?? Number.MAX_SAFE_INTEGER);
      if (
        best === null ||
        depth < best.depth ||
        (depth === best.depth && compareLex(parsed.admitter, best.admitter) < 0)
      ) {
        best = { depth, admitter: parsed.admitter, payload: decoded };
      }
    }
    if (best !== null && best.depth <= incomingDepth) {
      return best.payload;
    }
    return null;
  };

  const resolvePubKeyFromLedgerSync = (
    memberId: ProfileMemberId,
    rosterState: RosterStateSnapshot,
    fallback?: SignPubKeyResolver,
  ): Uint8Array | string | null => {
    const identity = rosterState.roster.identities.get(memberId);
    if (identity !== undefined) {
      return identity.signPubKeyB64;
    }
    return fallback !== undefined ? fallback(memberId) : null;
  };

  const validateIncomingEntrySync = (
    entry: SignedLedgerEntry,
    profile: ProfileStateRow,
    rosterState: RosterStateSnapshot,
    resolveSignPubKey?: SignPubKeyResolver,
  ): InvalidEnvelopeError | null => {
    if (entry.envelopeVer !== PROFILE_SYNC_ENVELOPE_VERSION) {
      return new InvalidEnvelopeError({
        reason: "unsupported_envelope_version",
        detail: `Expected envelope version ${PROFILE_SYNC_ENVELOPE_VERSION}, got ${entry.envelopeVer}.`,
      });
    }
    if (entry.profileId !== profile.profileId) {
      return new InvalidEnvelopeError({
        reason: "profile_id_mismatch",
        detail: "Entry profileId does not match local profile.",
      });
    }
    if (!Number.isInteger(entry.purgeGen) || entry.purgeGen < 0 || entry.purgeGen > 0xffffffff) {
      return new InvalidEnvelopeError({
        reason: "invalid_purge_gen",
        detail: "purgeGen must be a valid u32 integer.",
      });
    }
    const knownNs = isKnownProfileNamespace(entry.ns);
    if (knownNs && entry.ns !== "memory" && entry.purgeGen !== 0) {
      return new InvalidEnvelopeError({
        reason: "invalid_purge_gen",
        detail: `Namespace ${entry.ns} must have purgeGen = 0.`,
      });
    }
    if (
      entry.deleted < 0 ||
      entry.deleted > 2 ||
      (knownNs && entry.deleted === 2 && entry.ns !== "memory")
    ) {
      return new InvalidEnvelopeError({
        reason: "invalid_deleted_flag",
        detail: `Deleted state ${entry.deleted} is invalid for namespace ${entry.ns}.`,
      });
    }
    if (entry.deleted > 0 && entry.value !== null) {
      return new InvalidEnvelopeError({
        reason: "tombstone_has_value",
        detail: "Tombstone entries must have null value.",
      });
    }
    if (entry.ns === "member-digest" && entry.key !== entry.originMemberId) {
      return new InvalidEnvelopeError({
        reason: "invalid_member_entry",
        detail: "member-digest entry key must match its originMemberId.",
      });
    }
    if (
      entry.ns === "instructions" &&
      entry.key.startsWith("machine/") &&
      entry.key !== `machine/${entry.originMemberId}`
    ) {
      return new InvalidEnvelopeError({
        reason: "invalid_member_entry",
        detail: "instructions/machine/* entry key must match its originMemberId.",
      });
    }
    if (!Number.isSafeInteger(entry.originSeq) || entry.originSeq < 1) {
      return new InvalidEnvelopeError({
        reason: "invalid_origin_seq",
        detail: "originSeq must be a positive safe integer.",
      });
    }
    if (!isSortedUniqueBlobHashes(entry.blobHashes)) {
      return new InvalidEnvelopeError({
        reason: "invalid_blob_hashes",
        detail: "blobHashes must be sorted unique 64-char lowercase SHA-256 hex strings.",
      });
    }
    const expectedContentHash = computeContentHash(entry.value, entry.deleted);
    if (entry.contentHash !== expectedContentHash) {
      return new InvalidEnvelopeError({
        reason: "content_hash_mismatch",
        detail: "Entry contentHash does not match value.",
      });
    }
    const expectedEntryId = computeEntryId(entry);
    if (entry.entryId !== expectedEntryId) {
      return new InvalidEnvelopeError({
        reason: "entry_id_mismatch",
        detail: "Entry entryId does not match canonical digest.",
      });
    }

    let bootstrapFounderPubKey: string | null = null;
    if (entry.ns === MEMBER_NAMESPACE) {
      const isFounderBootstrapSelfAdmit =
        entry.originMemberId === profile.founderMemberId &&
        entry.key === memberAdmitKey(profile.founderMemberId, profile.founderMemberId);
      if (
        rosterState.hasRoster &&
        !isFounderBootstrapSelfAdmit &&
        !rosterState.roster.everAdmitted.has(entry.originMemberId)
      ) {
        return new InvalidEnvelopeError({
          reason: "unknown_origin",
          detail: `Origin member ${entry.originMemberId} is not admitted in the profile roster.`,
        });
      }
      // Store newer member/* schema_ver entries opaquely after signature verification (Forward-Compat Floor).
      if (!isUnsupportedSchemaVersion(MEMBER_NAMESPACE, entry.schemaVer)) {
        const memberCheck = validateMemberEntry(entry);
        if (!memberCheck.ok) {
          return new InvalidEnvelopeError({
            reason: "invalid_member_entry",
            detail: memberCheck.reason,
          });
        }
        if (memberCheck.parsedKey.kind === "admit") {
          const admitPayload = decodeMemberAdmitValue(entry.value);
          if (admitPayload !== null) {
            const canonicalConflict = findCanonicalAdmitConflictSync(
              memberCheck.parsedKey.memberId,
              memberCheck.parsedKey.admitter,
              profile,
              rosterState,
            );
            if (
              canonicalConflict !== null &&
              !admitIdentityMatches(admitPayload, canonicalConflict)
            ) {
              return new InvalidEnvelopeError({
                reason: "member_identity_mismatch",
                detail: "Member admit identity conflicts with an existing founder-path admit edge.",
              });
            }
            if (isFounderBootstrapSelfAdmit) {
              bootstrapFounderPubKey = admitPayload.signPubKeyB64;
            }
          }
        }
      }
    } else if (
      rosterState.hasRoster &&
      !rosterState.roster.activeMembers.has(entry.originMemberId)
    ) {
      return new InvalidEnvelopeError({
        reason: "unknown_origin",
        detail: `Origin member ${entry.originMemberId} is not active in the profile roster.`,
      });
    }

    const signPubKey =
      resolvePubKeyFromLedgerSync(entry.originMemberId, rosterState, resolveSignPubKey) ??
      bootstrapFounderPubKey;
    if (signPubKey === null) {
      return new InvalidEnvelopeError({
        reason: "unknown_origin",
        detail: `No signing public key found for member ${entry.originMemberId}.`,
      });
    }
    if (!verifyEntry(entry, entry.sig, signPubKey, entry.entryId)) {
      return new InvalidEnvelopeError({
        reason: "invalid_signature",
        detail: "Ed25519 signature verification failed for entry.",
      });
    }
    return null;
  };

  const upsertEntryRowSync = (entry: SignedLedgerEntry, feedSeq: number): void => {
    db.prepare(
      `INSERT INTO entries (
         ns, key, envelope_ver, purge_gen, hlc_wall, hlc_cnt,
         origin_member_id, origin_replica_id, origin_seq, schema_ver,
         deleted, value, blob_hashes_json, content_hash, entry_id, sig, feed_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ns, key) DO UPDATE SET
         envelope_ver = excluded.envelope_ver,
         purge_gen = excluded.purge_gen,
         hlc_wall = excluded.hlc_wall,
         hlc_cnt = excluded.hlc_cnt,
         origin_member_id = excluded.origin_member_id,
         origin_replica_id = excluded.origin_replica_id,
         origin_seq = excluded.origin_seq,
         schema_ver = excluded.schema_ver,
         deleted = excluded.deleted,
         value = excluded.value,
         blob_hashes_json = excluded.blob_hashes_json,
         content_hash = excluded.content_hash,
         entry_id = excluded.entry_id,
         sig = excluded.sig,
         feed_seq = excluded.feed_seq`,
    ).run(
      entry.ns,
      entry.key,
      entry.envelopeVer,
      entry.purgeGen,
      entry.hlcWall,
      entry.hlcCnt,
      entry.originMemberId,
      entry.originReplicaId,
      entry.originSeq,
      entry.schemaVer,
      entry.deleted,
      entry.value,
      encodeBlobHashesJson(entry.blobHashes),
      entry.contentHash,
      entry.entryId,
      entry.sig,
      feedSeq,
    );

    if (entry.ns === PROFILE_NAMESPACE && entry.key === PROFILE_MIN_PROTOCOL_KEY) {
      recomputeMinProtocolInTxSync();
    }
  };

  const recordAttentionSync = (
    id: string,
    ns: string,
    key: string,
    kind: string,
    detail: Record<string, unknown>,
    createdAt: string,
  ): void => {
    db.prepare(
      `INSERT INTO attention (id, ns, key, kind, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         ns = excluded.ns,
         key = excluded.key,
         kind = excluded.kind,
         detail_json = excluded.detail_json,
         created_at = excluded.created_at`,
    ).run(id, ns, key, kind, stringifyDetail(detail), createdAt);
  };

  const checkAndRecordDuplicateReplicaSync = (
    entry: SignedLedgerEntry,
    wallNowMs: number,
  ): boolean => {
    const existing = db
      .prepare(
        "SELECT entry_id FROM origin_seq_seen WHERE origin_member_id = ? AND origin_replica_id = ? AND origin_seq = ?",
      )
      .get(entry.originMemberId, entry.originReplicaId, entry.originSeq);

    let duplicateDetected = false;
    if (existing !== undefined && String(existing.entry_id) !== entry.entryId) {
      duplicateDetected = true;
      recordAttentionSync(
        `duplicate_replica:${entry.originMemberId}:${entry.originReplicaId}:${entry.originSeq}`,
        entry.ns,
        entry.key,
        "duplicate_replica",
        {
          reason: "origin_seq_equivocation",
          originMemberId: entry.originMemberId,
          originReplicaId: entry.originReplicaId,
          originSeq: entry.originSeq,
          existingEntryId: String(existing.entry_id),
          conflictingEntryId: entry.entryId,
        },
        String(wallNowMs),
      );
    } else if (existing === undefined) {
      db.prepare(
        "INSERT OR IGNORE INTO origin_seq_seen (origin_member_id, origin_replica_id, origin_seq, entry_id) VALUES (?, ?, ?, ?)",
      ).run(entry.originMemberId, entry.originReplicaId, entry.originSeq, entry.entryId);
    }

    if (entry.ns === MEMBER_NAMESPACE && entry.deleted === 0) {
      const parsed = parseMemberKey(entry.key);
      if (parsed !== null && parsed.kind === "replica") {
        const incomingReplica = decodeMemberReplicaValue(entry.value);
        const existingRow = db
          .prepare("SELECT value FROM entries WHERE ns = ? AND key = ? AND deleted = 0")
          .get(entry.ns, entry.key);
        const existingReplica =
          existingRow !== undefined && existingRow.value instanceof Uint8Array
            ? decodeMemberReplicaValue(existingRow.value)
            : null;
        if (
          incomingReplica !== null &&
          existingReplica !== null &&
          incomingReplica.succeeds !== null &&
          incomingReplica.succeeds === existingReplica.succeeds &&
          incomingReplica.replicaId !== existingReplica.replicaId
        ) {
          duplicateDetected = true;
          recordAttentionSync(
            `double_succession:${parsed.memberId}:${incomingReplica.succeeds}`,
            entry.ns,
            entry.key,
            "duplicate_replica",
            {
              reason: "double_succession",
              memberId: parsed.memberId,
              parentReplicaId: incomingReplica.succeeds,
              replicaIds: [existingReplica.replicaId, incomingReplica.replicaId].sort(compareLex),
            },
            String(wallNowMs),
          );
        }
      }
    }

    return duplicateDetected;
  };

  const mergeValidatedEntryInTxSync = (
    entry: SignedLedgerEntry,
    profile: ProfileStateRow,
    options: MergeEntryOptions,
    excludedOrigins: ReadonlySet<ProfileMemberId>,
  ): MergeEntryOutcome => {
    const duplicateReplicaDetected = checkAndRecordDuplicateReplicaSync(entry, options.wallNowMs);
    const existing = readEntrySync(entry.ns, entry.key, profile.profileId);

    if (existing !== null && existing.entryId === entry.entryId) {
      return { outcome: "duplicate", entry: existing };
    }

    const toleranceMs = options.toleranceMs ?? PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS;
    const nextHlc = observeRemoteHlc({
      localWall: profile.hlcWall,
      localCnt: profile.hlcCnt,
      wallNowMs: options.wallNowMs,
      remoteHlc: { hlcWall: entry.hlcWall, hlcCnt: entry.hlcCnt },
      toleranceMs,
    });

    // Write-once member admit/removed edges resolve deterministically by lowest entryId (arrival-order independent).
    if (entry.ns === MEMBER_NAMESPACE && existing !== null) {
      const parsed = parseMemberKey(entry.key);
      if (parsed !== null && (parsed.kind === "admit" || parsed.kind === "removed")) {
        let sameCanonical = false;
        if (parsed.kind === "admit") {
          const incomingAdmit = decodeMemberAdmitValue(entry.value);
          const existingAdmit = decodeMemberAdmitValue(existing.value);
          sameCanonical =
            incomingAdmit !== null &&
            existingAdmit !== null &&
            admitCanonicalMatches(incomingAdmit, existingAdmit);
        } else {
          const incomingRemoved = decodeMemberRemovedValue(entry.value);
          const existingRemoved = decodeMemberRemovedValue(existing.value);
          sameCanonical =
            incomingRemoved !== null &&
            existingRemoved !== null &&
            removedCanonicalMatches(incomingRemoved, existingRemoved);
        }
        const equivocationDetected = !sameCanonical;
        if (equivocationDetected) {
          recordAttentionSync(
            `member_edge_equivocation:${entry.key}`,
            entry.ns,
            entry.key,
            "duplicate_replica",
            {
              reason: "member_edge_equivocation",
              originMemberId: entry.originMemberId,
              key: entry.key,
              existingEntryId: existing.entryId,
              conflictingEntryId: entry.entryId,
            },
            String(options.wallNowMs),
          );
        }
        const mergedDuplicateFlag = duplicateReplicaDetected || equivocationDetected;
        if (compareLex(entry.entryId, existing.entryId) >= 0) {
          db.prepare("UPDATE profile SET hlc_wall = ?, hlc_cnt = ? WHERE id = 1").run(
            nextHlc.hlcWall,
            nextHlc.hlcCnt,
          );
          return {
            outcome: "lost",
            winner: existing,
            loser: entry,
            duplicateReplicaDetected: mergedDuplicateFlag,
          };
        }
        const feedSeq = profile.nextFeedSeq;
        upsertEntryRowSync(entry, feedSeq);
        db.prepare(
          "UPDATE profile SET next_feed_seq = ?, hlc_wall = ?, hlc_cnt = ? WHERE id = 1",
        ).run(feedSeq + 1, nextHlc.hlcWall, nextHlc.hlcCnt);
        return {
          outcome: "applied",
          entry: { ...entry, feedSeq },
          replaced: existing,
          duplicateReplicaDetected: mergedDuplicateFlag,
        };
      }
    }

    // Active member entries (including re-authored winners) always beat removed/excluded origins regardless of lexical ID order.
    const existingOwnedByExcluded =
      existing !== null &&
      entry.ns !== MEMBER_NAMESPACE &&
      excludedOrigins.has(existing.originMemberId);

    if (existing !== null && !existingOwnedByExcluded && compareEntries(entry, existing) <= 0) {
      // Preserve healthy edits arriving under a future_clock winner so withdrawal restores them.
      if (
        isFutureClockEntry(existing, options.wallNowMs, toleranceMs) &&
        !isFutureClockEntry(entry, options.wallNowMs, toleranceMs)
      ) {
        const prevFallback = readFallbackEntrySync(entry.ns, entry.key, profile.profileId);
        if (prevFallback === null || compareEntries(entry, prevFallback) > 0) {
          const feedSeq = profile.nextFeedSeq;
          upsertFallbackEntryRowSync(entry, feedSeq);
          db.prepare(
            "UPDATE profile SET next_feed_seq = ?, hlc_wall = ?, hlc_cnt = ? WHERE id = 1",
          ).run(feedSeq + 1, nextHlc.hlcWall, nextHlc.hlcCnt);
        } else {
          db.prepare("UPDATE profile SET hlc_wall = ?, hlc_cnt = ? WHERE id = 1").run(
            nextHlc.hlcWall,
            nextHlc.hlcCnt,
          );
        }
      } else {
        db.prepare("UPDATE profile SET hlc_wall = ?, hlc_cnt = ? WHERE id = 1").run(
          nextHlc.hlcWall,
          nextHlc.hlcCnt,
        );
      }
      return {
        outcome: "lost",
        winner: existing,
        loser: entry,
        duplicateReplicaDetected,
      };
    }

    const feedSeq = profile.nextFeedSeq;
    // If a future_clock entry overwrites a healthy entry, preserve the healthy entry as fallback.
    if (
      existing !== null &&
      !existingOwnedByExcluded &&
      isFutureClockEntry(entry, options.wallNowMs, toleranceMs) &&
      !isFutureClockEntry(existing, options.wallNowMs, toleranceMs)
    ) {
      const prevFallback = readFallbackEntrySync(entry.ns, entry.key, profile.profileId);
      if (prevFallback === null || compareEntries(existing, prevFallback) > 0) {
        upsertFallbackEntryRowSync(existing, existing.feedSeq ?? feedSeq);
      }
    } else if (!isFutureClockEntry(entry, options.wallNowMs, toleranceMs)) {
      db.prepare("DELETE FROM future_fallback_entries WHERE ns = ? AND key = ?").run(
        entry.ns,
        entry.key,
      );
    }
    upsertEntryRowSync(entry, feedSeq);
    db.prepare("UPDATE profile SET next_feed_seq = ?, hlc_wall = ?, hlc_cnt = ? WHERE id = 1").run(
      feedSeq + 1,
      nextHlc.hlcWall,
      nextHlc.hlcCnt,
    );

    return {
      outcome: "applied",
      entry: { ...entry, feedSeq },
      replaced: existing,
      duplicateReplicaDetected,
    };
  };

  const authorOneInTxSync = (
    item: AuthorBatchItem,
    profile: ProfileStateRow,
    wallNowMs: number,
    signPrivDer: Uint8Array,
    bypassMinProtocolCheck: boolean,
    cachedRosterState?: RosterStateSnapshot,
  ): {
    readonly entry: SignedLedgerEntry;
    readonly nextProfile: ProfileStateRow;
    readonly mutated: boolean;
  } => {
    if (!bypassMinProtocolCheck && profile.minProtocol > profile.protocol) {
      throw new ProfileProtocolTooOldError({
        localProtocol: profile.protocol,
        minProtocol: profile.minProtocol,
      });
    }
    const deleted = item.deleted ?? 0;
    const schemaVer = item.schemaVer ?? 1;
    if (deleted < 0 || deleted > 2 || (deleted === 2 && item.ns !== "memory")) {
      throw new InvalidEnvelopeError({
        reason: "invalid_deleted_flag",
        detail: `Deleted flag ${deleted} is invalid for namespace ${item.ns}.`,
      });
    }
    if (deleted > 0 && item.value !== null) {
      throw new InvalidEnvelopeError({
        reason: "tombstone_has_value",
        detail: "Tombstone entries must have null value.",
      });
    }
    if (item.incrementPurgeGen && item.ns !== "memory") {
      throw new InvalidEnvelopeError({
        reason: "invalid_purge_gen",
        detail: "Only the memory namespace may increment purgeGen.",
      });
    }
    const normalizedBlobs = normalizeBlobHashes(item.blobHashes ?? []);
    if (normalizedBlobs === null) {
      throw new InvalidEnvelopeError({
        reason: "invalid_blob_hashes",
        detail: "All blob hashes must be 64-char lowercase SHA-256 hex strings.",
      });
    }

    const existing = readEntrySync(item.ns, item.key, profile.profileId);
    if (existing !== null && isUnsupportedSchemaVersion(item.ns, existing.schemaVer)) {
      throw new SchemaVersionReadOnlyError({
        ns: item.ns,
        key: item.key,
        entrySchemaVer: existing.schemaVer,
        maxSupportedSchemaVer: KNOWN_MAX_SCHEMA_VER[item.ns as KnownProfileNamespace],
      });
    }

    let purgeGen = 0;
    if (item.ns === "memory") {
      const basePurgeGen = existing?.purgeGen ?? 0;
      purgeGen = item.incrementPurgeGen || deleted === 2 ? basePurgeGen + 1 : basePurgeGen;
    }

    const valueBytes = deleted > 0 ? null : item.value;
    if (item.ns === "member-digest" && item.key !== profile.memberId) {
      throw new InvalidEnvelopeError({
        reason: "invalid_member_entry",
        detail: "member-digest entry key must match the local memberId.",
      });
    }
    if (
      item.ns === "instructions" &&
      item.key.startsWith("machine/") &&
      item.key !== `machine/${profile.memberId}`
    ) {
      throw new InvalidEnvelopeError({
        reason: "invalid_member_entry",
        detail: "instructions/machine/* entry key must match the local memberId.",
      });
    }
    const rosterState = cachedRosterState ?? readRosterStateSync(profile);

    // Idempotent local no-op for write-once member admit/removed edges matching canonical fields.
    if (item.ns === MEMBER_NAMESPACE) {
      const parsed = parseMemberKey(item.key);
      if (parsed === null) {
        throw new InvalidEnvelopeError({
          reason: "invalid_member_entry",
          detail: "Unrecognized member key shape.",
        });
      }
      if (existing !== null && parsed.kind === "admit") {
        const incomingAdmit = decodeMemberAdmitValue(valueBytes);
        const existingAdmit = decodeMemberAdmitValue(existing.value);
        if (
          deleted === 0 &&
          incomingAdmit !== null &&
          existingAdmit !== null &&
          admitCanonicalMatches(incomingAdmit, existingAdmit)
        ) {
          return { entry: existing, nextProfile: profile, mutated: false };
        }
        throw new InvalidEnvelopeError({
          reason: "invalid_member_entry",
          detail:
            "Member admit edge is write-once and cannot be overwritten with different identity.",
        });
      }
      if (existing !== null && parsed.kind === "removed") {
        const incomingRemoved = decodeMemberRemovedValue(valueBytes);
        const existingRemoved = decodeMemberRemovedValue(existing.value);
        if (
          deleted === 0 &&
          incomingRemoved !== null &&
          existingRemoved !== null &&
          removedCanonicalMatches(incomingRemoved, existingRemoved)
        ) {
          return { entry: existing, nextProfile: profile, mutated: false };
        }
        throw new InvalidEnvelopeError({
          reason: "invalid_member_entry",
          detail:
            "Member removal edge is write-once and cannot be overwritten with different content.",
        });
      }
      const isFounderBootstrapSelfAdmit =
        !rosterState.hasRoster &&
        profile.memberId === profile.founderMemberId &&
        parsed.kind === "admit" &&
        parsed.memberId === profile.founderMemberId &&
        parsed.admitter === profile.founderMemberId;
      if (
        rosterState.hasRoster &&
        !isFounderBootstrapSelfAdmit &&
        !rosterState.roster.activeMembers.has(profile.memberId)
      ) {
        throw new InvalidEnvelopeError({
          reason: "inactive_member",
          detail: `Member ${profile.memberId} is not active in the profile roster.`,
        });
      }
    }

    // Enforce absent-only writes atomically inside the transaction so concurrent inbound merges
    // cannot race between a caller's pre-check and authorBatch.
    if (item.absentOnly === true && existing !== null) {
      return { entry: existing, nextProfile: profile, mutated: false };
    }

    // Skip minting a fresh HLC when re-saving identical content so restarts never clobber remote edits.
    if (
      item.ns !== MEMBER_NAMESPACE &&
      item.forceNewHlc !== true &&
      item.incrementPurgeGen !== true &&
      existing !== null
    ) {
      const excluded = buildExcludedOriginsSync(rosterState);
      if (
        existing.deleted === deleted &&
        existing.schemaVer === schemaVer &&
        existing.purgeGen === purgeGen &&
        bytesEqual(existing.value, valueBytes) &&
        stringArraysEqual(existing.blobHashes, normalizedBlobs) &&
        !isFutureClockEntry(existing, wallNowMs) &&
        !excluded.has(existing.originMemberId) &&
        !isWithdrawnSync(existing.originMemberId, existing.originReplicaId, existing.originSeq)
      ) {
        return { entry: existing, nextProfile: profile, mutated: false };
      }
    }

    const nextHlc = advanceHlcForWrite({
      localWall: profile.hlcWall,
      localCnt: profile.hlcCnt,
      wallNowMs,
      prevEntryHlc:
        existing !== null ? { hlcWall: existing.hlcWall, hlcCnt: existing.hlcCnt } : null,
    });

    const originSeq = profile.nextOriginSeq;
    const feedSeq = profile.nextFeedSeq;
    const contentHash = computeContentHash(valueBytes, deleted);

    const signInput = {
      envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
      profileId: profile.profileId,
      ns: item.ns,
      key: item.key,
      purgeGen,
      hlcWall: nextHlc.hlcWall,
      hlcCnt: nextHlc.hlcCnt,
      originMemberId: profile.memberId,
      originReplicaId: profile.replicaId,
      originSeq,
      schemaVer,
      deleted,
      contentHash,
      blobHashes: normalizedBlobs,
    };

    const { entryId, sig } = signEntry(signInput, signPrivDer);
    const signed: SignedLedgerEntry = {
      ...signInput,
      value: valueBytes,
      entryId,
      sig,
      feedSeq,
    };

    if (item.ns === MEMBER_NAMESPACE) {
      const memberCheck = validateMemberEntry(signed);
      if (!memberCheck.ok) {
        throw new InvalidEnvelopeError({
          reason: "invalid_member_entry",
          detail: memberCheck.reason,
        });
      }
      if (memberCheck.parsedKey.kind === "admit") {
        const admitPayload = decodeMemberAdmitValue(signed.value);
        if (admitPayload !== null) {
          const canonicalConflict = findCanonicalAdmitConflictSync(
            memberCheck.parsedKey.memberId,
            memberCheck.parsedKey.admitter,
            profile,
            rosterState,
          );
          if (
            canonicalConflict !== null &&
            !admitIdentityMatches(admitPayload, canonicalConflict)
          ) {
            throw new InvalidEnvelopeError({
              reason: "member_identity_mismatch",
              detail: "Member admit identity conflicts with an existing founder-path admit edge.",
            });
          }
        }
        if (
          rosterState.hasRoster &&
          !rosterState.roster.activeMembers.has(memberCheck.parsedKey.memberId) &&
          rosterState.roster.activeMembers.size >= MAX_PROFILE_MEMBERS
        ) {
          throw new InvalidEnvelopeError({
            reason: "roster_limit_exceeded",
            detail: `Profile roster cannot exceed ${MAX_PROFILE_MEMBERS} active members.`,
          });
        }
        const admitCount = rosterState.admitCountByAdmitter.get(profile.memberId) ?? 0;
        if (admitCount >= MAX_ADMITS_PER_ADMITTER) {
          throw new InvalidEnvelopeError({
            reason: "admitter_limit_exceeded",
            detail: `Admitter ${profile.memberId} cannot exceed ${MAX_ADMITS_PER_ADMITTER} admit edges.`,
          });
        }
      }
    }

    // Keep future_clock winners in entries for digest convergence; store healthy edits in fallback.
    if (
      existing !== null &&
      isFutureClockEntry(existing, wallNowMs) &&
      compareEntries(signed, existing) <= 0
    ) {
      upsertFallbackEntryRowSync(signed, feedSeq);
    } else {
      upsertEntryRowSync(signed, feedSeq);
      db.prepare("DELETE FROM future_fallback_entries WHERE ns = ? AND key = ?").run(
        item.ns,
        item.key,
      );
    }
    db.prepare(
      "INSERT OR IGNORE INTO origin_seq_seen (origin_member_id, origin_replica_id, origin_seq, entry_id) VALUES (?, ?, ?, ?)",
    ).run(profile.memberId, profile.replicaId, originSeq, entryId);

    const updatedMinProtocol =
      item.ns === PROFILE_NAMESPACE && item.key === PROFILE_MIN_PROTOCOL_KEY
        ? recomputeMinProtocolInTxSync()
        : profile.minProtocol;

    const nextProfile: ProfileStateRow = {
      ...profile,
      nextOriginSeq: originSeq + 1,
      nextFeedSeq: feedSeq + 1,
      hlcWall: nextHlc.hlcWall,
      hlcCnt: nextHlc.hlcCnt,
      minProtocol: updatedMinProtocol,
    };
    db.prepare(
      "UPDATE profile SET next_origin_seq = ?, next_feed_seq = ?, hlc_wall = ?, hlc_cnt = ? WHERE id = 1",
    ).run(
      nextProfile.nextOriginSeq,
      nextProfile.nextFeedSeq,
      nextProfile.hlcWall,
      nextProfile.hlcCnt,
    );

    return { entry: signed, nextProfile, mutated: true };
  };

  const wrapLedgerError =
    (operation: string) =>
    (cause: unknown): ProfileLedgerError =>
      new ProfileLedgerError({
        operation,
        detail: `SQLite failure during ${operation}.`,
        cause,
      });

  const wrapWriteError =
    (operation: string) =>
    (cause: unknown): ProfileLedgerWriteError => {
      if (isProfileLedgerWriteError(cause)) {
        return cause;
      }
      return new ProfileLedgerError({
        operation,
        detail: `SQLite failure during ${operation}.`,
        cause,
      });
    };

  const getProfile = Effect.fn("ProfileSync.getProfile")(() =>
    Effect.try({
      try: () => readProfileSync(),
      catch: wrapLedgerError("getProfile"),
    }),
  );

  const initializeProfile = Effect.fn("ProfileSync.initializeProfile")(
    (input: {
      readonly profileId: ProfileId;
      readonly founderMemberId: ProfileMemberId;
      readonly memberId: ProfileMemberId;
      readonly replicaId: ProfileReplicaId;
      readonly wallNowMs: number;
      readonly protocol?: number;
    }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            const protocol = input.protocol ?? PROFILE_SYNC_PROTOCOL_VERSION;
            db.prepare(
              `INSERT INTO profile (
               id, profile_id, founder_member_id, member_id, replica_id,
               next_origin_seq, next_feed_seq, hlc_wall, hlc_cnt, protocol, min_protocol, clock_state
             ) VALUES (1, ?, ?, ?, ?, 1, 1, ?, 0, ?, 1, 'ok')
             ON CONFLICT(id) DO UPDATE SET
               profile_id = excluded.profile_id,
               founder_member_id = excluded.founder_member_id,
               member_id = excluded.member_id,
               replica_id = excluded.replica_id,
               next_origin_seq = excluded.next_origin_seq,
               next_feed_seq = excluded.next_feed_seq,
               hlc_wall = excluded.hlc_wall,
               hlc_cnt = excluded.hlc_cnt,
               protocol = excluded.protocol,
               min_protocol = excluded.min_protocol,
               clock_state = excluded.clock_state`,
            ).run(
              input.profileId,
              input.founderMemberId,
              input.memberId,
              input.replicaId,
              input.wallNowMs,
              protocol,
            );
            return readProfileSync()!;
          }),
        catch: wrapLedgerError("initializeProfile"),
      }),
  );

  const setClockState = Effect.fn("ProfileSync.setClockState")(
    (clockState: ProfileSyncClockState) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "setClockState" });
            }
            db.prepare("UPDATE profile SET clock_state = ? WHERE id = 1").run(clockState);
          }),
        catch: (cause) =>
          isProfileNotInitializedError(cause) ? cause : wrapLedgerError("setClockState")(cause),
      }),
  );

  const rotateLocalReplica = Effect.fn("ProfileSync.rotateLocalReplica")(
    (input: { readonly newReplicaId: ProfileReplicaId }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "rotateLocalReplica" });
            }
            db.prepare("UPDATE profile SET replica_id = ?, next_origin_seq = 1 WHERE id = 1").run(
              input.newReplicaId,
            );
            return readProfileSync()!;
          }),
        catch: (cause) =>
          isProfileNotInitializedError(cause)
            ? cause
            : wrapLedgerError("rotateLocalReplica")(cause),
      }),
  );

  const isBelowMinProtocol = Effect.fn("ProfileSync.isBelowMinProtocol")(() =>
    Effect.try({
      try: () => {
        const profile = readProfileSync();
        if (profile === null) return false;
        return profile.protocol < profile.minProtocol;
      },
      catch: wrapLedgerError("isBelowMinProtocol"),
    }),
  );

  const authorEntry = Effect.fn("ProfileSync.authorEntry")((input: AuthorEntryInput) =>
    Effect.try({
      try: () =>
        withTx("full", () => {
          const profile = readProfileSync();
          if (profile === null) {
            throw new ProfileNotInitializedError({ operation: "authorEntry" });
          }
          return authorOneInTxSync(
            input,
            profile,
            input.wallNowMs,
            input.signPrivDer,
            input.bypassMinProtocolCheck === true,
          ).entry;
        }),
      catch: wrapWriteError("authorEntry"),
    }),
  );

  const authorBatchDetailed = Effect.fn("ProfileSync.authorBatchDetailed")(
    (input: {
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly wallNowMs: number;
      readonly signPrivDer: Uint8Array;
      readonly bypassMinProtocolCheck?: boolean;
    }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            let profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "authorBatch" });
            }
            let rosterState = readRosterStateSync(profile);
            const authored: Array<{
              readonly entry: SignedLedgerEntry;
              readonly mutated: boolean;
            }> = [];
            for (const item of input.items) {
              const step = authorOneInTxSync(
                item,
                profile,
                input.wallNowMs,
                input.signPrivDer,
                input.bypassMinProtocolCheck === true,
                rosterState,
              );
              authored.push({ entry: step.entry, mutated: step.mutated });
              profile = step.nextProfile;
              if (step.mutated && item.ns === MEMBER_NAMESPACE) {
                rosterState = readRosterStateSync(profile);
              }
            }
            return authored;
          }),
        catch: wrapWriteError("authorBatch"),
      }),
  );

  const authorBatch = Effect.fn("ProfileSync.authorBatch")(
    (input: {
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly wallNowMs: number;
      readonly signPrivDer: Uint8Array;
      readonly bypassMinProtocolCheck?: boolean;
    }) => authorBatchDetailed(input).pipe(Effect.map((steps) => steps.map((step) => step.entry))),
  );

  const applyWithdrawalStateTransitionInTxSync = (
    withdrawal: SignedWithdrawal,
    mergeOptions: MergeEntryOptions,
    excludedOrigins: ReadonlySet<ProfileMemberId>,
    receivedAtMs: number,
  ): {
    readonly withdrawalFeedSeq: number;
    readonly withdrawnKeys: ReadonlyArray<{ readonly ns: string; readonly key: string }>;
    readonly appliedReplacements: ReadonlyArray<SignedLedgerEntry>;
  } => {
    const profile = readProfileSync()!;
    const withdrawalFeedSeq = profile.nextFeedSeq;
    db.prepare(
      `INSERT INTO withdrawals (
         withdraw_id, origin_member_id, origin_replica_id,
         seq_from, seq_to, raw_signed_json, received_at, feed_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      withdrawal.withdrawId,
      withdrawal.originMemberId,
      withdrawal.originReplicaId,
      withdrawal.seqFrom,
      withdrawal.seqTo,
      encodeWithdrawalJsonBytes(withdrawal),
      receivedAtMs,
      withdrawalFeedSeq,
    );
    db.prepare("UPDATE profile SET next_feed_seq = ? WHERE id = 1").run(withdrawalFeedSeq + 1);

    const doomedRows = db
      .prepare(
        `SELECT ns, key FROM entries
         WHERE ns != ? AND origin_member_id = ? AND origin_replica_id = ? AND origin_seq BETWEEN ? AND ?
         ORDER BY ns ASC, key ASC`,
      )
      .all(
        MEMBER_NAMESPACE,
        withdrawal.originMemberId,
        withdrawal.originReplicaId,
        withdrawal.seqFrom,
        withdrawal.seqTo,
      );
    const withdrawnKeys = doomedRows.map((row) => ({
      ns: String(row.ns),
      key: String(row.key),
    }));
    db.prepare(
      "DELETE FROM entries WHERE ns != ? AND origin_member_id = ? AND origin_replica_id = ? AND origin_seq BETWEEN ? AND ?",
    ).run(
      MEMBER_NAMESPACE,
      withdrawal.originMemberId,
      withdrawal.originReplicaId,
      withdrawal.seqFrom,
      withdrawal.seqTo,
    );
    db.prepare(
      "DELETE FROM future_fallback_entries WHERE ns != ? AND origin_member_id = ? AND origin_replica_id = ? AND origin_seq BETWEEN ? AND ?",
    ).run(
      MEMBER_NAMESPACE,
      withdrawal.originMemberId,
      withdrawal.originReplicaId,
      withdrawal.seqFrom,
      withdrawal.seqTo,
    );

    // Restore healthy fallbacks saved under withdrawn future_clock winners before merging replacements.
    for (const { ns, key } of withdrawnKeys) {
      const fallback = readFallbackEntrySync(ns, key, profile.profileId);
      if (fallback !== null) {
        const fallbackInvalid =
          (ns !== MEMBER_NAMESPACE && excludedOrigins.has(fallback.originMemberId)) ||
          isWithdrawnSync(fallback.originMemberId, fallback.originReplicaId, fallback.originSeq);
        db.prepare("DELETE FROM future_fallback_entries WHERE ns = ? AND key = ?").run(ns, key);
        if (!fallbackInvalid) {
          const currentProfile = readProfileSync()!;
          const restoredFeedSeq = currentProfile.nextFeedSeq;
          upsertEntryRowSync(fallback, restoredFeedSeq);
          db.prepare("UPDATE profile SET next_feed_seq = ? WHERE id = 1").run(restoredFeedSeq + 1);
        }
      }
    }

    const appliedReplacements: Array<SignedLedgerEntry> = [];
    for (const replacement of withdrawal.replacements) {
      const currentProfile = readProfileSync()!;
      const outcome = mergeValidatedEntryInTxSync(
        replacement,
        currentProfile,
        mergeOptions,
        excludedOrigins,
      );
      if (outcome.outcome === "applied") {
        appliedReplacements.push(outcome.entry);
      }
    }

    recomputeMinProtocolInTxSync();

    return { withdrawalFeedSeq, withdrawnKeys, appliedReplacements };
  };

  const mergeEntry = Effect.fn("ProfileSync.mergeEntry")(
    (entry: SignedLedgerEntry, options: MergeEntryOptions) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "mergeEntry" });
            }
            const rosterState = readRosterStateSync(profile);
            const excludedOrigins = buildExcludedOriginsSync(rosterState, options.removedMembers);
            if (entry.ns !== MEMBER_NAMESPACE && excludedOrigins.has(entry.originMemberId)) {
              return { outcome: "ignored_removed_origin" } satisfies MergeEntryOutcome;
            }
            if (
              entry.ns !== MEMBER_NAMESPACE &&
              isWithdrawnSync(entry.originMemberId, entry.originReplicaId, entry.originSeq)
            ) {
              return { outcome: "ignored_withdrawn" } satisfies MergeEntryOutcome;
            }
            const validationError = validateIncomingEntrySync(
              entry,
              profile,
              rosterState,
              options.resolveSignPubKey,
            );
            if (validationError !== null) {
              throw validationError;
            }
            return mergeValidatedEntryInTxSync(entry, profile, options, excludedOrigins);
          }),
        catch: wrapWriteError("mergeEntry"),
      }),
  );

  const mergeBatch = Effect.fn("ProfileSync.mergeBatch")(
    (entries: ReadonlyArray<SignedLedgerEntry>, options: MergeEntryOptions) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const initialProfile = readProfileSync();
            if (initialProfile === null) {
              throw new ProfileNotInitializedError({ operation: "mergeBatch" });
            }
            const outcomes: Array<MergeEntryOutcome | undefined> = new Array(entries.length);
            let rosterState = readRosterStateSync(initialProfile);
            let excludedOrigins = buildExcludedOriginsSync(rosterState, options.removedMembers);
            let pending: Array<number> = entries.map((_, idx) => idx);
            let progress = true;

            while (progress && pending.length > 0) {
              progress = false;
              const deferred: Array<number> = [];
              for (const idx of pending) {
                const entry = entries[idx]!;
                const currentProfile = readProfileSync()!;
                if (entry.ns !== MEMBER_NAMESPACE && excludedOrigins.has(entry.originMemberId)) {
                  outcomes[idx] = { outcome: "ignored_removed_origin" };
                  continue;
                }
                if (
                  entry.ns !== MEMBER_NAMESPACE &&
                  isWithdrawnSync(entry.originMemberId, entry.originReplicaId, entry.originSeq)
                ) {
                  outcomes[idx] = { outcome: "ignored_withdrawn" };
                  continue;
                }
                const validationError = validateIncomingEntrySync(
                  entry,
                  currentProfile,
                  rosterState,
                  options.resolveSignPubKey,
                );
                if (validationError !== null) {
                  if (validationError.reason === "unknown_origin") {
                    deferred.push(idx);
                  } else {
                    outcomes[idx] = {
                      outcome: "invalid",
                      entry,
                      reason: validationError.reason,
                      detail: validationError.detail,
                    };
                  }
                  continue;
                }
                const merged = mergeValidatedEntryInTxSync(
                  entry,
                  currentProfile,
                  options,
                  excludedOrigins,
                );
                outcomes[idx] = merged;
                if (merged.outcome === "applied") {
                  progress = true;
                  if (entry.ns === MEMBER_NAMESPACE) {
                    rosterState = readRosterStateSync(currentProfile);
                    excludedOrigins = buildExcludedOriginsSync(rosterState, options.removedMembers);
                  }
                }
              }
              pending = deferred;
            }

            for (const idx of pending) {
              const entry = entries[idx]!;
              outcomes[idx] = {
                outcome: "invalid",
                entry,
                reason: "unknown_origin",
                detail: `No active signing public key found for member ${entry.originMemberId}.`,
              };
            }

            return outcomes as ReadonlyArray<MergeEntryOutcome>;
          }),
        catch: wrapWriteError("mergeBatch"),
      }),
  );

  const authorWithdrawWithReplacements = Effect.fn("ProfileSync.authorWithdrawWithReplacements")(
    (input: {
      readonly seqFrom: number;
      readonly seqTo: number;
      readonly wallNowMs: number;
      readonly measuredSkewMs: number;
      readonly signPrivDer: Uint8Array;
    }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "authorWithdrawWithReplacements" });
            }
            if (
              !Number.isSafeInteger(input.seqFrom) ||
              !Number.isSafeInteger(input.seqTo) ||
              input.seqFrom < 1 ||
              input.seqTo < input.seqFrom
            ) {
              throw new InvalidEnvelopeError({
                reason: "invalid_withdraw_range",
                detail: "Withdrawal seqFrom..seqTo range is invalid.",
              });
            }

            const rows = db
              .prepare(
                `SELECT * FROM entries
                 WHERE ns != ? AND origin_member_id = ? AND origin_replica_id = ? AND origin_seq BETWEEN ? AND ?
                 ORDER BY ns ASC, key ASC`,
              )
              .all(
                MEMBER_NAMESPACE,
                profile.memberId,
                profile.replicaId,
                input.seqFrom,
                input.seqTo,
              );

            let nextOriginSeq = profile.nextOriginSeq;
            const replacements: Array<SignedLedgerEntry> = [];
            for (const row of rows) {
              const original = decodeEntryRow(row, profile.profileId);
              const repairedWall = computeRepairedHlcWall({
                wallNowMs: input.wallNowMs,
                origHlcWall: original.hlcWall,
                measuredSkewMs: input.measuredSkewMs,
              });
              const originSeq = nextOriginSeq;
              nextOriginSeq += 1;
              const signInput = {
                envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
                profileId: profile.profileId,
                ns: original.ns,
                key: original.key,
                purgeGen: original.purgeGen,
                hlcWall: repairedWall,
                hlcCnt: original.hlcCnt,
                originMemberId: profile.memberId,
                originReplicaId: profile.replicaId,
                originSeq,
                schemaVer: original.schemaVer,
                deleted: original.deleted,
                contentHash: original.contentHash,
                blobHashes: original.blobHashes,
              };
              const { entryId, sig } = signEntry(signInput, input.signPrivDer);
              replacements.push({
                ...signInput,
                value: original.value,
                entryId,
                sig,
              });
            }

            const { withdrawId, sig } = signWithdraw(
              {
                profileId: profile.profileId,
                originMemberId: profile.memberId,
                originReplicaId: profile.replicaId,
                seqFrom: input.seqFrom,
                seqTo: input.seqTo,
                replacementEntryIds: replacements.map((item) => item.entryId),
              },
              input.signPrivDer,
            );

            // Reset local HLC down to repaired wallNowMs before executing the shared withdrawal transition.
            const nextHlcWall = Math.min(profile.hlcWall, input.wallNowMs);
            const nextHlcCnt = nextHlcWall === profile.hlcWall ? profile.hlcCnt : 0;
            db.prepare(
              "UPDATE profile SET next_origin_seq = ?, hlc_wall = ?, hlc_cnt = ?, clock_state = 'ok' WHERE id = 1",
            ).run(nextOriginSeq, nextHlcWall, nextHlcCnt);

            const signedWithdrawal: SignedWithdrawal = {
              withdrawId,
              profileId: profile.profileId,
              originMemberId: profile.memberId,
              originReplicaId: profile.replicaId,
              seqFrom: input.seqFrom,
              seqTo: input.seqTo,
              replacements,
              sig,
            };

            const rosterState = readRosterStateSync(profile);
            const excludedOrigins = buildExcludedOriginsSync(rosterState);
            const applied = applyWithdrawalStateTransitionInTxSync(
              signedWithdrawal,
              { wallNowMs: input.wallNowMs },
              excludedOrigins,
              input.wallNowMs,
            );

            return {
              ...signedWithdrawal,
              feedSeq: applied.withdrawalFeedSeq,
            };
          }),
        catch: wrapWriteError("authorWithdrawWithReplacements"),
      }),
  );

  const applyWithdrawWithReplacements = Effect.fn("ProfileSync.applyWithdrawWithReplacements")(
    (withdrawal: SignedWithdrawal, options: MergeEntryOptions) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "applyWithdrawWithReplacements" });
            }
            const rosterState = readRosterStateSync(profile);
            const excludedOrigins = buildExcludedOriginsSync(rosterState, options.removedMembers);
            if (excludedOrigins.has(withdrawal.originMemberId)) {
              return {
                applied: false,
                alreadyApplied: false,
                ignoredRemovedOrigin: true,
                withdrawnKeys: [],
                appliedReplacements: [],
              } satisfies ApplyWithdrawalResult;
            }
            if (withdrawal.profileId !== profile.profileId) {
              throw new InvalidEnvelopeError({
                reason: "profile_id_mismatch",
                detail: "Withdrawal profileId does not match local profile.",
              });
            }
            if (
              !Number.isSafeInteger(withdrawal.seqFrom) ||
              !Number.isSafeInteger(withdrawal.seqTo) ||
              withdrawal.seqFrom < 1 ||
              withdrawal.seqTo < withdrawal.seqFrom
            ) {
              throw new InvalidEnvelopeError({
                reason: "invalid_withdraw_range",
                detail: "Withdrawal seqFrom..seqTo range is invalid.",
              });
            }
            // Withdrawals and origin_seq_seen are strictly member-scoped by (origin_member_id, origin_replica_id),
            // so a member reusing another member's replicaId cannot delete or DoS the other member's entries.
            const signPubKey = resolvePubKeyFromLedgerSync(
              withdrawal.originMemberId,
              rosterState,
              options.resolveSignPubKey,
            );
            if (signPubKey === null) {
              throw new InvalidEnvelopeError({
                reason: "unknown_origin",
                detail: `No signing public key found for withdrawal origin ${withdrawal.originMemberId}.`,
              });
            }
            const withdrawValid = verifyWithdraw(
              {
                profileId: withdrawal.profileId,
                originMemberId: withdrawal.originMemberId,
                originReplicaId: withdrawal.originReplicaId,
                seqFrom: withdrawal.seqFrom,
                seqTo: withdrawal.seqTo,
                replacementEntryIds: withdrawal.replacements.map((item) => item.entryId),
              },
              withdrawal.sig,
              signPubKey,
              withdrawal.withdrawId,
            );
            if (!withdrawValid) {
              throw new InvalidEnvelopeError({
                reason: "invalid_signature",
                detail: "Withdrawal Ed25519 signature verification failed.",
              });
            }

            for (const replacement of withdrawal.replacements) {
              if (replacement.ns === MEMBER_NAMESPACE) {
                throw new InvalidEnvelopeError({
                  reason: "member_withdrawal_forbidden",
                  detail: "Member namespace entries cannot be withdrawn or replaced.",
                });
              }
              if (replacement.originMemberId !== withdrawal.originMemberId) {
                throw new InvalidEnvelopeError({
                  reason: "replacement_origin_mismatch",
                  detail: "Withdrawal replacement originMemberId must match withdrawal origin.",
                });
              }
              if (
                replacement.originReplicaId === withdrawal.originReplicaId &&
                replacement.originSeq >= withdrawal.seqFrom &&
                replacement.originSeq <= withdrawal.seqTo
              ) {
                throw new InvalidEnvelopeError({
                  reason: "replacement_in_withdrawn_range",
                  detail: "Replacement originSeq cannot lie inside its own withdrawn range.",
                });
              }
              const err = validateIncomingEntrySync(
                replacement,
                profile,
                rosterState,
                options.resolveSignPubKey,
              );
              if (err !== null) {
                throw err;
              }
            }

            const existingWithdrawal = db
              .prepare("SELECT 1 AS hit FROM withdrawals WHERE withdraw_id = ?")
              .get(withdrawal.withdrawId);
            if (existingWithdrawal !== undefined) {
              return {
                applied: false,
                alreadyApplied: true,
                ignoredRemovedOrigin: false,
                withdrawnKeys: [],
                appliedReplacements: [],
              } satisfies ApplyWithdrawalResult;
            }

            const result = applyWithdrawalStateTransitionInTxSync(
              withdrawal,
              options,
              excludedOrigins,
              options.wallNowMs,
            );

            return {
              applied: true,
              alreadyApplied: false,
              ignoredRemovedOrigin: false,
              withdrawnKeys: result.withdrawnKeys,
              appliedReplacements: result.appliedReplacements,
            } satisfies ApplyWithdrawalResult;
          }),
        catch: wrapWriteError("applyWithdrawWithReplacements"),
      }),
  );

  const CLASS_B_REAUTHOR_GUARD_NAMESPACES: ReadonlySet<string> = new Set([
    "settings-exec",
    "provider-exec",
    "repo-exec",
    "mcp",
    "plugin",
    "skill",
    "workflow",
    "text-generator",
    "usage-source",
    "source-control-exec",
    "device-host",
    "theme-css",
    "relay",
    "issue-tracker-account",
  ]);

  const reauthorEntriesOfInTxSync = (
    targetMemberId: ProfileMemberId,
    profile: ProfileStateRow,
    signPrivDer: Uint8Array,
    approvedClassBEntryIds?: ReadonlyMap<string, string>,
  ): {
    readonly reauthored: ReadonlyArray<SignedLedgerEntry>;
    readonly nextProfile: ProfileStateRow;
  } => {
    // Preserve exact (purgeGen, hlcWall, hlcCnt) including tombstones so partitioned peers cannot clobber newer edits.
    // Skip ephemeral single-writer member-digest and instructions/machine/* rows so Step 4 purges them cleanly.
    const rows = db
      .prepare(
        `SELECT * FROM entries
         WHERE ns != ?
           AND ns != 'credential'
           AND ns != 'member-digest'
           AND NOT (ns = 'instructions' AND key LIKE 'machine/%')
           AND origin_member_id = ?
         ORDER BY ns ASC, key ASC`,
      )
      .all(MEMBER_NAMESPACE, targetMemberId);

    let nextOriginSeq = profile.nextOriginSeq;
    let nextFeedSeq = profile.nextFeedSeq;
    const reauthored: Array<SignedLedgerEntry> = [];

    for (const row of rows) {
      const original = decodeEntryRow(row, profile.profileId);
      const compositeKey = `${original.ns}/${original.key}`;
      // Strict allowlist: never launder a live unapproved (or TOCTOU-mutated) Class B entry under
      // the remover's signing key.
      if (original.deleted === 0 && CLASS_B_REAUTHOR_GUARD_NAMESPACES.has(original.ns)) {
        if (approvedClassBEntryIds !== undefined) {
          if (approvedClassBEntryIds.get(compositeKey) !== original.entryId) {
            continue;
          }
        } else {
          const approvedRow = db
            .prepare("SELECT snapshot FROM approvals WHERE ns = ? AND key = ? LIMIT 1")
            .get(original.ns, original.key) as { readonly snapshot?: unknown } | undefined;
          const matchesSnapshot =
            approvedRow !== undefined &&
            approvedRow.snapshot instanceof Uint8Array &&
            original.value !== null &&
            Buffer.compare(Buffer.from(approvedRow.snapshot), Buffer.from(original.value)) === 0;
          if (!matchesSnapshot) {
            continue;
          }
        }
      }
      const originSeq = nextOriginSeq;
      const feedSeq = nextFeedSeq;
      nextOriginSeq += 1;
      nextFeedSeq += 1;

      const signInput = {
        envelopeVer: PROFILE_SYNC_ENVELOPE_VERSION,
        profileId: profile.profileId,
        ns: original.ns,
        key: original.key,
        purgeGen: original.purgeGen,
        hlcWall: original.hlcWall,
        hlcCnt: original.hlcCnt,
        originMemberId: profile.memberId,
        originReplicaId: profile.replicaId,
        originSeq,
        schemaVer: original.schemaVer,
        deleted: original.deleted,
        contentHash: original.contentHash,
        blobHashes: original.blobHashes,
      };
      const { entryId, sig } = signEntry(signInput, signPrivDer);
      const signed: SignedLedgerEntry = {
        ...signInput,
        value: original.value,
        entryId,
        sig,
        feedSeq,
      };

      upsertEntryRowSync(signed, feedSeq);
      db.prepare(
        "INSERT OR IGNORE INTO origin_seq_seen (origin_member_id, origin_replica_id, origin_seq, entry_id) VALUES (?, ?, ?, ?)",
      ).run(profile.memberId, profile.replicaId, originSeq, entryId);
      reauthored.push(signed);
    }

    db.prepare("UPDATE profile SET next_origin_seq = ?, next_feed_seq = ? WHERE id = 1").run(
      nextOriginSeq,
      nextFeedSeq,
    );

    return {
      reauthored,
      nextProfile: {
        ...profile,
        nextOriginSeq,
        nextFeedSeq,
      },
    };
  };

  const reauthorEntriesOf = Effect.fn("ProfileSync.reauthorEntriesOf")(
    (input: { readonly targetMemberId: ProfileMemberId; readonly signPrivDer: Uint8Array }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "reauthorEntriesOf" });
            }
            return reauthorEntriesOfInTxSync(input.targetMemberId, profile, input.signPrivDer)
              .reauthored;
          }),
        catch: (cause) =>
          isProfileNotInitializedError(cause) ? cause : wrapLedgerError("reauthorEntriesOf")(cause),
      }),
  );

  const purgeRemovedOriginEntries = Effect.fn("ProfileSync.purgeRemovedOriginEntries")(
    (removedMemberId: ProfileMemberId) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "purgeRemovedOriginEntries" });
            }
            const entryRes = db
              .prepare("DELETE FROM entries WHERE ns != ? AND origin_member_id = ?")
              .run(MEMBER_NAMESPACE, removedMemberId);
            db.prepare(
              "DELETE FROM future_fallback_entries WHERE ns != ? AND origin_member_id = ?",
            ).run(MEMBER_NAMESPACE, removedMemberId);
            const withdrawalRes = db
              .prepare("DELETE FROM withdrawals WHERE origin_member_id = ?")
              .run(removedMemberId);
            recomputeMinProtocolInTxSync();
            return {
              purgedEntries: Number(entryRes.changes),
              purgedWithdrawals: Number(withdrawalRes.changes),
            };
          }),
        catch: (cause) =>
          isProfileNotInitializedError(cause)
            ? cause
            : wrapLedgerError("purgeRemovedOriginEntries")(cause),
      }),
  );

  const removeMemberAtomic = Effect.fn("ProfileSync.removeMemberAtomic")(
    (input: {
      readonly targetMemberId: ProfileMemberId;
      readonly removerMemberId: ProfileMemberId;
      readonly keepAdmitted: ReadonlyArray<ProfileMemberId>;
      readonly keepAdmitItems: ReadonlyArray<AuthorBatchItem>;
      readonly approvedClassBEntryIds?: ReadonlyMap<string, string>;
      readonly reason?: string;
      readonly wallNowMs: number;
      readonly removedAt: IsoDateTime;
      readonly signPrivDer: Uint8Array;
    }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            let profile = readProfileSync();
            if (profile === null) {
              throw new ProfileNotInitializedError({ operation: "removeMemberAtomic" });
            }
            if (input.removerMemberId !== profile.memberId) {
              throw new InvalidEnvelopeError({
                reason: "invalid_member_entry",
                detail: "removeMemberAtomic removerMemberId must match local memberId.",
              });
            }
            let rosterState = readRosterStateSync(profile);
            const authoredEntries: Array<SignedLedgerEntry> = [];

            // 1. Author keepAdmit endorsements idempotently (canonical identity match skips re-authoring).
            for (const item of input.keepAdmitItems) {
              if (item.ns !== MEMBER_NAMESPACE) {
                throw new InvalidEnvelopeError({
                  reason: "invalid_member_entry",
                  detail: "keepAdmitItems must belong to the member namespace.",
                });
              }
              const step = authorOneInTxSync(
                item,
                profile,
                input.wallNowMs,
                input.signPrivDer,
                false,
                rosterState,
              );
              if (step.mutated) {
                authoredEntries.push(step.entry);
                profile = step.nextProfile;
                rosterState = readRosterStateSync(profile);
              }
            }

            // 2. Author the member/<target>/removed/<remover> edge idempotently.
            const removalStep = authorOneInTxSync(
              {
                ns: MEMBER_NAMESPACE,
                key: memberRemovedKey(input.targetMemberId, input.removerMemberId),
                value: encodeMemberRemovedValue({
                  removedBy: input.removerMemberId,
                  keepAdmitted: [...input.keepAdmitted],
                  ...(input.reason !== undefined ? { reason: input.reason } : {}),
                  removedAt: input.removedAt,
                }),
              },
              profile,
              input.wallNowMs,
              input.signPrivDer,
              false,
              rosterState,
            );
            if (removalStep.mutated) {
              authoredEntries.push(removalStep.entry);
              profile = removalStep.nextProfile;
            }

            // 3. Re-author target's winning non-member entries (including tombstones) preserving (purge_gen, hlc_wall, hlc_cnt).
            let reauthored: ReadonlyArray<SignedLedgerEntry> = [];
            if (input.targetMemberId !== input.removerMemberId) {
              const reauthorResult = reauthorEntriesOfInTxSync(
                input.targetMemberId,
                profile,
                input.signPrivDer,
                input.approvedClassBEntryIds,
              );
              reauthored = reauthorResult.reauthored;
              profile = reauthorResult.nextProfile;
            }

            // 4. Recompute roster and purge target + all unkeptChildren in the same transaction.
            const finalRosterState = readRosterStateSync(profile);
            const purgeTargets = new Set<ProfileMemberId>([input.targetMemberId]);
            for (const unkeptId of finalRosterState.roster.unkeptChildren) {
              purgeTargets.add(unkeptId);
            }
            let purgedEntries = 0;
            let purgedWithdrawals = 0;
            for (const memberToPurge of purgeTargets) {
              const entryRes = db
                .prepare("DELETE FROM entries WHERE ns != ? AND origin_member_id = ?")
                .run(MEMBER_NAMESPACE, memberToPurge);
              db.prepare(
                "DELETE FROM future_fallback_entries WHERE ns != ? AND origin_member_id = ?",
              ).run(MEMBER_NAMESPACE, memberToPurge);
              const withdrawalRes = db
                .prepare("DELETE FROM withdrawals WHERE origin_member_id = ?")
                .run(memberToPurge);
              purgedEntries += Number(entryRes.changes);
              purgedWithdrawals += Number(withdrawalRes.changes);
            }
            recomputeMinProtocolInTxSync();

            return {
              authoredEntries,
              reauthored,
              purgedEntries,
              purgedWithdrawals,
              unkeptChildren: [...finalRosterState.roster.unkeptChildren].sort(compareLex),
            };
          }),
        catch: (cause) => {
          if (
            isProfileNotInitializedError(cause) ||
            isInvalidEnvelopeError(cause) ||
            isProfileProtocolTooOldError(cause)
          ) {
            return cause;
          }
          return wrapLedgerError("removeMemberAtomic")(cause);
        },
      }),
  );

  const getEntry = Effect.fn("ProfileSync.getEntry")((ns: string, key: string) =>
    Effect.try({
      try: () => {
        const profile = readProfileSync();
        if (profile === null) return null;
        return readEntrySync(ns, key, profile.profileId);
      },
      catch: wrapLedgerError("getEntry"),
    }),
  );

  const getEntryById = Effect.fn("ProfileSync.getEntryById")((entryId: string) =>
    Effect.try({
      try: () => {
        const profile = readProfileSync();
        if (profile === null) return null;
        const row = db.prepare("SELECT * FROM entries WHERE entry_id = ? LIMIT 1").get(entryId);
        return row === undefined ? null : decodeEntryRow(row, profile.profileId);
      },
      catch: wrapLedgerError("getEntryById"),
    }),
  );

  const listEntries = Effect.fn("ProfileSync.listEntries")((ns?: string) =>
    Effect.try({
      try: () => {
        const profile = readProfileSync();
        if (profile === null) return [];
        const rows =
          ns !== undefined
            ? db.prepare("SELECT * FROM entries WHERE ns = ? ORDER BY key ASC").all(ns)
            : db.prepare("SELECT * FROM entries ORDER BY ns ASC, key ASC").all();
        return rows.map((row) => decodeEntryRow(row, profile.profileId));
      },
      catch: wrapLedgerError("listEntries"),
    }),
  );

  const listFutureClockEntries = Effect.fn("ProfileSync.listFutureClockEntries")(
    (wallNowMs: number, toleranceMs: number = PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS) =>
      Effect.try({
        try: () => {
          const profile = readProfileSync();
          if (profile === null) return [];
          const rows = db
            .prepare("SELECT * FROM entries WHERE hlc_wall > ? ORDER BY ns ASC, key ASC")
            .all(wallNowMs + toleranceMs);
          return rows
            .map((row) => decodeEntryRow(row, profile.profileId))
            .filter((entry) => isFutureClockEntry(entry, wallNowMs, toleranceMs));
        },
        catch: wrapLedgerError("listFutureClockEntries"),
      }),
  );

  const countTombstones = Effect.fn("ProfileSync.countTombstones")(() =>
    Effect.try({
      try: () => {
        const row = db.prepare("SELECT COUNT(*) AS count FROM entries WHERE deleted > 0").get();
        return Number(row?.count ?? 0);
      },
      catch: wrapLedgerError("countTombstones"),
    }),
  );

  const getMaxObservedOriginSeq = Effect.fn("ProfileSync.getMaxObservedOriginSeq")(
    (replicaId: ProfileReplicaId, originMemberId?: ProfileMemberId) =>
      Effect.try({
        try: () => {
          const seenRow =
            originMemberId !== undefined
              ? db
                  .prepare(
                    "SELECT MAX(origin_seq) AS max_seq FROM origin_seq_seen WHERE origin_member_id = ? AND origin_replica_id = ?",
                  )
                  .get(originMemberId, replicaId)
              : db
                  .prepare(
                    "SELECT MAX(origin_seq) AS max_seq FROM origin_seq_seen WHERE origin_replica_id = ?",
                  )
                  .get(replicaId);
          const entryRow =
            originMemberId !== undefined
              ? db
                  .prepare(
                    "SELECT MAX(origin_seq) AS max_seq FROM entries WHERE origin_member_id = ? AND origin_replica_id = ?",
                  )
                  .get(originMemberId, replicaId)
              : db
                  .prepare(
                    "SELECT MAX(origin_seq) AS max_seq FROM entries WHERE origin_replica_id = ?",
                  )
                  .get(replicaId);
          return Math.max(Number(seenRow?.max_seq ?? 0), Number(entryRow?.max_seq ?? 0));
        },
        catch: wrapLedgerError("getMaxObservedOriginSeq"),
      }),
  );

  const computeNamespaceDigests = Effect.fn("ProfileSync.computeNamespaceDigests")(() =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            `SELECT e.ns, e.entry_id
             FROM entries e
             WHERE (
               e.ns = ?
               OR NOT EXISTS (
                 SELECT 1 FROM withdrawals w
                 WHERE w.origin_member_id = e.origin_member_id
                   AND w.origin_replica_id = e.origin_replica_id
                   AND e.origin_seq BETWEEN w.seq_from AND w.seq_to
               )
             )
             ORDER BY e.ns ASC, e.key ASC`,
          )
          .all(MEMBER_NAMESPACE);

        const byNs = new Map<string, Array<Uint8Array>>();
        for (const row of rows) {
          const ns = String(row.ns);
          let list = byNs.get(ns);
          if (list === undefined) {
            list = [];
            byNs.set(ns, list);
          }
          list.push(lp(String(row.entry_id)));
        }
        const digests: Record<string, string> = {};
        for (const [ns, parts] of byNs) {
          digests[ns] = sha256Hex(concatBytes(...parts));
        }
        return digests;
      },
      catch: wrapLedgerError("computeNamespaceDigests"),
    }),
  );

  const listManifest = Effect.fn("ProfileSync.listManifest")((ns: string) =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            `SELECT e.key, e.entry_id
             FROM entries e
             WHERE e.ns = ?
               AND (
                 e.ns = ?
                 OR NOT EXISTS (
                   SELECT 1 FROM withdrawals w
                   WHERE w.origin_member_id = e.origin_member_id
                     AND w.origin_replica_id = e.origin_replica_id
                     AND e.origin_seq BETWEEN w.seq_from AND w.seq_to
                 )
               )
             ORDER BY e.key ASC`,
          )
          .all(ns, MEMBER_NAMESPACE);
        return rows.map((row) => ({
          key: String(row.key),
          entryId: String(row.entry_id),
        }));
      },
      catch: wrapLedgerError("listManifest"),
    }),
  );

  const pullFeed = Effect.fn("ProfileSync.pullFeed")((afterFeedSeq: number, limit = 500) =>
    Effect.try({
      try: () => {
        const profile = readProfileSync();
        if (profile === null) {
          return { items: [], nextFeedSeq: afterFeedSeq, hasMore: false } satisfies PullFeedResult;
        }
        const boundedLimit = Math.max(1, Math.min(limit, 10_000));
        const entryRows = db
          .prepare("SELECT * FROM entries WHERE feed_seq > ? ORDER BY feed_seq ASC LIMIT ?")
          .all(afterFeedSeq, boundedLimit + 1);
        const fallbackRows = db
          .prepare(
            "SELECT * FROM future_fallback_entries WHERE feed_seq > ? ORDER BY feed_seq ASC LIMIT ?",
          )
          .all(afterFeedSeq, boundedLimit + 1);
        const withdrawalRows = db
          .prepare("SELECT * FROM withdrawals WHERE feed_seq > ? ORDER BY feed_seq ASC LIMIT ?")
          .all(afterFeedSeq, boundedLimit + 1);

        const merged: Array<FeedItem> = [];
        for (const row of entryRows) {
          const entry = decodeEntryRow(row, profile.profileId);
          merged.push({ kind: "entry", feedSeq: entry.feedSeq!, entry });
        }
        for (const row of fallbackRows) {
          const entry = decodeEntryRow(row, profile.profileId);
          merged.push({ kind: "entry", feedSeq: entry.feedSeq!, entry });
        }
        for (const row of withdrawalRows) {
          const feedSeq = Number(row.feed_seq);
          const rawBytes =
            row.raw_signed_json instanceof Uint8Array ? row.raw_signed_json : new Uint8Array();
          merged.push({
            kind: "withdrawal",
            feedSeq,
            withdrawal: decodeWithdrawalJsonBytes(rawBytes, feedSeq),
          });
        }
        merged.sort((left, right) => left.feedSeq - right.feedSeq);
        const hasMore = merged.length > boundedLimit;
        const page = hasMore ? merged.slice(0, boundedLimit) : merged;
        const lastFeedSeq = page.length > 0 ? page[page.length - 1]!.feedSeq : afterFeedSeq;
        return {
          items: page,
          nextFeedSeq: lastFeedSeq,
          hasMore,
        } satisfies PullFeedResult;
      },
      catch: wrapLedgerError("pullFeed"),
    }),
  );

  const putBlob = Effect.fn("ProfileSync.putBlob")((bytes: Uint8Array, nowMs: number) =>
    Effect.try({
      try: () =>
        withTx("normal", () => {
          const hash = sha256Hex(bytes);
          db.prepare(
            `INSERT INTO blobs (hash, bytes, size, last_referenced_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(hash) DO UPDATE SET last_referenced_at = MAX(last_referenced_at, excluded.last_referenced_at)`,
          ).run(hash, bytes, bytes.byteLength, nowMs);
          return { hash, size: bytes.byteLength };
        }),
      catch: wrapLedgerError("putBlob"),
    }),
  );

  const getBlob = Effect.fn("ProfileSync.getBlob")((hash: string) =>
    Effect.try({
      try: () => {
        const row = db.prepare("SELECT bytes FROM blobs WHERE hash = ?").get(hash);
        return row !== undefined && row.bytes instanceof Uint8Array
          ? Uint8Array.from(row.bytes)
          : null;
      },
      catch: wrapLedgerError("getBlob"),
    }),
  );

  const hasBlob = Effect.fn("ProfileSync.hasBlob")((hash: string) =>
    Effect.try({
      try: () => db.prepare("SELECT 1 AS hit FROM blobs WHERE hash = ?").get(hash) !== undefined,
      catch: wrapLedgerError("hasBlob"),
    }),
  );

  const getTotalBlobBytes = Effect.fn("ProfileSync.getTotalBlobBytes")(() =>
    Effect.try({
      try: () => {
        const row = db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM blobs").get();
        return Number(row?.total ?? 0);
      },
      catch: wrapLedgerError("getTotalBlobBytes"),
    }),
  );

  const gcUnreferencedBlobs = Effect.fn("ProfileSync.gcUnreferencedBlobs")(
    (nowMs: number, gracePeriodMs: number = DEFAULT_BLOB_GC_GRACE_MS) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            const rootHashes = new Set<string>();
            const entryBlobRows = db.prepare("SELECT blob_hashes_json FROM entries").all();
            for (const row of entryBlobRows) {
              for (const hash of decodeBlobHashesJson(String(row.blob_hashes_json))) {
                rootHashes.add(hash);
              }
            }
            const approvalRows = db.prepare("SELECT snapshot FROM approvals").all();
            for (const row of approvalRows) {
              if (row.snapshot instanceof Uint8Array) {
                const text = UTF8_DECODER.decode(row.snapshot);
                for (const match of text.matchAll(HEX_64_GLOBAL_PATTERN)) {
                  rootHashes.add(match[0]);
                }
              }
            }
            const restoreRows = db.prepare("SELECT prev_value FROM settings_restore_log").all();
            for (const row of restoreRows) {
              if (row.prev_value instanceof Uint8Array) {
                const text = UTF8_DECODER.decode(row.prev_value);
                for (const match of text.matchAll(HEX_64_GLOBAL_PATTERN)) {
                  rootHashes.add(match[0]);
                }
              }
            }

            const touchBlob = db.prepare("UPDATE blobs SET last_referenced_at = ? WHERE hash = ?");
            const clearRelayUnref = db.prepare(
              "UPDATE relay_blob_index SET unreferenced_since = NULL WHERE blob_sha256 = ?",
            );
            for (const hash of rootHashes) {
              touchBlob.run(nowMs, hash);
              clearRelayUnref.run(hash);
            }

            const relayRows = db
              .prepare("SELECT blob_sha256, unreferenced_since FROM relay_blob_index")
              .all();
            const markRelayUnref = db.prepare(
              "UPDATE relay_blob_index SET unreferenced_since = ? WHERE blob_sha256 = ?",
            );
            for (const row of relayRows) {
              const sha = String(row.blob_sha256);
              if (!rootHashes.has(sha) && row.unreferenced_since === null) {
                markRelayUnref.run(nowMs, sha);
              }
            }

            const cutoffMs = nowMs - gracePeriodMs;
            const candidates = db.prepare("SELECT hash, size, last_referenced_at FROM blobs").all();
            const deleteBlob = db.prepare("DELETE FROM blobs WHERE hash = ?");
            let deletedCount = 0;
            let freedBytes = 0;
            let retainedCount = 0;
            for (const row of candidates) {
              const hash = String(row.hash);
              const lastRef = Number(row.last_referenced_at);
              if (!rootHashes.has(hash) && lastRef <= cutoffMs) {
                deleteBlob.run(hash);
                deletedCount += 1;
                freedBytes += Number(row.size);
              } else {
                retainedCount += 1;
              }
            }
            return { deletedCount, freedBytes, retainedCount } satisfies BlobGcResult;
          }),
        catch: wrapLedgerError("gcUnreferencedBlobs"),
      }),
  );

  const setMachineOverrideKey = Effect.fn("ProfileSync.setMachineOverrideKey")(
    (ns: string, key: string, setAt: string) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO machine_override_keys (ns, key, set_at)
             VALUES (?, ?, ?)
             ON CONFLICT(ns, key) DO UPDATE SET set_at = excluded.set_at`,
          ).run(ns, key, setAt);
        },
        catch: wrapLedgerError("setMachineOverrideKey"),
      }),
  );

  const clearMachineOverrideKey = Effect.fn("ProfileSync.clearMachineOverrideKey")(
    (ns: string, key: string) =>
      Effect.try({
        try: () => {
          db.prepare("DELETE FROM machine_override_keys WHERE ns = ? AND key = ?").run(ns, key);
        },
        catch: wrapLedgerError("clearMachineOverrideKey"),
      }),
  );

  const clearAllMachineOverrideKeys = Effect.fn("ProfileSync.clearAllMachineOverrideKeys")(() =>
    Effect.try({
      try: () => {
        const result = db.prepare("DELETE FROM machine_override_keys").run();
        return Number(result.changes ?? 0);
      },
      catch: wrapLedgerError("clearAllMachineOverrideKeys"),
    }),
  );

  const hasMachineOverrideKey = Effect.fn("ProfileSync.hasMachineOverrideKey")(
    (ns: string, key: string) =>
      Effect.try({
        try: () =>
          db
            .prepare("SELECT 1 AS hit FROM machine_override_keys WHERE ns = ? AND key = ?")
            .get(ns, key) !== undefined,
        catch: wrapLedgerError("hasMachineOverrideKey"),
      }),
  );

  const listMachineOverrideKeys = Effect.fn("ProfileSync.listMachineOverrideKeys")((ns?: string) =>
    Effect.try({
      try: () => {
        const rows =
          ns !== undefined
            ? db
                .prepare(
                  "SELECT ns, key, set_at FROM machine_override_keys WHERE ns = ? ORDER BY key ASC",
                )
                .all(ns)
            : db
                .prepare(
                  "SELECT ns, key, set_at FROM machine_override_keys ORDER BY ns ASC, key ASC",
                )
                .all();
        return rows.map((row) => ({
          ns: String(row.ns),
          key: String(row.key),
          setAt: String(row.set_at),
        }));
      },
      catch: wrapLedgerError("listMachineOverrideKeys"),
    }),
  );

  const putApproval = Effect.fn("ProfileSync.putApproval")((record: ApprovalRecord) =>
    Effect.try({
      try: () => {
        db.prepare(
          `INSERT INTO approvals (ns, key, exec_hash, snapshot, approved_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(ns, key) DO UPDATE SET
             exec_hash = excluded.exec_hash,
             snapshot = excluded.snapshot,
             approved_at = excluded.approved_at`,
        ).run(record.ns, record.key, record.execHash, record.snapshot, record.approvedAt);
      },
      catch: wrapLedgerError("putApproval"),
    }),
  );

  const getApproval = Effect.fn("ProfileSync.getApproval")((ns: string, key: string) =>
    Effect.try({
      try: () => {
        const row = db
          .prepare(
            "SELECT ns, key, exec_hash, snapshot, approved_at FROM approvals WHERE ns = ? AND key = ?",
          )
          .get(ns, key);
        if (row === undefined) return null;
        return {
          ns: String(row.ns),
          key: String(row.key),
          execHash: String(row.exec_hash),
          snapshot:
            row.snapshot instanceof Uint8Array ? Uint8Array.from(row.snapshot) : new Uint8Array(),
          approvedAt: String(row.approved_at),
        } satisfies ApprovalRecord;
      },
      catch: wrapLedgerError("getApproval"),
    }),
  );

  const deleteApproval = Effect.fn("ProfileSync.deleteApproval")((ns: string, key: string) =>
    Effect.try({
      try: () => {
        db.prepare("DELETE FROM approvals WHERE ns = ? AND key = ?").run(ns, key);
      },
      catch: wrapLedgerError("deleteApproval"),
    }),
  );

  const listApprovals = Effect.fn("ProfileSync.listApprovals")(() =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            "SELECT ns, key, exec_hash, snapshot, approved_at FROM approvals ORDER BY ns ASC, key ASC",
          )
          .all();
        return rows.map((row) => ({
          ns: String(row.ns),
          key: String(row.key),
          execHash: String(row.exec_hash),
          snapshot:
            row.snapshot instanceof Uint8Array ? Uint8Array.from(row.snapshot) : new Uint8Array(),
          approvedAt: String(row.approved_at),
        }));
      },
      catch: wrapLedgerError("listApprovals"),
    }),
  );

  const grantSkillAutoAccept = Effect.fn("ProfileSync.grantSkillAutoAccept")(
    (record: SkillAutoAcceptRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO skill_auto_accept (skill_slug, origin_sign_pub_hex, granted_at)
             VALUES (?, ?, ?)
             ON CONFLICT(skill_slug, origin_sign_pub_hex) DO UPDATE SET granted_at = excluded.granted_at`,
          ).run(record.skillSlug, record.originSignPubHex, record.grantedAt);
        },
        catch: wrapLedgerError("grantSkillAutoAccept"),
      }),
  );

  const revokeSkillAutoAccept = Effect.fn("ProfileSync.revokeSkillAutoAccept")(
    (skillSlug: string, originSignPubHex?: string) =>
      Effect.try({
        try: () => {
          if (originSignPubHex !== undefined) {
            db.prepare(
              "DELETE FROM skill_auto_accept WHERE skill_slug = ? AND origin_sign_pub_hex = ?",
            ).run(skillSlug, originSignPubHex);
          } else {
            db.prepare("DELETE FROM skill_auto_accept WHERE skill_slug = ?").run(skillSlug);
          }
        },
        catch: wrapLedgerError("revokeSkillAutoAccept"),
      }),
  );

  const hasSkillAutoAccept = Effect.fn("ProfileSync.hasSkillAutoAccept")(
    (skillSlug: string, originSignPubHex: string) =>
      Effect.try({
        try: () =>
          db
            .prepare(
              "SELECT 1 AS hit FROM skill_auto_accept WHERE skill_slug = ? AND origin_sign_pub_hex = ?",
            )
            .get(skillSlug, originSignPubHex) !== undefined,
        catch: wrapLedgerError("hasSkillAutoAccept"),
      }),
  );

  const listSkillAutoAccepts = Effect.fn("ProfileSync.listSkillAutoAccepts")(() =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            "SELECT skill_slug, origin_sign_pub_hex, granted_at FROM skill_auto_accept ORDER BY skill_slug ASC, origin_sign_pub_hex ASC",
          )
          .all();
        return rows.map((row) => ({
          skillSlug: String(row.skill_slug),
          originSignPubHex: String(row.origin_sign_pub_hex),
          grantedAt: String(row.granted_at),
        }));
      },
      catch: wrapLedgerError("listSkillAutoAccepts"),
    }),
  );

  const grantMemberExecTrust = Effect.fn("ProfileSync.grantMemberExecTrust")(
    (record: MemberExecTrustRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO member_exec_trust (origin_member_id, origin_sign_pub_hex, granted_at)
             VALUES (?, ?, ?)
             ON CONFLICT(origin_member_id) DO UPDATE SET
               origin_sign_pub_hex = excluded.origin_sign_pub_hex,
               granted_at = excluded.granted_at`,
          ).run(record.originMemberId, record.originSignPubHex.toLowerCase(), record.grantedAt);
        },
        catch: wrapLedgerError("grantMemberExecTrust"),
      }),
  );

  const revokeMemberExecTrust = Effect.fn("ProfileSync.revokeMemberExecTrust")(
    (originMemberId: ProfileMemberId) =>
      Effect.try({
        try: () => {
          db.prepare("DELETE FROM member_exec_trust WHERE origin_member_id = ?").run(
            originMemberId,
          );
        },
        catch: wrapLedgerError("revokeMemberExecTrust"),
      }),
  );

  const clearAllMemberExecTrust = Effect.fn("ProfileSync.clearAllMemberExecTrust")(() =>
    Effect.try({
      try: () => {
        db.exec("DELETE FROM member_exec_trust;");
      },
      catch: wrapLedgerError("clearAllMemberExecTrust"),
    }),
  );

  const listMemberExecTrust = Effect.fn("ProfileSync.listMemberExecTrust")(() =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            "SELECT origin_member_id, origin_sign_pub_hex, granted_at FROM member_exec_trust ORDER BY origin_member_id ASC",
          )
          .all();
        return rows.map((row) => ({
          originMemberId: String(row.origin_member_id) as ProfileMemberId,
          originSignPubHex: String(row.origin_sign_pub_hex),
          grantedAt: String(row.granted_at),
        }));
      },
      catch: wrapLedgerError("listMemberExecTrust"),
    }),
  );

  const getCursor = Effect.fn("ProfileSync.getCursor")((peerMemberId: ProfileMemberId) =>
    Effect.try({
      try: () => {
        const row = db
          .prepare("SELECT feed_seq FROM cursors WHERE peer_member_id = ?")
          .get(peerMemberId);
        return row !== undefined ? Number(row.feed_seq) : 0;
      },
      catch: wrapLedgerError("getCursor"),
    }),
  );

  const setCursor = Effect.fn("ProfileSync.setCursor")(
    (
      peerMemberId: ProfileMemberId,
      feedSeq: number,
      options?: { readonly allowDecrease?: boolean },
    ) =>
      Effect.try({
        try: () => {
          db.prepare(
            options?.allowDecrease === true
              ? `INSERT INTO cursors (peer_member_id, feed_seq)
                 VALUES (?, ?)
                 ON CONFLICT(peer_member_id) DO UPDATE SET feed_seq = excluded.feed_seq`
              : `INSERT INTO cursors (peer_member_id, feed_seq)
                 VALUES (?, ?)
                 ON CONFLICT(peer_member_id) DO UPDATE SET feed_seq = MAX(feed_seq, excluded.feed_seq)`,
          ).run(peerMemberId, feedSeq);
        },
        catch: wrapLedgerError("setCursor"),
      }),
  );

  const appendInstructionHistory = Effect.fn("ProfileSync.appendInstructionHistory")(
    (record: InstructionHistoryRecord, maxPerScope: number = DEFAULT_INSTRUCTION_HISTORY_LIMIT) =>
      Effect.try({
        try: () =>
          withTx("normal", () => {
            db.prepare(
              `INSERT INTO instruction_history (id, scope_key, saved_at, origin_member_id, text)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 scope_key = excluded.scope_key,
                 saved_at = excluded.saved_at,
                 origin_member_id = excluded.origin_member_id,
                 text = excluded.text`,
            ).run(record.id, record.scopeKey, record.savedAt, record.originMemberId, record.text);

            const keep = Math.max(1, maxPerScope);
            db.prepare(
              `DELETE FROM instruction_history
               WHERE scope_key = ?
                 AND id NOT IN (
                   SELECT id FROM instruction_history
                   WHERE scope_key = ?
                   ORDER BY saved_at DESC, id DESC
                   LIMIT ?
                 )`,
            ).run(record.scopeKey, record.scopeKey, keep);
          }),
        catch: wrapLedgerError("appendInstructionHistory"),
      }),
  );

  const listInstructionHistory = Effect.fn("ProfileSync.listInstructionHistory")(
    (scopeKey: string) =>
      Effect.try({
        try: () => {
          const rows = db
            .prepare(
              `SELECT id, scope_key, saved_at, origin_member_id, text
               FROM instruction_history
               WHERE scope_key = ?
               ORDER BY saved_at DESC, id DESC`,
            )
            .all(scopeKey);
          return rows.map((row) => ({
            id: String(row.id),
            scopeKey: String(row.scope_key),
            savedAt: String(row.saved_at),
            originMemberId: String(row.origin_member_id) as ProfileMemberId,
            text: String(row.text),
          }));
        },
        catch: wrapLedgerError("listInstructionHistory"),
      }),
  );

  const appendSettingsRestoreLog = Effect.fn("ProfileSync.appendSettingsRestoreLog")(
    (record: SettingsRestoreLogRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO settings_restore_log (id, ns, key, prev_value, replaced_at, by_member_id, diff_summary)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               prev_value = excluded.prev_value,
               replaced_at = excluded.replaced_at,
               by_member_id = excluded.by_member_id,
               diff_summary = excluded.diff_summary`,
          ).run(
            record.id,
            record.ns,
            record.key,
            record.prevValue,
            record.replacedAt,
            record.byMemberId,
            record.diffSummary,
          );
        },
        catch: wrapLedgerError("appendSettingsRestoreLog"),
      }),
  );

  const listSettingsRestoreLog = Effect.fn("ProfileSync.listSettingsRestoreLog")(
    (ns?: string, key?: string) =>
      Effect.try({
        try: () => {
          const rows =
            ns !== undefined && key !== undefined
              ? db
                  .prepare(
                    "SELECT * FROM settings_restore_log WHERE ns = ? AND key = ? ORDER BY replaced_at DESC, rowid DESC",
                  )
                  .all(ns, key)
              : ns !== undefined
                ? db
                    .prepare(
                      "SELECT * FROM settings_restore_log WHERE ns = ? ORDER BY replaced_at DESC, rowid DESC",
                    )
                    .all(ns)
                : db
                    .prepare(
                      "SELECT * FROM settings_restore_log ORDER BY replaced_at DESC, rowid DESC",
                    )
                    .all();
          return rows.map((row) => ({
            id: String(row.id),
            ns: String(row.ns),
            key: String(row.key),
            prevValue:
              row.prev_value instanceof Uint8Array ? Uint8Array.from(row.prev_value) : null,
            replacedAt: String(row.replaced_at),
            byMemberId: String(row.by_member_id) as ProfileMemberId,
            diffSummary: row.diff_summary !== null ? String(row.diff_summary) : null,
          }));
        },
        catch: wrapLedgerError("listSettingsRestoreLog"),
      }),
  );

  const pruneSettingsRestoreLog = Effect.fn("ProfileSync.pruneSettingsRestoreLog")(
    (cutoffIso: string) =>
      Effect.try({
        try: () => {
          const res = db
            .prepare("DELETE FROM settings_restore_log WHERE replaced_at < ?")
            .run(cutoffIso);
          return Number(res.changes);
        },
        catch: wrapLedgerError("pruneSettingsRestoreLog"),
      }),
  );

  const setLocalDecision = Effect.fn("ProfileSync.setLocalDecision")(
    (record: LocalDecisionRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO local_decisions (kind, target_id, decision, decided_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(kind, target_id) DO UPDATE SET
               decision = excluded.decision,
               decided_at = excluded.decided_at`,
          ).run(record.kind, record.targetId, record.decision, record.decidedAt);
        },
        catch: wrapLedgerError("setLocalDecision"),
      }),
  );

  const getLocalDecision = Effect.fn("ProfileSync.getLocalDecision")(
    (kind: string, targetId: string) =>
      Effect.try({
        try: () => {
          const row = db
            .prepare(
              "SELECT kind, target_id, decision, decided_at FROM local_decisions WHERE kind = ? AND target_id = ?",
            )
            .get(kind, targetId);
          if (row === undefined) return null;
          return {
            kind: String(row.kind),
            targetId: String(row.target_id),
            decision: String(row.decision),
            decidedAt: String(row.decided_at),
          } satisfies LocalDecisionRecord;
        },
        catch: wrapLedgerError("getLocalDecision"),
      }),
  );

  const deleteLocalDecision = Effect.fn("ProfileSync.deleteLocalDecision")(
    (kind: string, targetId: string) =>
      Effect.try({
        try: () => {
          db.prepare("DELETE FROM local_decisions WHERE kind = ? AND target_id = ?").run(
            kind,
            targetId,
          );
        },
        catch: wrapLedgerError("deleteLocalDecision"),
      }),
  );

  const listLocalDecisions = Effect.fn("ProfileSync.listLocalDecisions")((kind?: string) =>
    Effect.try({
      try: () => {
        const rows =
          kind !== undefined
            ? db
                .prepare(
                  "SELECT kind, target_id, decision, decided_at FROM local_decisions WHERE kind = ? ORDER BY target_id ASC",
                )
                .all(kind)
            : db
                .prepare(
                  "SELECT kind, target_id, decision, decided_at FROM local_decisions ORDER BY kind ASC, target_id ASC",
                )
                .all();
        return rows.map((row) => ({
          kind: String(row.kind),
          targetId: String(row.target_id),
          decision: String(row.decision),
          decidedAt: String(row.decided_at),
        }));
      },
      catch: wrapLedgerError("listLocalDecisions"),
    }),
  );

  const upsertAttention = Effect.fn("ProfileSync.upsertAttention")((record: AttentionRecord) =>
    Effect.try({
      try: () => {
        db.prepare(
          `INSERT INTO attention (id, ns, key, kind, detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             ns = excluded.ns,
             key = excluded.key,
             kind = excluded.kind,
             detail_json = excluded.detail_json,
             created_at = excluded.created_at`,
        ).run(record.id, record.ns, record.key, record.kind, record.detailJson, record.createdAt);
      },
      catch: wrapLedgerError("upsertAttention"),
    }),
  );

  const deleteAttention = Effect.fn("ProfileSync.deleteAttention")((id: string) =>
    Effect.try({
      try: () => {
        db.prepare("DELETE FROM attention WHERE id = ?").run(id);
      },
      catch: wrapLedgerError("deleteAttention"),
    }),
  );

  const listAttention = Effect.fn("ProfileSync.listAttention")((kind?: string) =>
    Effect.try({
      try: () => {
        const rows =
          kind !== undefined
            ? db
                .prepare("SELECT * FROM attention WHERE kind = ? ORDER BY created_at DESC, id ASC")
                .all(kind)
            : db.prepare("SELECT * FROM attention ORDER BY created_at DESC, id ASC").all();
        return rows.map((row) => ({
          id: String(row.id),
          ns: String(row.ns),
          key: String(row.key),
          kind: String(row.kind),
          detailJson: String(row.detail_json),
          createdAt: String(row.created_at),
        }));
      },
      catch: wrapLedgerError("listAttention"),
    }),
  );

  const getRelayPeerState = Effect.fn("ProfileSync.getRelayPeerState")(
    (memberId: ProfileMemberId) =>
      Effect.try({
        try: () => {
          const row = db
            .prepare("SELECT * FROM relay_peer_state WHERE member_id = ?")
            .get(memberId);
          if (row === undefined) return null;
          return {
            memberId: String(row.member_id) as ProfileMemberId,
            lastSeenHeadSeq: Number(row.last_seen_head_seq),
            lastSeenHeadHash: String(row.last_seen_head_hash),
            lastSeenAt: Number(row.last_seen_at),
          } satisfies RelayPeerStateRecord;
        },
        catch: wrapLedgerError("getRelayPeerState"),
      }),
  );

  const upsertRelayPeerState = Effect.fn("ProfileSync.upsertRelayPeerState")(
    (record: RelayPeerStateRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO relay_peer_state (member_id, last_seen_head_seq, last_seen_head_hash, last_seen_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(member_id) DO UPDATE SET
               last_seen_head_seq = excluded.last_seen_head_seq,
               last_seen_head_hash = excluded.last_seen_head_hash,
               last_seen_at = excluded.last_seen_at`,
          ).run(
            record.memberId,
            record.lastSeenHeadSeq,
            record.lastSeenHeadHash,
            record.lastSeenAt,
          );
        },
        catch: wrapLedgerError("upsertRelayPeerState"),
      }),
  );

  const listRelayPeerStates = Effect.fn("ProfileSync.listRelayPeerStates")(() =>
    Effect.try({
      try: () => {
        const rows = db.prepare("SELECT * FROM relay_peer_state ORDER BY member_id ASC").all();
        return rows.map((row) => ({
          memberId: String(row.member_id) as ProfileMemberId,
          lastSeenHeadSeq: Number(row.last_seen_head_seq),
          lastSeenHeadHash: String(row.last_seen_head_hash),
          lastSeenAt: Number(row.last_seen_at),
        }));
      },
      catch: wrapLedgerError("listRelayPeerStates"),
    }),
  );

  const getRelayBlobIndex = Effect.fn("ProfileSync.getRelayBlobIndex")((blobSha256: string) =>
    Effect.try({
      try: () => {
        const row = db
          .prepare("SELECT * FROM relay_blob_index WHERE blob_sha256 = ?")
          .get(blobSha256);
        if (row === undefined) return null;
        return {
          blobSha256: String(row.blob_sha256),
          uploaderMemberId: String(row.uploader_member_id) as ProfileMemberId,
          objId: String(row.obj_id),
          blobCek:
            row.blob_cek instanceof Uint8Array ? Uint8Array.from(row.blob_cek) : new Uint8Array(),
          uploadedAt: Number(row.uploaded_at),
          unreferencedSince:
            row.unreferenced_since !== null ? Number(row.unreferenced_since) : null,
        } satisfies RelayBlobIndexRecord;
      },
      catch: wrapLedgerError("getRelayBlobIndex"),
    }),
  );

  const upsertRelayBlobIndex = Effect.fn("ProfileSync.upsertRelayBlobIndex")(
    (record: RelayBlobIndexRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO relay_blob_index (blob_sha256, uploader_member_id, obj_id, blob_cek, uploaded_at, unreferenced_since)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(blob_sha256) DO UPDATE SET
               uploader_member_id = excluded.uploader_member_id,
               obj_id = excluded.obj_id,
               blob_cek = excluded.blob_cek,
               uploaded_at = excluded.uploaded_at,
               unreferenced_since = excluded.unreferenced_since`,
          ).run(
            record.blobSha256,
            record.uploaderMemberId,
            record.objId,
            record.blobCek,
            record.uploadedAt,
            record.unreferencedSince,
          );
        },
        catch: wrapLedgerError("upsertRelayBlobIndex"),
      }),
  );

  const deleteRelayBlobIndex = Effect.fn("ProfileSync.deleteRelayBlobIndex")((blobSha256: string) =>
    Effect.try({
      try: () => {
        db.prepare("DELETE FROM relay_blob_index WHERE blob_sha256 = ?").run(blobSha256);
      },
      catch: wrapLedgerError("deleteRelayBlobIndex"),
    }),
  );

  const listUnreferencedRelayBlobs = Effect.fn("ProfileSync.listUnreferencedRelayBlobs")(
    (olderThanMs: number) =>
      Effect.try({
        try: () => {
          const rows = db
            .prepare(
              "SELECT * FROM relay_blob_index WHERE unreferenced_since IS NOT NULL AND unreferenced_since <= ? ORDER BY unreferenced_since ASC",
            )
            .all(olderThanMs);
          return rows.map((row) => ({
            blobSha256: String(row.blob_sha256),
            uploaderMemberId: String(row.uploader_member_id) as ProfileMemberId,
            objId: String(row.obj_id),
            blobCek:
              row.blob_cek instanceof Uint8Array ? Uint8Array.from(row.blob_cek) : new Uint8Array(),
            uploadedAt: Number(row.uploaded_at),
            unreferencedSince: Number(row.unreferenced_since),
          }));
        },
        catch: wrapLedgerError("listUnreferencedRelayBlobs"),
      }),
  );

  const listAppliedProjectionHashes = Effect.fn("ProfileSync.listAppliedProjectionHashes")(() =>
    Effect.try({
      try: () => {
        const rows = db
          .prepare(
            "SELECT ns, key, entry_id, content_hash FROM applied_projection_hashes ORDER BY ns ASC, key ASC",
          )
          .all();
        return rows.map((row) => ({
          ns: String(row.ns),
          key: String(row.key),
          entryId: String(row.entry_id),
          contentHash: String(row.content_hash),
        }));
      },
      catch: wrapLedgerError("listAppliedProjectionHashes"),
    }),
  );

  const setAppliedProjectionHash = Effect.fn("ProfileSync.setAppliedProjectionHash")(
    (input: AppliedProjectionHashRecord) =>
      Effect.try({
        try: () => {
          db.prepare(
            `INSERT INTO applied_projection_hashes (ns, key, entry_id, content_hash)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(ns, key) DO UPDATE SET
               entry_id = excluded.entry_id,
               content_hash = excluded.content_hash`,
          ).run(input.ns, input.key, input.entryId, input.contentHash);
        },
        catch: wrapLedgerError("setAppliedProjectionHash"),
      }),
  );

  const deleteAppliedProjectionHash = Effect.fn("ProfileSync.deleteAppliedProjectionHash")(
    (ns: string, key: string) =>
      Effect.try({
        try: () => {
          db.prepare("DELETE FROM applied_projection_hashes WHERE ns = ? AND key = ?").run(ns, key);
        },
        catch: wrapLedgerError("deleteAppliedProjectionHash"),
      }),
  );

  const clearAppliedProjectionHashes = Effect.fn("ProfileSync.clearAppliedProjectionHashes")(() =>
    Effect.try({
      try: () => {
        db.exec("DELETE FROM applied_projection_hashes;");
      },
      catch: wrapLedgerError("clearAppliedProjectionHashes"),
    }),
  );

  const startCleanEpoch = Effect.fn("ProfileSync.startCleanEpoch")((input: StartCleanEpochInput) =>
    Effect.try({
      try: () =>
        withTx("full", () => {
          const oldProfile = readProfileSync();
          if (oldProfile === null) {
            throw new ProfileNotInitializedError({ operation: "startCleanEpoch" });
          }
          const rawLiveRows = db
            .prepare(
              `SELECT * FROM entries
               WHERE ns != ?
                 AND ns != 'credential'
                 AND ns != 'secret-provider'
                 AND NOT (ns = 'member-digest' AND key != ?)
                 AND NOT (ns = 'instructions' AND key LIKE 'machine/%' AND key != ?)
                 AND deleted = 0
               ORDER BY ns ASC, key ASC`,
            )
            .all(MEMBER_NAMESPACE, input.memberId, `machine/${input.memberId}`)
            .map((row) => decodeEntryRow(row, oldProfile.profileId));
          // Once per-pool `provider-pool/*` entries exist (live or tombstoned), migrate any
          // untouched legacy pool IDs from `settings/providerPools` into `provider-pool/<id>`
          // before omitting the stale aggregate so neither untouched pools are lost nor deleted
          // pools can resurrect in the clean epoch.
          const allPerPoolKeys = new Set(
            (
              db.prepare("SELECT key FROM entries WHERE ns = 'provider-pool'").all() as Array<{
                readonly key: string;
              }>
            ).map((row) => row.key),
          );
          const hasPerPoolEntries = allPerPoolKeys.size > 0;
          const migratedLegacyPoolItems: Array<{
            readonly ns: string;
            readonly key: string;
            readonly value: Uint8Array;
            readonly schemaVer: number;
            readonly blobHashes: ReadonlyArray<string>;
          }> = [];
          if (hasPerPoolEntries) {
            const legacyPoolsRow = rawLiveRows.find(
              (live) => live.ns === "settings" && live.key === "providerPools",
            );
            if (legacyPoolsRow?.value != null && legacyPoolsRow.schemaVer === 1) {
              try {
                const decoded = JSON.parse(new TextDecoder().decode(legacyPoolsRow.value));
                if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)) {
                  const encoder = new TextEncoder();
                  for (const [poolId, rawPool] of Object.entries(
                    decoded as Record<string, unknown>,
                  ).sort(([a], [b]) => a.localeCompare(b))) {
                    if (allPerPoolKeys.has(poolId)) continue;
                    migratedLegacyPoolItems.push({
                      ns: "provider-pool",
                      key: poolId,
                      value: encoder.encode(JSON.stringify(rawPool)),
                      schemaVer: 1,
                      blobHashes: [],
                    });
                  }
                }
              } catch {
                // Ignore corrupt legacy JSON payload.
              }
            }
          }
          // Never carry unapproved Class B entries into a clean epoch under the starter's key.
          const liveRows = rawLiveRows.filter((live) => {
            if (
              hasPerPoolEntries &&
              live.ns === "settings" &&
              live.key === "providerPools" &&
              live.schemaVer === 1
            ) {
              return false;
            }
            if (!CLASS_B_REAUTHOR_GUARD_NAMESPACES.has(live.ns)) return true;
            const compositeKey = `${live.ns}/${live.key}`;
            if (input.approvedClassBEntryIds !== undefined) {
              return input.approvedClassBEntryIds.get(compositeKey) === live.entryId;
            }
            if (live.originMemberId === oldProfile.memberId) return true;
            const approvedRow = db
              .prepare("SELECT snapshot FROM approvals WHERE ns = ? AND key = ? LIMIT 1")
              .get(live.ns, live.key) as { readonly snapshot?: unknown } | undefined;
            return (
              approvedRow !== undefined &&
              approvedRow.snapshot instanceof Uint8Array &&
              live.value !== null &&
              Buffer.compare(Buffer.from(approvedRow.snapshot), Buffer.from(live.value)) === 0
            );
          });

          db.exec(`
              DELETE FROM entries;
              DELETE FROM future_fallback_entries;
              DELETE FROM withdrawals;
              DELETE FROM origin_seq_seen;
              DELETE FROM cursors;
              DELETE FROM relay_peer_state;
              DELETE FROM relay_blob_index;
              DELETE FROM applied_projection_hashes;
              DELETE FROM member_exec_trust;
            `);

          db.prepare(
            `UPDATE profile SET
                 profile_id = ?,
                 founder_member_id = ?,
                 member_id = ?,
                 replica_id = ?,
                 next_origin_seq = 1,
                 next_feed_seq = 1,
                 hlc_wall = ?,
                 hlc_cnt = 0,
                 min_protocol = 1,
                 clock_state = 'ok'
               WHERE id = 1`,
          ).run(
            input.newProfileId,
            input.founderMemberId,
            input.memberId,
            input.newReplicaId,
            input.wallNowMs,
          );

          let profile = readProfileSync()!;
          let rosterState = readRosterStateSync(profile);
          let authoredCount = 0;

          for (const memberItem of input.activeMemberEntries) {
            const step = authorOneInTxSync(
              memberItem,
              profile,
              input.wallNowMs,
              input.signPrivDer,
              true,
              rosterState,
            );
            profile = step.nextProfile;
            if (step.mutated && memberItem.ns === MEMBER_NAMESPACE) {
              rosterState = readRosterStateSync(profile);
            }
            authoredCount += 1;
          }

          for (const live of [...liveRows, ...migratedLegacyPoolItems]) {
            const step = authorOneInTxSync(
              {
                ns: live.ns,
                key: live.key,
                value: live.value,
                deleted: 0,
                schemaVer: live.schemaVer,
                blobHashes: live.blobHashes,
              },
              profile,
              input.wallNowMs,
              input.signPrivDer,
              true,
              rosterState,
            );
            profile = step.nextProfile;
            authoredCount += 1;
          }

          return { profile, authoredCount };
        }),
      catch: wrapWriteError("startCleanEpoch"),
    }),
  );

  const importBackupAtomic = Effect.fn("ProfileSync.importBackupAtomic")(
    (input: {
      readonly profileId: ProfileId;
      readonly founderMemberId: ProfileMemberId;
      readonly memberId: ProfileMemberId;
      readonly replicaId: ProfileReplicaId;
      readonly wallNowMs: number;
      readonly protocol?: number;
      readonly blobs: ReadonlyArray<{ readonly hash: string; readonly bytes: Uint8Array }>;
      readonly items: ReadonlyArray<AuthorBatchItem>;
      readonly signPrivDer: Uint8Array;
    }) =>
      Effect.try({
        try: () =>
          withTx("full", () => {
            db.exec(`
              DELETE FROM entries;
              DELETE FROM future_fallback_entries;
              DELETE FROM withdrawals;
              DELETE FROM origin_seq_seen;
              DELETE FROM cursors;
              DELETE FROM relay_peer_state;
              DELETE FROM relay_blob_index;
              DELETE FROM blobs;
              DELETE FROM approvals;
              DELETE FROM local_decisions;
              DELETE FROM attention;
              DELETE FROM applied_projection_hashes;
            `);

            const protocol = input.protocol ?? PROFILE_SYNC_PROTOCOL_VERSION;
            db.prepare(
              `INSERT INTO profile (
                 id, profile_id, founder_member_id, member_id, replica_id,
                 next_origin_seq, next_feed_seq, hlc_wall, hlc_cnt, protocol, min_protocol, clock_state
               ) VALUES (1, ?, ?, ?, ?, 1, 1, ?, 0, ?, 1, 'ok')
               ON CONFLICT(id) DO UPDATE SET
                 profile_id = excluded.profile_id,
                 founder_member_id = excluded.founder_member_id,
                 member_id = excluded.member_id,
                 replica_id = excluded.replica_id,
                 next_origin_seq = excluded.next_origin_seq,
                 next_feed_seq = excluded.next_feed_seq,
                 hlc_wall = excluded.hlc_wall,
                 hlc_cnt = excluded.hlc_cnt,
                 protocol = excluded.protocol,
                 min_protocol = excluded.min_protocol,
                 clock_state = excluded.clock_state`,
            ).run(
              input.profileId,
              input.founderMemberId,
              input.memberId,
              input.replicaId,
              input.wallNowMs,
              protocol,
            );

            const insertBlob = db.prepare(
              `INSERT INTO blobs (hash, bytes, size, last_referenced_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(hash) DO UPDATE SET last_referenced_at = MAX(last_referenced_at, excluded.last_referenced_at)`,
            );
            for (const blob of input.blobs) {
              insertBlob.run(blob.hash, blob.bytes, blob.bytes.byteLength, input.wallNowMs);
            }

            let profile = readProfileSync()!;
            let rosterState = readRosterStateSync(profile);
            for (const item of input.items) {
              const step = authorOneInTxSync(
                item,
                profile,
                input.wallNowMs,
                input.signPrivDer,
                true,
                rosterState,
              );
              profile = step.nextProfile;
              if (step.mutated && item.ns === MEMBER_NAMESPACE) {
                rosterState = readRosterStateSync(profile);
              }
            }
            return readProfileSync()!;
          }),
        catch: wrapWriteError("importBackupAtomic"),
      }),
  );

  const getPragmas = Effect.fn("ProfileSync.getPragmas")(() =>
    Effect.try({
      try: () => {
        const journal = db.prepare("PRAGMA journal_mode").get();
        const fk = db.prepare("PRAGMA foreign_keys").get();
        const av = db.prepare("PRAGMA auto_vacuum").get();
        const sync = db.prepare("PRAGMA synchronous").get();
        return {
          journalMode: String(journal?.journal_mode ?? ""),
          foreignKeys: Number(fk?.foreign_keys ?? 0),
          autoVacuum: Number(av?.auto_vacuum ?? 0),
          synchronous: Number(sync?.synchronous ?? 0),
        };
      },
      catch: wrapLedgerError("getPragmas"),
    }),
  );

  return ProfileLedger.of({
    getProfile,
    initializeProfile,
    setClockState,
    rotateLocalReplica,
    isBelowMinProtocol,
    authorEntry,
    authorBatch,
    authorBatchDetailed,
    mergeEntry,
    mergeBatch,
    authorWithdrawWithReplacements,
    applyWithdrawWithReplacements,
    reauthorEntriesOf,
    purgeRemovedOriginEntries,
    removeMemberAtomic,
    getEntry,
    getEntryById,
    listEntries,
    listFutureClockEntries,
    countTombstones,
    getMaxObservedOriginSeq,
    computeNamespaceDigests,
    listManifest,
    pullFeed,
    putBlob,
    getBlob,
    hasBlob,
    getTotalBlobBytes,
    gcUnreferencedBlobs,
    setMachineOverrideKey,
    clearMachineOverrideKey,
    clearAllMachineOverrideKeys,
    hasMachineOverrideKey,
    listMachineOverrideKeys,
    putApproval,
    getApproval,
    deleteApproval,
    listApprovals,
    grantSkillAutoAccept,
    revokeSkillAutoAccept,
    hasSkillAutoAccept,
    listSkillAutoAccepts,
    grantMemberExecTrust,
    revokeMemberExecTrust,
    clearAllMemberExecTrust,
    listMemberExecTrust,
    getCursor,
    setCursor,
    appendInstructionHistory,
    listInstructionHistory,
    appendSettingsRestoreLog,
    listSettingsRestoreLog,
    pruneSettingsRestoreLog,
    setLocalDecision,
    getLocalDecision,
    deleteLocalDecision,
    listLocalDecisions,
    upsertAttention,
    deleteAttention,
    listAttention,
    getRelayPeerState,
    upsertRelayPeerState,
    listRelayPeerStates,
    getRelayBlobIndex,
    upsertRelayBlobIndex,
    deleteRelayBlobIndex,
    listUnreferencedRelayBlobs,
    listAppliedProjectionHashes,
    setAppliedProjectionHash,
    deleteAppliedProjectionHash,
    clearAppliedProjectionHashes,
    startCleanEpoch,
    importBackupAtomic,
    getPragmas,
  });
}

export const openProfileLedger = Effect.fn("ProfileSync.openProfileLedger")(function* (
  dbPath: string,
) {
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => initDatabase(dbPath),
      catch: (cause) =>
        new ProfileLedgerError({
          operation: "open",
          detail: `Failed to open profile ledger at ${dbPath}.`,
          cause,
        }),
    }),
    (handle) => Effect.sync(() => handle.close()),
  );
  return createLedgerOnDatabase(db);
});

const makeFromServerConfig = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return yield* openProfileLedger(path.join(serverConfig.stateDir, "profile.sqlite"));
});

export const layer = Layer.effect(ProfileLedger, makeFromServerConfig);
