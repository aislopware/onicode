// oxlint-disable effecttsgo/node-builtin-import -- Profile sync requires Node Ed25519, X25519, HKDF, AES-256-GCM, and scrypt.
import * as NodeCrypto from "node:crypto";

import {
  PROFILE_SYNC_ENVELOPE_VERSION,
  PROFILE_SYNC_SIGNATURE_DOMAINS,
  type ProfileSyncSessionVoucher,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const PROFILE_SIGN_SK_SECRET_NAME = "profile-member-sign-sk";
export const PROFILE_ENC_SK_SECRET_NAME = "profile-member-enc-sk";

const SIGMA_REKEY_MAX_FRAMES = 1 << 30;
const SIGMA_REKEY_MAX_AGE_MS = 60 * 60 * 1000;

export const PROFILE_BACKUP_MAGIC = "ONIPROF1";
const PROFILE_BACKUP_VERSION = 1;
export const PROFILE_BACKUP_DEFAULT_SCRYPT_N = 1 << 16;
export const PROFILE_BACKUP_DEFAULT_SCRYPT_R = 8;
export const PROFILE_BACKUP_DEFAULT_SCRYPT_P = 1;
const PROFILE_BACKUP_SCRYPT_MAXMEM = 256 * 1024 * 1024;

const RELAY_OBJECT_KEY_INFO = "onicode-relay-obj-key-v1";
const RELAY_OBJECT_AAD_DOMAIN = "onicode-relay-obj-v1";
const RELAY_BLOB_AAD_DOMAIN = "onicode-relay-blob-v1";
const RELAY_WRAP_KEY_INFO = "onicode-relay-wrap-key-v1";
const RELAY_WRAP_AAD_DOMAIN = "onicode-relay-wrap-gcm-v1";
const CREDENTIAL_ENVELOPE_AAD_DOMAIN = "onicode-profile-cred-v1";
const CREDENTIAL_WRAP_KEY_INFO = "onicode-cred-wrap-key-v1";
const CREDENTIAL_WRAP_AAD_DOMAIN = "onicode-cred-wrap-gcm-v1";
const SIGMA_KEY_I2R_DOMAIN = "onicode-sigma-k-i2r-v1";
const SIGMA_KEY_R2I_DOMAIN = "onicode-sigma-k-r2i-v1";
const SIGMA_FRAME_AAD_DOMAIN = "onicode-sigma-frame-v1";

const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const X25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00,
]);

const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/;
const BACKUP_HEADER_BYTES = 74;
const BACKUP_AUTH_TAG_BYTES = 16;
const BACKUP_MIN_BYTES = BACKUP_HEADER_BYTES + BACKUP_AUTH_TAG_BYTES;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const SIGMA_FRAME_HEADER_BYTES = 8 + GCM_TAG_BYTES;
const UTF8_ENCODER = new TextEncoder();

export class ProfileCryptoError extends Schema.TaggedError<ProfileCryptoError>()(
  "ProfileCryptoError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile crypto ${this.operation} failed: ${this.detail}`;
  }
}

export class ProfileSigmaFrameError extends Schema.TaggedError<ProfileSigmaFrameError>()(
  "ProfileSigmaFrameError",
  {
    reason: Schema.Literals([
      "invalid_frame",
      "rekey_required",
      "nonce_mismatch",
      "authentication_failed",
      "key_derivation_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `SIGMA-I frame error (${this.reason}): ${this.detail}`;
  }
}

export class ProfileRelayCryptoError extends Schema.TaggedError<ProfileRelayCryptoError>()(
  "ProfileRelayCryptoError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "wrap_failed",
      "unwrap_failed",
      "encrypt_failed",
      "decrypt_failed",
      "hash_mismatch",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile relay crypto error (${this.reason}): ${this.detail}`;
  }
}

export class ProfileBackupDecryptError extends Schema.TaggedError<ProfileBackupDecryptError>()(
  "ProfileBackupDecryptError",
  {
    reason: Schema.Literals([
      "invalid_format",
      "unsupported_version",
      "invalid_kdf_params",
      "authentication_failed",
      "kdf_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile backup decrypt error (${this.reason}): ${this.detail}`;
  }
}

export interface MemberKeyPair {
  readonly signPubRaw: Uint8Array;
  readonly signPubHex: string;
  readonly signPubB64: string;
  readonly signPrivDer: Uint8Array;
  readonly encPubRaw: Uint8Array;
  readonly encPubHex: string;
  readonly encPubB64: string;
  readonly encPrivDer: Uint8Array;
}

export interface EphemeralX25519KeyPair {
  readonly pubRaw: Uint8Array;
  readonly privDer: Uint8Array;
}

export interface EntrySignInput {
  readonly envelopeVer: number;
  readonly profileId: string;
  readonly ns: string;
  readonly key: string;
  readonly purgeGen: number;
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly originMemberId: string;
  readonly originReplicaId: string;
  readonly originSeq: number;
  readonly schemaVer: number;
  readonly deleted: number;
  readonly contentHash: string;
  readonly blobHashes: ReadonlyArray<string>;
}

export interface WithdrawSignInput {
  readonly profileId: string;
  readonly originMemberId: string;
  readonly originReplicaId: string;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly replacementEntryIds: ReadonlyArray<string>;
}

export interface SigmaTranscriptInput {
  readonly role: "initiator" | "responder";
  readonly profileId: string;
  readonly ephPubI: Uint8Array;
  readonly ephPubR: Uint8Array;
  readonly memberI: string;
  readonly memberR: string;
  readonly responderWallMs?: number;
  readonly initiatorWallMs?: number;
}

export interface RelayWrapEntry {
  readonly memberId: string;
  readonly ephPubB64: string;
  readonly ivB64: string;
  readonly ctB64: string;
  readonly tagB64: string;
}

export interface CredentialWrapEntry {
  readonly memberId: string;
  readonly ephPubB64: string;
  readonly ivB64: string;
  readonly ctB64: string;
  readonly tagB64: string;
}

export interface EncryptedCredentialEnvelope {
  readonly v: 1;
  readonly senderMemberId: string;
  readonly rosterHash: string;
  readonly ivB64: string;
  readonly ctB64: string;
  readonly tagB64: string;
  readonly wraps: ReadonlyArray<CredentialWrapEntry>;
}

export interface RelayWrapSignInput {
  readonly profileId: string;
  readonly senderMemberId: string;
  readonly gen: number;
  readonly rev: number;
  readonly rosterHash: string;
  readonly wraps: ReadonlyArray<RelayWrapEntry>;
}

export interface RelayHeadObjectRef {
  readonly path: string;
  readonly objId: string;
  readonly sha256Ct: string;
}

export interface RelayPeerHeadRef {
  readonly memberId: string;
  readonly headSeq: number;
  readonly headHash: string;
}

export interface RelayHeadSignInput {
  readonly profileId: string;
  readonly memberId: string;
  readonly headSeq: number;
  readonly prevHeadHash: string;
  readonly originSeqHi: number;
  readonly keyGen: number;
  readonly keyRev: number;
  readonly objects: ReadonlyArray<RelayHeadObjectRef>;
  readonly peerHeads: ReadonlyArray<RelayPeerHeadRef>;
}

export interface SigmaSessionKeys {
  readonly keyI2R: Uint8Array;
  readonly keyR2I: Uint8Array;
  readonly transcriptHash: Uint8Array;
}

export interface SigmaSessionFramer {
  readonly role: "initiator" | "responder";
  readonly needsRekey: (nowMs: number) => boolean;
  readonly getSendCounter: () => bigint;
  readonly getRecvCounter: () => bigint;
  readonly encryptFrame: (
    plaintext: Uint8Array,
    nowMs: number,
  ) => Result.Result<Uint8Array, ProfileSigmaFrameError>;
  readonly decryptFrame: (
    frame: Uint8Array,
    nowMs: number,
  ) => Result.Result<Uint8Array, ProfileSigmaFrameError>;
}

export interface ProfileBackupKdfParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

export interface ProfileBackupDecryptResult {
  readonly version: number;
  readonly createdAtMs: number;
  readonly kdf: ProfileBackupKdfParams;
  readonly plaintext: Uint8Array;
}

export function u16be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`u16be out of range: ${value}`);
  }
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, false);
  return out;
}

export function u32be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`u32be out of range: ${value}`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

export function u64be(value: number | bigint): Uint8Array {
  const big = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (
    (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) ||
    big < 0n ||
    big > 0xffffffffffffffffn
  ) {
    throw new RangeError(`u64be out of range: ${String(value)}`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, big, false);
  return out;
}

export function concatBytes(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function lp(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === "string" ? UTF8_ENCODER.encode(input) : input;
  return concatBytes(u32be(bytes.byteLength), bytes);
}

function sha256Bytes(data: Uint8Array | string): Uint8Array {
  return Uint8Array.from(NodeCrypto.createHash("sha256").update(data).digest());
}

export function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new RangeError("Invalid hex string");
  }
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function base64ToBytes(encoded: string): Uint8Array {
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new RangeError("Invalid base64 string");
  }
  const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
  if (bytesToBase64(bytes) !== encoded) {
    throw new RangeError("Non-canonical base64 string");
  }
  return bytes;
}

export function tryBase64ToBytes(encoded: string): Uint8Array | null {
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    return null;
  }
  try {
    const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
    return bytesToBase64(bytes) === encoded ? bytes : null;
  } catch {
    return null;
  }
}

export function formatHlc(hlcWall: number, hlcCnt: number): string {
  if (!Number.isSafeInteger(hlcWall) || hlcWall < 0) {
    throw new RangeError(`Invalid hlcWall: ${hlcWall}`);
  }
  if (!Number.isInteger(hlcCnt) || hlcCnt < 0 || hlcCnt > 9999) {
    throw new RangeError(`Invalid hlcCnt: ${hlcCnt}`);
  }
  return `${String(hlcWall).padStart(13, "0")}-${String(hlcCnt).padStart(4, "0")}`;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(",")}}`;
}

export function computeContentHash(value: Uint8Array | null, deleted: number): string {
  if (deleted > 0 || value === null) {
    return sha256Hex(new Uint8Array(0));
  }
  return sha256Hex(value);
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function extractRaw32FromSpki(spkiDer: Buffer, expectedPrefix: Uint8Array): Uint8Array {
  if (spkiDer.byteLength !== 44) {
    throw new RangeError(`Unexpected SPKI length: ${spkiDer.byteLength}`);
  }
  for (let i = 0; i < expectedPrefix.byteLength; i += 1) {
    if (spkiDer[i] !== expectedPrefix[i]) {
      throw new RangeError("Unexpected SPKI key prefix");
    }
  }
  return Uint8Array.from(spkiDer.subarray(12, 44));
}

export function parseRaw32PublicKey(key: Uint8Array | string): Uint8Array | null {
  if (key instanceof Uint8Array) {
    return key.byteLength === 32 ? Uint8Array.from(key) : null;
  }
  const trimmed = key.trim();
  if (HEX_64_PATTERN.test(trimmed)) {
    return hexToBytes(trimmed);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    return null;
  }
  const decoded = tryBase64ToBytes(trimmed);
  return decoded !== null && decoded.byteLength === 32 ? decoded : null;
}

function createEd25519PublicKeyObject(key: Uint8Array | string): NodeCrypto.KeyObject | null {
  const raw = parseRaw32PublicKey(key);
  if (raw === null) return null;
  try {
    return NodeCrypto.createPublicKey({
      key: Buffer.from(concatBytes(ED25519_SPKI_PREFIX, raw)),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
}

function createX25519PublicKeyObject(key: Uint8Array | string): NodeCrypto.KeyObject | null {
  const raw = parseRaw32PublicKey(key);
  if (raw === null) return null;
  try {
    return NodeCrypto.createPublicKey({
      key: Buffer.from(concatBytes(X25519_SPKI_PREFIX, raw)),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
}

function createPrivateKeyObject(privDer: Uint8Array): NodeCrypto.KeyObject {
  return NodeCrypto.createPrivateKey({
    key: Buffer.from(privDer.buffer, privDer.byteOffset, privDer.byteLength),
    format: "der",
    type: "pkcs8",
  });
}

export function deriveMemberKeysFromPrivateDer(
  signPrivDer: Uint8Array,
  encPrivDer: Uint8Array,
): MemberKeyPair {
  const signPriv = createPrivateKeyObject(signPrivDer);
  const encPriv = createPrivateKeyObject(encPrivDer);
  if (signPriv.asymmetricKeyType !== "ed25519") {
    throw new RangeError("Signing private key must be Ed25519");
  }
  if (encPriv.asymmetricKeyType !== "x25519") {
    throw new RangeError("Encryption private key must be X25519");
  }
  const signSpki = NodeCrypto.createPublicKey(signPriv).export({ type: "spki", format: "der" });
  const encSpki = NodeCrypto.createPublicKey(encPriv).export({ type: "spki", format: "der" });
  const signPubRaw = extractRaw32FromSpki(signSpki, ED25519_SPKI_PREFIX);
  const encPubRaw = extractRaw32FromSpki(encSpki, X25519_SPKI_PREFIX);
  return {
    signPubRaw,
    signPubHex: bytesToHex(signPubRaw),
    signPubB64: bytesToBase64(signPubRaw),
    signPrivDer: Uint8Array.from(signPrivDer),
    encPubRaw,
    encPubHex: bytesToHex(encPubRaw),
    encPubB64: bytesToBase64(encPubRaw),
    encPrivDer: Uint8Array.from(encPrivDer),
  };
}

export function generateMemberKeys(): MemberKeyPair {
  const signPair = NodeCrypto.generateKeyPairSync("ed25519");
  const encPair = NodeCrypto.generateKeyPairSync("x25519");
  const signPrivDer = Uint8Array.from(signPair.privateKey.export({ type: "pkcs8", format: "der" }));
  const encPrivDer = Uint8Array.from(encPair.privateKey.export({ type: "pkcs8", format: "der" }));
  const signPubRaw = extractRaw32FromSpki(
    signPair.publicKey.export({ type: "spki", format: "der" }),
    ED25519_SPKI_PREFIX,
  );
  const encPubRaw = extractRaw32FromSpki(
    encPair.publicKey.export({ type: "spki", format: "der" }),
    X25519_SPKI_PREFIX,
  );
  return {
    signPubRaw,
    signPubHex: bytesToHex(signPubRaw),
    signPubB64: bytesToBase64(signPubRaw),
    signPrivDer,
    encPubRaw,
    encPubHex: bytesToHex(encPubRaw),
    encPubB64: bytesToBase64(encPubRaw),
    encPrivDer,
  };
}

export function generateEphemeralX25519KeyPair(): EphemeralX25519KeyPair {
  const pair = NodeCrypto.generateKeyPairSync("x25519");
  return {
    pubRaw: extractRaw32FromSpki(
      pair.publicKey.export({ type: "spki", format: "der" }),
      X25519_SPKI_PREFIX,
    ),
    privDer: Uint8Array.from(pair.privateKey.export({ type: "pkcs8", format: "der" })),
  };
}

function ed25519Sign(message: Uint8Array, signPrivDer: Uint8Array): Uint8Array {
  const privKey = createPrivateKeyObject(signPrivDer);
  return Uint8Array.from(NodeCrypto.sign(null, message, privKey));
}

function ed25519Verify(
  message: Uint8Array,
  signature: Uint8Array,
  signPubKey: Uint8Array | string,
): boolean {
  if (signature.byteLength !== 64) return false;
  const pubKey = createEd25519PublicKeyObject(signPubKey);
  if (pubKey === null) return false;
  try {
    return NodeCrypto.verify(null, message, pubKey, signature);
  } catch {
    return false;
  }
}

function entryPreimageBytes(input: EntrySignInput): Uint8Array {
  const sortedBlobs = [...input.blobHashes].sort(compareLex);
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.entry),
    u16be(input.envelopeVer),
    lp(input.profileId),
    lp(input.ns),
    lp(input.key),
    u32be(input.purgeGen),
    lp(formatHlc(input.hlcWall, input.hlcCnt)),
    lp(input.originMemberId),
    lp(input.originReplicaId),
    u64be(input.originSeq),
    u32be(input.schemaVer),
    u16be(input.deleted),
    lp(input.contentHash),
    u32be(sortedBlobs.length),
    ...sortedBlobs.map((hash) => lp(hash)),
  );
}

export function computeEntryId(input: EntrySignInput): string {
  return sha256Hex(entryPreimageBytes(input));
}

export function signEntry(
  input: EntrySignInput,
  signPrivDer: Uint8Array,
): { readonly entryId: string; readonly sig: Uint8Array } {
  const digest = sha256Bytes(entryPreimageBytes(input));
  return {
    entryId: bytesToHex(digest),
    sig: ed25519Sign(digest, signPrivDer),
  };
}

export function verifyEntry(
  input: EntrySignInput,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
  expectedEntryId?: string,
): boolean {
  if (input.envelopeVer !== PROFILE_SYNC_ENVELOPE_VERSION) return false;
  try {
    const digest = sha256Bytes(entryPreimageBytes(input));
    const entryId = bytesToHex(digest);
    if (expectedEntryId !== undefined && entryId !== expectedEntryId) {
      return false;
    }
    return ed25519Verify(digest, sig, signPubKey);
  } catch {
    return false;
  }
}

function withdrawPreimageBytes(input: WithdrawSignInput): Uint8Array {
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.withdraw),
    lp(input.profileId),
    lp(input.originMemberId),
    lp(input.originReplicaId),
    u64be(input.seqFrom),
    u64be(input.seqTo),
    u32be(input.replacementEntryIds.length),
    ...input.replacementEntryIds.map((entryId) => lp(entryId)),
  );
}

export function computeWithdrawId(input: WithdrawSignInput): string {
  return sha256Hex(withdrawPreimageBytes(input));
}

export function signWithdraw(
  input: WithdrawSignInput,
  signPrivDer: Uint8Array,
): { readonly withdrawId: string; readonly sig: Uint8Array } {
  const digest = sha256Bytes(withdrawPreimageBytes(input));
  return {
    withdrawId: bytesToHex(digest),
    sig: ed25519Sign(digest, signPrivDer),
  };
}

export function verifyWithdraw(
  input: WithdrawSignInput,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
  expectedWithdrawId?: string,
): boolean {
  try {
    const digest = sha256Bytes(withdrawPreimageBytes(input));
    const withdrawId = bytesToHex(digest);
    if (expectedWithdrawId !== undefined && withdrawId !== expectedWithdrawId) {
      return false;
    }
    return ed25519Verify(digest, sig, signPubKey);
  } catch {
    return false;
  }
}

function encodeOptionalWallMs(wallMs: number | undefined): Uint8Array {
  if (wallMs === undefined) {
    return Uint8Array.from([0]);
  }
  return concatBytes(Uint8Array.from([1]), u64be(wallMs));
}

function sigmaTranscriptBytes(input: SigmaTranscriptInput): Uint8Array {
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.sigmaHandshake),
    lp(input.role),
    lp(input.profileId),
    lp(input.ephPubI),
    lp(input.ephPubR),
    lp(input.memberI),
    lp(input.memberR),
    encodeOptionalWallMs(input.responderWallMs),
    encodeOptionalWallMs(input.initiatorWallMs),
  );
}

export function signSigmaTranscript(
  input: SigmaTranscriptInput,
  signPrivDer: Uint8Array,
): Uint8Array {
  return ed25519Sign(sigmaTranscriptBytes(input), signPrivDer);
}

export function verifySigmaTranscript(
  input: SigmaTranscriptInput,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
): boolean {
  try {
    return ed25519Verify(sigmaTranscriptBytes(input), sig, signPubKey);
  } catch {
    return false;
  }
}

export function computeRosterHash(
  activeMembers: ReadonlyArray<{
    readonly memberId: string;
    readonly signPubKey: string;
    readonly encPubKey: string;
  }>,
): string {
  const sorted = [...activeMembers].sort((left, right) =>
    compareLex(left.memberId, right.memberId),
  );
  return sha256Hex(
    concatBytes(
      lp("onicode-profile-roster-v1"),
      u32be(sorted.length),
      ...sorted.flatMap((member) => [
        lp(member.memberId),
        lp(member.signPubKey),
        lp(member.encPubKey),
      ]),
    ),
  );
}

function encodeCanonicalWraps(wraps: ReadonlyArray<RelayWrapEntry>): Uint8Array {
  const sorted = [...wraps].sort((left, right) => compareLex(left.memberId, right.memberId));
  return concatBytes(
    u32be(sorted.length),
    ...sorted.flatMap((wrap) => [
      lp(wrap.memberId),
      lp(wrap.ephPubB64),
      lp(wrap.ivB64),
      lp(wrap.ctB64),
      lp(wrap.tagB64),
    ]),
  );
}

function relayWrapPreimageBytes(input: RelayWrapSignInput): Uint8Array {
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.relayWrap),
    lp(input.profileId),
    lp(input.senderMemberId),
    u32be(input.gen),
    u32be(input.rev),
    lp(input.rosterHash),
    encodeCanonicalWraps(input.wraps),
  );
}

export function computeRelayWrapDigest(input: RelayWrapSignInput): string {
  return sha256Hex(relayWrapPreimageBytes(input));
}

export function signRelayWrap(
  input: RelayWrapSignInput,
  signPrivDer: Uint8Array,
): { readonly digest: string; readonly sig: Uint8Array } {
  const digest = sha256Bytes(relayWrapPreimageBytes(input));
  return {
    digest: bytesToHex(digest),
    sig: ed25519Sign(digest, signPrivDer),
  };
}

export function verifyRelayWrap(
  input: RelayWrapSignInput,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
  expectedDigest?: string,
): boolean {
  try {
    const digest = sha256Bytes(relayWrapPreimageBytes(input));
    const digestHex = bytesToHex(digest);
    if (expectedDigest !== undefined && digestHex !== expectedDigest) {
      return false;
    }
    return ed25519Verify(digest, sig, signPubKey);
  } catch {
    return false;
  }
}

function encodeCanonicalHeadObjects(objects: ReadonlyArray<RelayHeadObjectRef>): Uint8Array {
  const sorted = [...objects].sort(
    (left, right) => compareLex(left.path, right.path) || compareLex(left.objId, right.objId),
  );
  return concatBytes(
    u32be(sorted.length),
    ...sorted.flatMap((item) => [lp(item.path), lp(item.objId), lp(item.sha256Ct)]),
  );
}

function encodeCanonicalPeerHeads(peerHeads: ReadonlyArray<RelayPeerHeadRef>): Uint8Array {
  const sorted = [...peerHeads].sort((left, right) => compareLex(left.memberId, right.memberId));
  return concatBytes(
    u32be(sorted.length),
    ...sorted.flatMap((peer) => [lp(peer.memberId), u64be(peer.headSeq), lp(peer.headHash)]),
  );
}

function relayHeadPreimageBytes(input: RelayHeadSignInput): Uint8Array {
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.relayHead),
    lp(input.profileId),
    lp(input.memberId),
    u64be(input.headSeq),
    lp(input.prevHeadHash),
    u64be(input.originSeqHi),
    u32be(input.keyGen),
    u32be(input.keyRev),
    lp(encodeCanonicalHeadObjects(input.objects)),
    lp(encodeCanonicalPeerHeads(input.peerHeads)),
  );
}

export function computeRelayHeadDigest(input: RelayHeadSignInput): string {
  return sha256Hex(relayHeadPreimageBytes(input));
}

export function signRelayHead(
  input: RelayHeadSignInput,
  signPrivDer: Uint8Array,
): { readonly headHash: string; readonly sig: Uint8Array } {
  const digest = sha256Bytes(relayHeadPreimageBytes(input));
  return {
    headHash: bytesToHex(digest),
    sig: ed25519Sign(digest, signPrivDer),
  };
}

export function verifyRelayHead(
  input: RelayHeadSignInput,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
  expectedHeadHash?: string,
): boolean {
  try {
    const digest = sha256Bytes(relayHeadPreimageBytes(input));
    const headHash = bytesToHex(digest);
    if (expectedHeadHash !== undefined && headHash !== expectedHeadHash) {
      return false;
    }
    return ed25519Verify(digest, sig, signPubKey);
  } catch {
    return false;
  }
}

function sessionVoucherPreimageBytes(voucher: ProfileSyncSessionVoucher): Uint8Array {
  const sortedScopes = [...voucher.scopes].sort(compareLex);
  return concatBytes(
    lp(PROFILE_SYNC_SIGNATURE_DOMAINS.sessionVoucher),
    u32be(voucher.v),
    lp(voucher.profileId),
    lp(voucher.voucherMemberId),
    lp(voucher.targetMemberId),
    lp(voucher.targetEnvironmentId),
    lp(voucher.nonce),
    lp(voucher.clientLabel),
    lp(voucher.sourceSessionId ?? ""),
    u32be(sortedScopes.length),
    ...sortedScopes.map((scope) => lp(scope)),
    u64be(voucher.issuedAtMs),
    u64be(voucher.expiresAtMs),
  );
}

export function signSessionVoucher(
  voucher: ProfileSyncSessionVoucher,
  signPrivDer: Uint8Array,
): Uint8Array {
  return ed25519Sign(sha256Bytes(sessionVoucherPreimageBytes(voucher)), signPrivDer);
}

export function verifySessionVoucher(
  voucher: ProfileSyncSessionVoucher,
  sig: Uint8Array,
  signPubKey: Uint8Array | string,
): boolean {
  try {
    return ed25519Verify(sha256Bytes(sessionVoucherPreimageBytes(voucher)), sig, signPubKey);
  } catch {
    return false;
  }
}

export function deriveSigmaSessionKeys(input: {
  readonly myEphPrivDer: Uint8Array;
  readonly peerEphPubRaw: Uint8Array;
  readonly profileId: string;
  readonly ephPubI: Uint8Array;
  readonly ephPubR: Uint8Array;
  readonly memberI: string;
  readonly memberR: string;
  readonly responderWallMs?: number;
  readonly initiatorWallMs?: number;
}): Result.Result<SigmaSessionKeys, ProfileSigmaFrameError> {
  try {
    const peerKey = createX25519PublicKeyObject(input.peerEphPubRaw);
    if (peerKey === null) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "key_derivation_failed",
          detail: "Peer ephemeral X25519 public key must be 32 bytes.",
        }),
      );
    }
    const myPriv = createPrivateKeyObject(input.myEphPrivDer);
    const sharedSecret = NodeCrypto.diffieHellman({
      privateKey: myPriv,
      publicKey: peerKey,
    });
    const transcriptHash = sha256Bytes(
      concatBytes(
        lp(PROFILE_SYNC_SIGNATURE_DOMAINS.sigmaHandshake),
        lp(input.profileId),
        lp(input.ephPubI),
        lp(input.ephPubR),
        lp(input.memberI),
        lp(input.memberR),
        encodeOptionalWallMs(input.responderWallMs),
        encodeOptionalWallMs(input.initiatorWallMs),
      ),
    );
    const keyI2R = new Uint8Array(
      NodeCrypto.hkdfSync(
        "sha256",
        sharedSecret,
        transcriptHash,
        concatBytes(lp(SIGMA_KEY_I2R_DOMAIN), lp(input.profileId)),
        32,
      ),
    );
    const keyR2I = new Uint8Array(
      NodeCrypto.hkdfSync(
        "sha256",
        sharedSecret,
        transcriptHash,
        concatBytes(lp(SIGMA_KEY_R2I_DOMAIN), lp(input.profileId)),
        32,
      ),
    );
    return Result.succeed({ keyI2R, keyR2I, transcriptHash });
  } catch (cause) {
    return Result.fail(
      new ProfileSigmaFrameError({
        reason: "key_derivation_failed",
        detail: "Failed to derive SIGMA-I directional session keys.",
        cause,
      }),
    );
  }
}

function buildSigmaNonce(counter: bigint): Uint8Array {
  const nonce = new Uint8Array(GCM_IV_BYTES);
  new DataView(nonce.buffer).setBigUint64(4, counter, false);
  return nonce;
}

function buildSigmaFrameAad(
  profileId: string,
  direction: "i2r" | "r2i",
  transcriptHash: Uint8Array,
  counter: bigint,
): Uint8Array {
  return concatBytes(
    lp(SIGMA_FRAME_AAD_DOMAIN),
    lp(profileId),
    lp(direction),
    lp(transcriptHash),
    u64be(counter),
  );
}

export function createSigmaSessionFramer(options: {
  readonly role: "initiator" | "responder";
  readonly keyI2R: Uint8Array;
  readonly keyR2I: Uint8Array;
  readonly profileId: string;
  readonly transcriptHash: Uint8Array;
  readonly createdAtMs: number;
  readonly maxFrames?: number;
  readonly maxAgeMs?: number;
}): SigmaSessionFramer {
  const sendKey = options.role === "initiator" ? options.keyI2R : options.keyR2I;
  const recvKey = options.role === "initiator" ? options.keyR2I : options.keyI2R;
  const sendDir: "i2r" | "r2i" = options.role === "initiator" ? "i2r" : "r2i";
  const recvDir: "i2r" | "r2i" = options.role === "initiator" ? "r2i" : "i2r";
  const maxFrames = BigInt(options.maxFrames ?? SIGMA_REKEY_MAX_FRAMES);
  const maxAgeMs = options.maxAgeMs ?? SIGMA_REKEY_MAX_AGE_MS;

  let sendCounter = 0n;
  let recvCounter = 0n;

  const needsRekey = (nowMs: number): boolean =>
    sendCounter >= maxFrames || recvCounter >= maxFrames || nowMs - options.createdAtMs >= maxAgeMs;

  const encryptFrame = (
    plaintext: Uint8Array,
    nowMs: number,
  ): Result.Result<Uint8Array, ProfileSigmaFrameError> => {
    if (sendCounter >= maxFrames || nowMs - options.createdAtMs >= maxAgeMs) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "rekey_required",
          detail: "SIGMA-I session reached its frame or lifetime rekey threshold.",
        }),
      );
    }
    try {
      const counter = sendCounter;
      const nonce = buildSigmaNonce(counter);
      const aad = buildSigmaFrameAad(options.profileId, sendDir, options.transcriptHash, counter);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", sendKey, nonce);
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      sendCounter = counter + 1n;
      return Result.succeed(
        concatBytes(u64be(counter), Uint8Array.from(tag), Uint8Array.from(encrypted)),
      );
    } catch (cause) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "invalid_frame",
          detail: "Failed to encrypt SIGMA-I frame.",
          cause,
        }),
      );
    }
  };

  const decryptFrame = (
    frame: Uint8Array,
    nowMs: number,
  ): Result.Result<Uint8Array, ProfileSigmaFrameError> => {
    if (recvCounter >= maxFrames || nowMs - options.createdAtMs >= maxAgeMs) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "rekey_required",
          detail: "SIGMA-I session reached its frame or lifetime rekey threshold.",
        }),
      );
    }
    if (frame.byteLength < SIGMA_FRAME_HEADER_BYTES) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "invalid_frame",
          detail: "SIGMA-I frame is shorter than the required header.",
        }),
      );
    }
    const counter = new DataView(frame.buffer, frame.byteOffset, 8).getBigUint64(0, false);
    if (counter !== recvCounter) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "nonce_mismatch",
          detail: "SIGMA-I frame counter does not match the expected monotonic sequence.",
        }),
      );
    }
    const tag = frame.subarray(8, 8 + GCM_TAG_BYTES);
    const ciphertext = frame.subarray(8 + GCM_TAG_BYTES);
    const nonce = buildSigmaNonce(counter);
    const aad = buildSigmaFrameAad(options.profileId, recvDir, options.transcriptHash, counter);
    try {
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", recvKey, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      recvCounter = counter + 1n;
      return Result.succeed(Uint8Array.from(plaintext));
    } catch (cause) {
      return Result.fail(
        new ProfileSigmaFrameError({
          reason: "authentication_failed",
          detail: "SIGMA-I frame authentication failed.",
          cause,
        }),
      );
    }
  };

  return {
    role: options.role,
    needsRekey,
    getSendCounter: () => sendCounter,
    getRecvCounter: () => recvCounter,
    encryptFrame,
    decryptFrame,
  };
}

export function deriveRelayObjectKey(skM: Uint8Array, objId: string): Uint8Array {
  if (skM.byteLength !== 32) {
    throw new RangeError("Relay sender key SK_M must be 32 bytes.");
  }
  return new Uint8Array(
    NodeCrypto.hkdfSync(
      "sha256",
      skM,
      UTF8_ENCODER.encode(objId),
      UTF8_ENCODER.encode(RELAY_OBJECT_KEY_INFO),
      32,
    ),
  );
}

function buildRelayObjectAad(
  profileId: string,
  senderMemberId: string,
  gen: number,
  objId: string,
): Uint8Array {
  return concatBytes(
    lp(RELAY_OBJECT_AAD_DOMAIN),
    lp(profileId),
    lp(senderMemberId),
    u32be(gen),
    lp(objId),
  );
}

export function encryptRelayObject(input: {
  readonly skM: Uint8Array;
  readonly profileId: string;
  readonly senderMemberId: string;
  readonly gen: number;
  readonly objId: string;
  readonly plaintext: Uint8Array;
  readonly iv?: Uint8Array;
}): Result.Result<Uint8Array, ProfileRelayCryptoError> {
  if (input.skM.byteLength !== 32) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay sender key SK_M must be 32 bytes.",
      }),
    );
  }
  const iv = input.iv ?? Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
  if (iv.byteLength !== GCM_IV_BYTES) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay object IV must be 12 bytes.",
      }),
    );
  }
  try {
    const objKey = deriveRelayObjectKey(input.skM, input.objId);
    const aad = buildRelayObjectAad(input.profileId, input.senderMemberId, input.gen, input.objId);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", objKey, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Result.succeed(concatBytes(iv, Uint8Array.from(tag), Uint8Array.from(ciphertext)));
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "encrypt_failed",
        detail: "Failed to encrypt relay object.",
        cause,
      }),
    );
  }
}

export function decryptRelayObject(input: {
  readonly skM: Uint8Array;
  readonly profileId: string;
  readonly senderMemberId: string;
  readonly gen: number;
  readonly objId: string;
  readonly packet: Uint8Array;
}): Result.Result<Uint8Array, ProfileRelayCryptoError> {
  if (input.skM.byteLength !== 32 || input.packet.byteLength < GCM_IV_BYTES + GCM_TAG_BYTES) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay object key or packet length is invalid.",
      }),
    );
  }
  try {
    const objKey = deriveRelayObjectKey(input.skM, input.objId);
    const iv = input.packet.subarray(0, GCM_IV_BYTES);
    const tag = input.packet.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
    const ciphertext = input.packet.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
    const aad = buildRelayObjectAad(input.profileId, input.senderMemberId, input.gen, input.objId);
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", objKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return Result.succeed(Uint8Array.from(plaintext));
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "decrypt_failed",
        detail: "Failed to authenticate or decrypt relay object.",
        cause,
      }),
    );
  }
}

function buildRelayBlobAad(profileId: string, objId: string, sha256Plaintext: string): Uint8Array {
  return concatBytes(lp(RELAY_BLOB_AAD_DOMAIN), lp(profileId), lp(objId), lp(sha256Plaintext));
}

export function encryptRelayBlob(input: {
  readonly profileId: string;
  readonly objId: string;
  readonly plaintext: Uint8Array;
  readonly blobCek?: Uint8Array;
  readonly iv?: Uint8Array;
}): Result.Result<
  {
    readonly blobCek: Uint8Array;
    readonly sha256Plaintext: string;
    readonly packet: Uint8Array;
  },
  ProfileRelayCryptoError
> {
  const blobCek = input.blobCek ?? Uint8Array.from(NodeCrypto.randomBytes(32));
  const iv = input.iv ?? Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
  if (blobCek.byteLength !== 32 || iv.byteLength !== GCM_IV_BYTES) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay blob CEK must be 32 bytes and IV must be 12 bytes.",
      }),
    );
  }
  try {
    const sha256Plaintext = sha256Hex(input.plaintext);
    const aad = buildRelayBlobAad(input.profileId, input.objId, sha256Plaintext);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", blobCek, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Result.succeed({
      blobCek: Uint8Array.from(blobCek),
      sha256Plaintext,
      packet: concatBytes(iv, Uint8Array.from(tag), Uint8Array.from(ciphertext)),
    });
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "encrypt_failed",
        detail: "Failed to encrypt relay blob.",
        cause,
      }),
    );
  }
}

export function decryptRelayBlob(input: {
  readonly profileId: string;
  readonly objId: string;
  readonly expectedSha256Plaintext: string;
  readonly blobCek: Uint8Array;
  readonly packet: Uint8Array;
}): Result.Result<Uint8Array, ProfileRelayCryptoError> {
  if (input.blobCek.byteLength !== 32 || input.packet.byteLength < GCM_IV_BYTES + GCM_TAG_BYTES) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay blob CEK or packet length is invalid.",
      }),
    );
  }
  try {
    const iv = input.packet.subarray(0, GCM_IV_BYTES);
    const tag = input.packet.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
    const ciphertext = input.packet.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
    const aad = buildRelayBlobAad(input.profileId, input.objId, input.expectedSha256Plaintext);
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", input.blobCek, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Uint8Array.from(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]),
    );
    if (sha256Hex(plaintext) !== input.expectedSha256Plaintext) {
      return Result.fail(
        new ProfileRelayCryptoError({
          reason: "hash_mismatch",
          detail: "Decrypted relay blob plaintext does not match expected SHA-256.",
        }),
      );
    }
    return Result.succeed(plaintext);
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "decrypt_failed",
        detail: "Failed to authenticate or decrypt relay blob.",
        cause,
      }),
    );
  }
}

function buildWrapSalt(
  profileId: string,
  senderMemberId: string,
  recipientMemberId: string,
  gen: number,
): Uint8Array {
  return concatBytes(lp(profileId), lp(senderMemberId), lp(recipientMemberId), u32be(gen));
}

function buildWrapAad(
  profileId: string,
  senderMemberId: string,
  recipientMemberId: string,
  gen: number,
  ephPubRaw: Uint8Array,
): Uint8Array {
  return concatBytes(
    lp(RELAY_WRAP_AAD_DOMAIN),
    lp(profileId),
    lp(senderMemberId),
    lp(recipientMemberId),
    u32be(gen),
    lp(ephPubRaw),
  );
}

export function wrapRelaySenderKey(input: {
  readonly skM: Uint8Array;
  readonly recipientEncPubKey: Uint8Array | string;
  readonly profileId: string;
  readonly senderMemberId: string;
  readonly recipientMemberId: string;
  readonly gen: number;
  readonly iv?: Uint8Array;
}): Result.Result<RelayWrapEntry, ProfileRelayCryptoError> {
  if (input.skM.byteLength !== 32) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay sender key SK_M must be 32 bytes.",
      }),
    );
  }
  const recipientKey = createX25519PublicKeyObject(input.recipientEncPubKey);
  if (recipientKey === null) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Recipient X25519 public key is invalid.",
      }),
    );
  }
  const iv = input.iv ?? Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
  if (iv.byteLength !== GCM_IV_BYTES) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "invalid_input",
        detail: "Relay wrap IV must be 12 bytes.",
      }),
    );
  }
  try {
    const ephemeral = generateEphemeralX25519KeyPair();
    const shared = NodeCrypto.diffieHellman({
      privateKey: createPrivateKeyObject(ephemeral.privDer),
      publicKey: recipientKey,
    });
    const wrapKey = new Uint8Array(
      NodeCrypto.hkdfSync(
        "sha256",
        shared,
        buildWrapSalt(input.profileId, input.senderMemberId, input.recipientMemberId, input.gen),
        UTF8_ENCODER.encode(RELAY_WRAP_KEY_INFO),
        32,
      ),
    );
    const aad = buildWrapAad(
      input.profileId,
      input.senderMemberId,
      input.recipientMemberId,
      input.gen,
      ephemeral.pubRaw,
    );
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", wrapKey, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(input.skM), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Result.succeed({
      memberId: input.recipientMemberId,
      ephPubB64: bytesToBase64(ephemeral.pubRaw),
      ivB64: bytesToBase64(iv),
      ctB64: bytesToBase64(Uint8Array.from(ct)),
      tagB64: bytesToBase64(Uint8Array.from(tag)),
    });
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "wrap_failed",
        detail: "Failed to wrap relay sender key.",
        cause,
      }),
    );
  }
}

export function unwrapRelaySenderKey(input: {
  readonly wrap: RelayWrapEntry;
  readonly recipientEncPrivDer: Uint8Array;
  readonly profileId: string;
  readonly senderMemberId: string;
  readonly gen: number;
}): Result.Result<Uint8Array, ProfileRelayCryptoError> {
  try {
    const ephPubRaw = parseRaw32PublicKey(input.wrap.ephPubB64);
    if (ephPubRaw === null) {
      return Result.fail(
        new ProfileRelayCryptoError({
          reason: "unwrap_failed",
          detail: "Wrapped key ephemeral public key is invalid.",
        }),
      );
    }
    const ephPubObj = createX25519PublicKeyObject(ephPubRaw);
    if (ephPubObj === null) {
      return Result.fail(
        new ProfileRelayCryptoError({
          reason: "unwrap_failed",
          detail: "Wrapped key ephemeral public key could not be decoded.",
        }),
      );
    }
    const iv = base64ToBytes(input.wrap.ivB64);
    const ct = base64ToBytes(input.wrap.ctB64);
    const tag = base64ToBytes(input.wrap.tagB64);
    if (iv.byteLength !== GCM_IV_BYTES || tag.byteLength !== GCM_TAG_BYTES) {
      return Result.fail(
        new ProfileRelayCryptoError({
          reason: "unwrap_failed",
          detail: "Wrapped key IV or tag length is invalid.",
        }),
      );
    }
    const shared = NodeCrypto.diffieHellman({
      privateKey: createPrivateKeyObject(input.recipientEncPrivDer),
      publicKey: ephPubObj,
    });
    const wrapKey = new Uint8Array(
      NodeCrypto.hkdfSync(
        "sha256",
        shared,
        buildWrapSalt(input.profileId, input.senderMemberId, input.wrap.memberId, input.gen),
        UTF8_ENCODER.encode(RELAY_WRAP_KEY_INFO),
        32,
      ),
    );
    const aad = buildWrapAad(
      input.profileId,
      input.senderMemberId,
      input.wrap.memberId,
      input.gen,
      ephPubRaw,
    );
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", wrapKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const skM = Uint8Array.from(Buffer.concat([decipher.update(ct), decipher.final()]));
    if (skM.byteLength !== 32) {
      return Result.fail(
        new ProfileRelayCryptoError({
          reason: "unwrap_failed",
          detail: "Unwrapped relay sender key does not have length 32 bytes.",
        }),
      );
    }
    return Result.succeed(skM);
  } catch (cause) {
    return Result.fail(
      new ProfileRelayCryptoError({
        reason: "unwrap_failed",
        detail: "Failed to unwrap relay sender key.",
        cause,
      }),
    );
  }
}

function buildCredentialEnvelopeAad(
  profileId: string,
  key: string,
  senderMemberId: string,
): Uint8Array {
  return concatBytes(
    lp(CREDENTIAL_ENVELOPE_AAD_DOMAIN),
    lp(profileId),
    lp(key),
    lp(senderMemberId),
  );
}

function buildCredentialWrapSalt(
  profileId: string,
  senderMemberId: string,
  recipientMemberId: string,
  key: string,
): Uint8Array {
  return concatBytes(lp(profileId), lp(senderMemberId), lp(recipientMemberId), lp(key));
}

function buildCredentialWrapAad(
  profileId: string,
  senderMemberId: string,
  recipientMemberId: string,
  key: string,
  ephPubRaw: Uint8Array,
): Uint8Array {
  return concatBytes(
    lp(CREDENTIAL_WRAP_AAD_DOMAIN),
    lp(profileId),
    lp(senderMemberId),
    lp(recipientMemberId),
    lp(key),
    lp(ephPubRaw),
  );
}

/**
 * Encrypts a credential payload under a fresh random 32-byte CEK (AES-256-GCM) and wraps
 * that CEK independently to every active profile member's static X25519 public key.
 * Plaintext secrets never sit in `profile.sqlite` or on relays.
 */
export function encryptCredentialEnvelope(input: {
  readonly profileId: string;
  readonly key: string;
  readonly senderMemberId: string;
  readonly rosterHash: string;
  readonly plaintext: Uint8Array;
  readonly recipients: ReadonlyArray<{
    readonly memberId: string;
    readonly encPubKey: Uint8Array | string;
  }>;
}): Result.Result<EncryptedCredentialEnvelope, ProfileCryptoError> {
  if (input.recipients.length === 0) {
    return Result.fail(
      new ProfileCryptoError({
        operation: "encryptCredentialEnvelope",
        detail: "At least one recipient is required.",
      }),
    );
  }
  try {
    const cek = Uint8Array.from(NodeCrypto.randomBytes(32));
    const iv = Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
    const aad = buildCredentialEnvelopeAad(input.profileId, input.key, input.senderMemberId);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", cek, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const sortedRecipients = [...input.recipients].sort((a, b) =>
      compareLex(a.memberId, b.memberId),
    );
    const wraps: Array<CredentialWrapEntry> = [];
    for (const recipient of sortedRecipients) {
      const recipientKey = createX25519PublicKeyObject(recipient.encPubKey);
      if (recipientKey === null) {
        return Result.fail(
          new ProfileCryptoError({
            operation: "encryptCredentialEnvelope",
            detail: `Invalid X25519 public key for member ${recipient.memberId}.`,
          }),
        );
      }
      const ephemeral = generateEphemeralX25519KeyPair();
      const wrapIv = Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
      const shared = NodeCrypto.diffieHellman({
        privateKey: createPrivateKeyObject(ephemeral.privDer),
        publicKey: recipientKey,
      });
      const wrapKey = new Uint8Array(
        NodeCrypto.hkdfSync(
          "sha256",
          shared,
          buildCredentialWrapSalt(
            input.profileId,
            input.senderMemberId,
            recipient.memberId,
            input.key,
          ),
          UTF8_ENCODER.encode(CREDENTIAL_WRAP_KEY_INFO),
          32,
        ),
      );
      const wrapAad = buildCredentialWrapAad(
        input.profileId,
        input.senderMemberId,
        recipient.memberId,
        input.key,
        ephemeral.pubRaw,
      );
      const wrapCipher = NodeCrypto.createCipheriv("aes-256-gcm", wrapKey, wrapIv);
      wrapCipher.setAAD(wrapAad);
      const wrapCt = Buffer.concat([wrapCipher.update(cek), wrapCipher.final()]);
      const wrapTag = wrapCipher.getAuthTag();
      wraps.push({
        memberId: recipient.memberId,
        ephPubB64: bytesToBase64(ephemeral.pubRaw),
        ivB64: bytesToBase64(wrapIv),
        ctB64: bytesToBase64(Uint8Array.from(wrapCt)),
        tagB64: bytesToBase64(Uint8Array.from(wrapTag)),
      });
    }

    return Result.succeed({
      v: 1,
      senderMemberId: input.senderMemberId,
      rosterHash: input.rosterHash,
      ivB64: bytesToBase64(iv),
      ctB64: bytesToBase64(Uint8Array.from(ct)),
      tagB64: bytesToBase64(Uint8Array.from(tag)),
      wraps,
    });
  } catch (cause) {
    return Result.fail(
      new ProfileCryptoError({
        operation: "encryptCredentialEnvelope",
        detail: "Failed to encrypt credential envelope.",
        cause,
      }),
    );
  }
}

export function decryptCredentialEnvelope(input: {
  readonly profileId: string;
  readonly key: string;
  readonly envelope: EncryptedCredentialEnvelope;
  readonly recipientMemberId: string;
  readonly recipientEncPrivDer: Uint8Array;
}): Result.Result<Uint8Array, ProfileCryptoError> {
  if (input.envelope.v !== 1) {
    return Result.fail(
      new ProfileCryptoError({
        operation: "decryptCredentialEnvelope",
        detail: `Unsupported credential envelope version: ${String(input.envelope.v)}`,
      }),
    );
  }
  const wrap = input.envelope.wraps.find((entry) => entry.memberId === input.recipientMemberId);
  if (wrap === undefined) {
    return Result.fail(
      new ProfileCryptoError({
        operation: "decryptCredentialEnvelope",
        detail: `Credential envelope has no key wrap for member ${input.recipientMemberId}.`,
      }),
    );
  }
  try {
    const ephPubRaw = parseRaw32PublicKey(wrap.ephPubB64);
    const ephPubObj = ephPubRaw !== null ? createX25519PublicKeyObject(ephPubRaw) : null;
    if (ephPubRaw === null || ephPubObj === null) {
      return Result.fail(
        new ProfileCryptoError({
          operation: "decryptCredentialEnvelope",
          detail: "Credential wrap ephemeral public key is invalid.",
        }),
      );
    }
    const wrapIv = base64ToBytes(wrap.ivB64);
    const wrapCt = base64ToBytes(wrap.ctB64);
    const wrapTag = base64ToBytes(wrap.tagB64);
    if (wrapIv.byteLength !== GCM_IV_BYTES || wrapTag.byteLength !== GCM_TAG_BYTES) {
      return Result.fail(
        new ProfileCryptoError({
          operation: "decryptCredentialEnvelope",
          detail: "Credential wrap IV or tag length is invalid.",
        }),
      );
    }
    const shared = NodeCrypto.diffieHellman({
      privateKey: createPrivateKeyObject(input.recipientEncPrivDer),
      publicKey: ephPubObj,
    });
    const wrapKey = new Uint8Array(
      NodeCrypto.hkdfSync(
        "sha256",
        shared,
        buildCredentialWrapSalt(
          input.profileId,
          input.envelope.senderMemberId,
          input.recipientMemberId,
          input.key,
        ),
        UTF8_ENCODER.encode(CREDENTIAL_WRAP_KEY_INFO),
        32,
      ),
    );
    const wrapAad = buildCredentialWrapAad(
      input.profileId,
      input.envelope.senderMemberId,
      input.recipientMemberId,
      input.key,
      ephPubRaw,
    );
    const wrapDecipher = NodeCrypto.createDecipheriv("aes-256-gcm", wrapKey, wrapIv);
    wrapDecipher.setAAD(wrapAad);
    wrapDecipher.setAuthTag(wrapTag);
    const cek = Uint8Array.from(Buffer.concat([wrapDecipher.update(wrapCt), wrapDecipher.final()]));
    if (cek.byteLength !== 32) {
      return Result.fail(
        new ProfileCryptoError({
          operation: "decryptCredentialEnvelope",
          detail: "Unwrapped credential CEK length is invalid.",
        }),
      );
    }

    const iv = base64ToBytes(input.envelope.ivB64);
    const ct = base64ToBytes(input.envelope.ctB64);
    const tag = base64ToBytes(input.envelope.tagB64);
    if (iv.byteLength !== GCM_IV_BYTES || tag.byteLength !== GCM_TAG_BYTES) {
      return Result.fail(
        new ProfileCryptoError({
          operation: "decryptCredentialEnvelope",
          detail: "Credential envelope IV or tag length is invalid.",
        }),
      );
    }
    const aad = buildCredentialEnvelopeAad(
      input.profileId,
      input.key,
      input.envelope.senderMemberId,
    );
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", cek, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Uint8Array.from(Buffer.concat([decipher.update(ct), decipher.final()]));
    return Result.succeed(plaintext);
  } catch (cause) {
    return Result.fail(
      new ProfileCryptoError({
        operation: "decryptCredentialEnvelope",
        detail: "Failed to decrypt credential envelope.",
        cause,
      }),
    );
  }
}

function isValidScryptParams(params: ProfileBackupKdfParams): boolean {
  const { N, r, p } = params;
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 1024 || N > 1 << 18 || (N & (N - 1)) !== 0) return false;
  if (r < 1 || r > 32 || p < 1 || p > 8) return false;
  // OpenSSL scrypt requires roughly 128 * N * r bytes; enforce ceiling below maxmem.
  return 128 * N * r <= PROFILE_BACKUP_SCRYPT_MAXMEM - 1024 * 1024;
}

const deriveBackupKey = Effect.fn("ProfileSync.deriveBackupKey")(
  (passphrase: string, salt: Uint8Array, kdf: ProfileBackupKdfParams) =>
    Effect.callback<Uint8Array, ProfileBackupDecryptError>((resume) => {
      NodeCrypto.scrypt(
        passphrase.normalize("NFKC"),
        salt,
        32,
        {
          N: kdf.N,
          r: kdf.r,
          p: kdf.p,
          maxmem: PROFILE_BACKUP_SCRYPT_MAXMEM,
        },
        (error, derivedKey) => {
          if (error !== null) {
            resume(
              Effect.fail(
                new ProfileBackupDecryptError({
                  reason: "kdf_failed",
                  detail: "Failed to derive backup key via scrypt.",
                  cause: error,
                }),
              ),
            );
            return;
          }
          resume(Effect.succeed(Uint8Array.from(derivedKey)));
        },
      );
    }),
);

export const encryptProfileBackup = Effect.fn("ProfileSync.encryptProfileBackup")(
  function* (input: {
    readonly plaintext: Uint8Array;
    readonly passphrase: string;
    readonly createdAtMs: number;
    readonly kdf?: ProfileBackupKdfParams;
    readonly salt?: Uint8Array;
    readonly iv?: Uint8Array;
  }) {
    const kdf: ProfileBackupKdfParams = input.kdf ?? {
      N: PROFILE_BACKUP_DEFAULT_SCRYPT_N,
      r: PROFILE_BACKUP_DEFAULT_SCRYPT_R,
      p: PROFILE_BACKUP_DEFAULT_SCRYPT_P,
    };
    if (!isValidScryptParams(kdf)) {
      return yield* new ProfileCryptoError({
        operation: "encryptProfileBackup",
        detail: "Backup scrypt parameters are out of bounds.",
      });
    }
    const salt = input.salt ?? Uint8Array.from(NodeCrypto.randomBytes(32));
    const iv = input.iv ?? Uint8Array.from(NodeCrypto.randomBytes(GCM_IV_BYTES));
    if (salt.byteLength !== 32 || iv.byteLength !== GCM_IV_BYTES) {
      return yield* new ProfileCryptoError({
        operation: "encryptProfileBackup",
        detail: "Backup salt must be 32 bytes and IV must be 12 bytes.",
      });
    }
    const key = yield* deriveBackupKey(input.passphrase, salt, kdf).pipe(
      Effect.mapError(
        (cause) =>
          new ProfileCryptoError({
            operation: "encryptProfileBackup",
            detail: "Failed to derive backup encryption key.",
            cause,
          }),
      ),
    );
    return yield* Effect.try({
      try: () => {
        const header = concatBytes(
          UTF8_ENCODER.encode(PROFILE_BACKUP_MAGIC),
          u16be(PROFILE_BACKUP_VERSION),
          u32be(kdf.N),
          u32be(kdf.r),
          u32be(kdf.p),
          u64be(input.createdAtMs),
          salt,
          iv,
        );
        const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(header);
        const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        return concatBytes(header, Uint8Array.from(tag), Uint8Array.from(ciphertext));
      },
      catch: (cause) =>
        new ProfileCryptoError({
          operation: "encryptProfileBackup",
          detail: "Failed to encrypt backup payload.",
          cause,
        }),
    });
  },
);

export const decryptProfileBackup = Effect.fn("ProfileSync.decryptProfileBackup")(
  function* (input: { readonly data: Uint8Array; readonly passphrase: string }) {
    if (input.data.byteLength < BACKUP_MIN_BYTES) {
      return yield* new ProfileBackupDecryptError({
        reason: "invalid_format",
        detail: "Backup payload is shorter than the minimum header length.",
      });
    }
    const magic = Buffer.from(input.data.subarray(0, 8)).toString("ascii");
    if (magic !== PROFILE_BACKUP_MAGIC) {
      return yield* new ProfileBackupDecryptError({
        reason: "invalid_format",
        detail: "Backup payload is missing the ONIPROF1 magic header.",
      });
    }
    const view = new DataView(input.data.buffer, input.data.byteOffset, BACKUP_HEADER_BYTES);
    const version = view.getUint16(8, false);
    if (version !== PROFILE_BACKUP_VERSION) {
      return yield* new ProfileBackupDecryptError({
        reason: "unsupported_version",
        detail: `Unsupported backup format version ${version}.`,
      });
    }
    const kdf: ProfileBackupKdfParams = {
      N: view.getUint32(10, false),
      r: view.getUint32(14, false),
      p: view.getUint32(18, false),
    };
    if (!isValidScryptParams(kdf)) {
      return yield* new ProfileBackupDecryptError({
        reason: "invalid_kdf_params",
        detail: "Backup scrypt parameters failed validation bounds.",
      });
    }
    const createdAtBig = view.getBigUint64(22, false);
    if (createdAtBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      return yield* new ProfileBackupDecryptError({
        reason: "invalid_format",
        detail: "Backup timestamp exceeds safe integer range.",
      });
    }
    const createdAtMs = Number(createdAtBig);
    const header = input.data.subarray(0, BACKUP_HEADER_BYTES);
    const salt = input.data.subarray(30, 62);
    const iv = input.data.subarray(62, 74);
    const tag = input.data.subarray(BACKUP_HEADER_BYTES, BACKUP_MIN_BYTES);
    const ciphertext = input.data.subarray(BACKUP_MIN_BYTES);
    const key = yield* deriveBackupKey(input.passphrase, salt, kdf);
    const plaintext = yield* Effect.try({
      try: () => {
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(header);
        decipher.setAuthTag(tag);
        return Uint8Array.from(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
      },
      catch: (cause) =>
        new ProfileBackupDecryptError({
          reason: "authentication_failed",
          detail: "Backup passphrase is incorrect or payload was tampered with.",
          cause,
        }),
    });
    return {
      version,
      createdAtMs,
      kdf,
      plaintext,
    } satisfies ProfileBackupDecryptResult;
  },
);

export class ProfileCrypto extends Context.Service<
  ProfileCrypto,
  {
    readonly loadMemberKeys: () => Effect.Effect<Option.Option<MemberKeyPair>, ProfileCryptoError>;
    readonly ensureMemberKeys: () => Effect.Effect<MemberKeyPair, ProfileCryptoError>;
    readonly rotateMemberKeys: () => Effect.Effect<MemberKeyPair, ProfileCryptoError>;
    readonly deleteMemberKeys: () => Effect.Effect<void, ProfileCryptoError>;
  }
>()("onicode/profileSync/ProfileCrypto") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;

  const mapSecretStoreError = (operation: string) => (cause: ServerSecretStore.SecretStoreError) =>
    new ProfileCryptoError({
      operation,
      detail: `Secret store failed during ${operation}.`,
      cause,
    });

  const deriveKeysEffect = (
    operation: string,
    signPrivDer: Uint8Array,
    encPrivDer: Uint8Array,
  ): Effect.Effect<MemberKeyPair, ProfileCryptoError> =>
    Effect.try({
      try: () => deriveMemberKeysFromPrivateDer(signPrivDer, encPrivDer),
      catch: (cause) =>
        new ProfileCryptoError({
          operation,
          detail: "Persisted profile member private keys could not be parsed.",
          cause,
        }),
    });

  const loadMemberKeys = Effect.fn("ProfileSync.loadMemberKeys")(function* () {
    const signOpt = yield* secretStore
      .get(PROFILE_SIGN_SK_SECRET_NAME)
      .pipe(Effect.mapError(mapSecretStoreError("loadMemberKeys")));
    const encOpt = yield* secretStore
      .get(PROFILE_ENC_SK_SECRET_NAME)
      .pipe(Effect.mapError(mapSecretStoreError("loadMemberKeys")));
    if (Option.isNone(signOpt) && Option.isNone(encOpt)) {
      return Option.none<MemberKeyPair>();
    }
    if (Option.isNone(signOpt) || Option.isNone(encOpt)) {
      return yield* new ProfileCryptoError({
        operation: "loadMemberKeys",
        detail: "Profile member key pair in ServerSecretStore is incomplete.",
      });
    }
    return Option.some(yield* deriveKeysEffect("loadMemberKeys", signOpt.value, encOpt.value));
  });

  const persistMemberKeys = Effect.fn("ProfileSync.persistMemberKeys")(
    function* (keys: MemberKeyPair) {
      yield* secretStore.set(PROFILE_SIGN_SK_SECRET_NAME, keys.signPrivDer);
      yield* secretStore.set(PROFILE_ENC_SK_SECRET_NAME, keys.encPrivDer);
    },
    Effect.mapError(mapSecretStoreError("persistMemberKeys")),
  );

  const ensureMemberKeys = Effect.fn("ProfileSync.ensureMemberKeys")(function* () {
    const existing = yield* loadMemberKeys();
    if (Option.isSome(existing)) {
      return existing.value;
    }
    const generated = generateMemberKeys();
    yield* persistMemberKeys(generated);
    return generated;
  });

  const rotateMemberKeys = Effect.fn("ProfileSync.rotateMemberKeys")(function* () {
    const generated = generateMemberKeys();
    yield* persistMemberKeys(generated);
    return generated;
  });

  const deleteMemberKeys = Effect.fn("ProfileSync.deleteMemberKeys")(
    function* () {
      yield* secretStore.remove(PROFILE_SIGN_SK_SECRET_NAME);
      yield* secretStore.remove(PROFILE_ENC_SK_SECRET_NAME);
    },
    Effect.mapError(mapSecretStoreError("deleteMemberKeys")),
  );

  return ProfileCrypto.of({
    loadMemberKeys,
    ensureMemberKeys,
    rotateMemberKeys,
    deleteMemberKeys,
  });
});

export const layer = Layer.effect(ProfileCrypto, make);
