// oxlint-disable effecttsgo/node-builtin-import -- ProfileRelay uses Node fs, dns, net, http, https, and crypto for Folder and S3 SigV4 relays.
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type { IsoDateTime, ProfileId, ProfileMemberId } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import type { AuthenticatedClockReport, ClockStateTracker } from "./ProfileClock.ts";
import {
  type MemberKeyPair,
  type RelayHeadObjectRef,
  type RelayPeerHeadRef,
  type RelayWrapEntry,
  bytesToBase64,
  computeRosterHash,
  decryptRelayBlob,
  decryptRelayObject,
  encryptRelayBlob,
  encryptRelayObject,
  sha256Hex,
  signRelayHead,
  signRelayWrap,
  tryBase64ToBytes,
  unwrapRelaySenderKey,
  verifyRelayHead,
  verifyRelayWrap,
  wrapRelaySenderKey,
} from "./ProfileCrypto.ts";
import type { ProfileLedger, SignedLedgerEntry, SignedWithdrawal } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  type ResolvedRoster,
  parseMemberKey,
  resolveRoster,
} from "./ProfileMembership.ts";
import {
  type WireSignedEntry,
  type WireSignedWithdrawal,
  entryToWire,
  maxBlobBytesForNamespace,
  tryWireToEntry,
  tryWireToWithdrawal,
  withdrawalToWire,
} from "./ProfileTransport.ts";

const RELAY_S3_WITHHOLDING_GRACE_MS = 60 * 60 * 1000;
const RELAY_FOLDER_WITHHOLDING_GRACE_MS = 24 * 60 * 60 * 1000;
export const RELAY_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RELAY_BLOB_GC_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const RELAY_DEFAULT_MAX_REDIRECTS = 3;
const RELAY_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RELAY_MAX_OBJECT_BYTES = 16 * 1024 * 1024;
const RELAY_MAX_BLOB_BYTES = 32 * 1024 * 1024;
const RELAY_S3_MAX_LIST_PAGES = 100;

const ZERO_HASH = "0".repeat(64);
const RELAY_SELF_CURSOR_KEY = "__relay_self__" as ProfileMemberId;
const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

export class ProfileRelayError extends Schema.TaggedError<ProfileRelayError>()(
  "ProfileRelayError",
  {
    reason: Schema.Literals([
      "not_initialized",
      "invalid_key",
      "invalid_endpoint",
      "https_required",
      "ssrf_blocked",
      "redirect_blocked",
      "too_many_redirects",
      "dns_failed",
      "already_exists",
      "io_error",
      "http_error",
      "crypto_error",
      "invalid_document",
      "ledger_failed",
    ]),
    detail: Schema.String,
    statusCode: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile relay error (${this.reason}): ${this.detail}`;
  }
}

const isProfileRelayError = Schema.is(ProfileRelayError);

export interface RelaySsrfOptions {
  readonly allowLoopbackForTest?: boolean;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type RelayDnsLookupFn = (hostname: string) => Promise<ReadonlyArray<ResolvedAddress>>;

export interface ValidateS3EndpointOptions extends RelaySsrfOptions {
  readonly dnsLookup?: RelayDnsLookupFn;
}

export interface ValidatedS3Endpoint {
  readonly url: URL;
  readonly isHttps: boolean;
  readonly addresses: ReadonlyArray<ResolvedAddress>;
}

export interface RelayObjectStore {
  readonly kind: "folder" | "s3";
  readonly put: (
    key: string,
    bytes: Uint8Array,
    opts?: { readonly ifNoneMatch?: boolean },
  ) => Effect.Effect<void, ProfileRelayError>;
  readonly get: (key: string) => Effect.Effect<Uint8Array | null, ProfileRelayError>;
  readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<string>, ProfileRelayError>;
  readonly delete: (key: string) => Effect.Effect<void, ProfileRelayError>;
  readonly headDateMs?: () => Effect.Effect<number | null, ProfileRelayError>;
}

export interface S3RelayStoreConfig extends ValidateS3EndpointOptions {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly prefix?: string;
  readonly forcePathStyle?: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly maxRedirects?: number;
  readonly maxListPages?: number;
  readonly requestTimeoutMs?: number;
  readonly nowMs?: () => number;
}

export interface AwsSigV4SignInput {
  readonly method: string;
  readonly url: string | URL;
  readonly region: string;
  readonly service?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyBytes: Uint8Array;
  readonly nowMs: number;
}

export interface AwsSigV4SignedRequest {
  readonly authorization: string;
  readonly amzDate: string;
  readonly dateStamp: string;
  readonly payloadHash: string;
  readonly signedHeaders: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface RelayKeyWrapDocument {
  readonly profileId: ProfileId;
  readonly senderMemberId: ProfileMemberId;
  readonly gen: number;
  readonly rev: number;
  readonly rosterHash: string;
  readonly wraps: ReadonlyArray<RelayWrapEntry>;
  readonly digest: string;
  readonly sigB64: string;
}

export interface RelayHeadDocument {
  readonly profileId: ProfileId;
  readonly memberId: ProfileMemberId;
  readonly headSeq: number;
  readonly prevHeadHash: string;
  readonly originSeqHi: number;
  readonly keyGen: number;
  readonly keyRev: number;
  readonly createdAtMs: number;
  readonly isHeartbeat?: boolean;
  readonly objects: ReadonlyArray<RelayHeadObjectRef>;
  readonly peerHeads: ReadonlyArray<RelayPeerHeadRef>;
  readonly headHash: string;
  readonly sigB64: string;
}

export interface RelayBlobKeyDescriptor {
  readonly uploaderMemberId: ProfileMemberId;
  readonly objId: string;
  readonly blobCekB64: string;
  readonly sha256Ct?: string;
}

export interface RelayObjectPayload {
  readonly kind: "delta" | "snap";
  readonly entries: ReadonlyArray<WireSignedEntry>;
  readonly withdrawals: ReadonlyArray<WireSignedWithdrawal>;
  readonly blobKeys: Readonly<Record<string, RelayBlobKeyDescriptor>>;
}

export interface RelayPushOptions {
  readonly nowMs?: number;
  readonly alwaysOn?: boolean;
  readonly forceRotateKey?: boolean;
  readonly forceSnapshot?: boolean;
  readonly healMissingBlobs?: boolean;
}

export interface RelayPushResult {
  readonly pushed: boolean;
  readonly headSeq: number;
  readonly headHash: string | null;
  readonly keyGen: number;
  readonly keyRev: number;
  readonly rotatedKey: boolean;
  readonly extendedWrap: boolean;
  readonly wroteSnapshot: boolean;
  readonly isHeartbeat: boolean;
  readonly uploadedBlobs: number;
  readonly healedBlobs: number;
}

export interface RelayWithholdingWarning {
  readonly missingMemberId: ProfileMemberId;
  readonly reportedByMemberId: ProfileMemberId;
  readonly claimedHeadSeq: number;
  readonly localHeadSeq: number;
}

export interface RelayPullOptions {
  readonly nowMs?: number;
  readonly clockTracker?: ClockStateTracker;
  readonly withholdingGraceMs?: number;
  readonly maxBlobBytes?: number;
}

export interface RelayPullResult {
  readonly mergedEntries: number;
  readonly appliedWithdrawals: number;
  readonly downloadedBlobs: number;
  readonly cloneDetected: boolean;
  readonly withholdingWarnings: ReadonlyArray<RelayWithholdingWarning>;
  readonly activePeerReferencedBlobs: ReadonlySet<string>;
  readonly tlsDateMs: number | null;
}

export interface RelayGcOptions {
  readonly nowMs?: number;
  readonly gracePeriodMs?: number;
  readonly activePeerReferencedBlobs?: ReadonlySet<string>;
}

export interface RelayGcResult {
  readonly deletedBlobHashes: ReadonlyArray<string>;
  readonly skippedOtherUploaderCount: number;
}

export interface ProfileRelaySync {
  readonly pushToRelay: (
    options?: RelayPushOptions,
  ) => Effect.Effect<RelayPushResult, ProfileRelayError>;
  readonly pullFromRelay: (
    options?: RelayPullOptions,
  ) => Effect.Effect<RelayPullResult, ProfileRelayError>;
  readonly gcRelayBlobs: (
    options?: RelayGcOptions,
  ) => Effect.Effect<RelayGcResult, ProfileRelayError>;
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function randomHex(bytes: number): string {
  return NodeCrypto.randomBytes(bytes).toString("hex");
}

function formatIsoFromMs(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function encodeJson(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(JSON.stringify(value));
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value);
}

function decodeJson(bytes: Uint8Array): unknown | null {
  try {
    return JSON.parse(UTF8_DECODER.decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export function formatRelayHeadPath(memberId: ProfileMemberId, headSeq: number): string {
  return `heads/${memberId}/${String(headSeq).padStart(20, "0")}.json`;
}

function formatRelayKeyWrapPath(memberId: ProfileMemberId, gen: number, rev: number): string {
  return `keys/${memberId}/${gen}.${rev}.json`;
}

function formatRelayDeltaPath(memberId: ProfileMemberId, objId: string): string {
  return `deltas/${memberId}/${objId}.onienc`;
}

function formatRelaySnapPath(memberId: ProfileMemberId, objId: string): string {
  return `snap/${memberId}/${objId}.onienc`;
}

export function formatRelayBlobPath(memberId: ProfileMemberId, objId: string): string {
  return `blobs/${memberId}/${objId}.onienc`;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: Array<number> = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    nums.push(num);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!] as const;
}

function parseIpv6Groups(raw: string): ReadonlyArray<number> | null {
  const ip = raw.toLowerCase();
  if (ip.length === 0 || ip.includes("%")) return null;
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segmentStr: string): Array<number> | null => {
    if (segmentStr === "") return [];
    const tokens = segmentStr.split(":");
    const out: Array<number> = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(token);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!);
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = parseSegmentList(doubleColonParts[0]!);
  const right = parseSegmentList(doubleColonParts[1]!);
  if (left === null || right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function extractEmbeddedIpv4(
  groups: ReadonlyArray<number>,
): readonly [number, number, number, number] | null {
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;
  const g6 = groups[6]!;
  const g7 = groups[7]!;

  // IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96), or IPv4-compatible.
  const isMapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isTranslated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isCompat =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1);

  if (!isMapped && !isTranslated && !isNat64 && !isCompat) {
    return null;
  }
  return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff] as const;
}

function isBlockedIpv4(
  octets: readonly [number, number, number, number],
  opts?: RelaySsrfOptions,
): boolean {
  const [a, b, c, d] = octets;
  if (a === 0) return true;
  if (a === 127) return opts?.allowLoopbackForTest !== true;
  if (a === 169 && b === 254) return true;
  // Block Alibaba Cloud IMDS (100.100.100.200) and Tailscale MagicDNS (100.100.100.100) inside CGNAT 100.64.0.0/10.
  if (a === 100 && b === 100 && c === 100 && (d === 200 || d === 100)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateLanOrTailscaleIpv4(
  octets: readonly [number, number, number, number],
  opts?: RelaySsrfOptions,
): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127 && opts?.allowLoopbackForTest === true) return true;
  return false;
}

function stripIpBrackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isBlockedRelayIp(ip: string, opts?: RelaySsrfOptions): boolean {
  const normalized = stripIpBrackets(ip);
  if (normalized.length === 0 || normalized.includes("%")) return true;

  const v4 = parseIpv4Octets(normalized);
  if (v4 !== null) {
    return isBlockedIpv4(v4, opts);
  }

  const v6 = parseIpv6Groups(normalized);
  if (v6 === null) {
    return true;
  }

  const allZero = v6.every((group) => group === 0);
  if (allZero) return true;

  const isLoopback = v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1;
  if (isLoopback) return opts?.allowLoopbackForTest !== true;

  const embeddedV4 = extractEmbeddedIpv4(v6);
  if (embeddedV4 !== null) {
    return isBlockedIpv4(embeddedV4, opts);
  }

  const g0 = v6[0]!;
  const g1 = v6[1]!;
  const g2 = v6[2]!;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  // Block NAT64 local-use (64:ff9b:1::/48) and 6to4 (2002::/16) IPv4-embedding prefixes.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  if (g0 === 0x2002) return true;
  // Block AWS IPv6 IMDS (fd00:ec2::254) and Tailscale IPv6 MagicDNS (fd7a:115c:a1e0::53) before allowing general ULA fc00::/7.
  if (g0 === 0xfd00 && g1 === 0x0ec2) return true;
  if (
    g0 === 0xfd7a &&
    g1 === 0x115c &&
    g2 === 0xa1e0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 0x0053
  ) {
    return true;
  }

  return false;
}

export function isPrivateLanOrTailscaleIp(ip: string, opts?: RelaySsrfOptions): boolean {
  if (isBlockedRelayIp(ip, opts)) return false;
  const normalized = stripIpBrackets(ip);

  const v4 = parseIpv4Octets(normalized);
  if (v4 !== null) {
    return isPrivateLanOrTailscaleIpv4(v4, opts);
  }

  const v6 = parseIpv6Groups(normalized);
  if (v6 === null) return false;

  const isLoopback = v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1;
  if (isLoopback) return opts?.allowLoopbackForTest === true;

  const embeddedV4 = extractEmbeddedIpv4(v6);
  if (embeddedV4 !== null) {
    return isPrivateLanOrTailscaleIpv4(embeddedV4, opts);
  }

  return (v6[0]! & 0xfe00) === 0xfc00;
}

const defaultRelayDnsLookup: RelayDnsLookupFn = async (hostname) => {
  const results = await NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

export const validateS3RelayEndpoint = Effect.fn("ProfileSync.validateS3RelayEndpoint")(function* (
  endpointUrl: string,
  options?: ValidateS3EndpointOptions,
) {
  const parsed = yield* Effect.try({
    try: () => new URL(endpointUrl),
    catch: (cause) =>
      new ProfileRelayError({
        reason: "invalid_endpoint",
        detail: "S3 relay endpoint is not a valid URL.",
        cause,
      }),
  });

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return yield* new ProfileRelayError({
      reason: "invalid_endpoint",
      detail: `Unsupported S3 relay protocol ${parsed.protocol}.`,
    });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return yield* new ProfileRelayError({
      reason: "invalid_endpoint",
      detail: "S3 relay endpoint URL must not embed credentials.",
    });
  }

  const bareHost = stripIpBrackets(parsed.hostname);
  if (bareHost.length === 0) {
    return yield* new ProfileRelayError({
      reason: "invalid_endpoint",
      detail: "S3 relay endpoint hostname is empty.",
    });
  }

  const literalFamily = NodeNet.isIP(bareHost);
  let addresses: ReadonlyArray<ResolvedAddress>;
  if (literalFamily === 4 || literalFamily === 6) {
    addresses = [{ address: bareHost, family: literalFamily }];
  } else {
    const lookupFn = options?.dnsLookup ?? defaultRelayDnsLookup;
    addresses = yield* Effect.tryPromise({
      try: () => lookupFn(bareHost),
      catch: (cause) =>
        new ProfileRelayError({
          reason: "dns_failed",
          detail: "Failed to resolve S3 relay endpoint hostname.",
          cause,
        }),
    });
  }

  if (addresses.length === 0) {
    return yield* new ProfileRelayError({
      reason: "dns_failed",
      detail: "S3 relay endpoint hostname resolved to zero IP addresses.",
    });
  }

  const isHttps = parsed.protocol === "https:";
  for (const addr of addresses) {
    if (isBlockedRelayIp(addr.address, options)) {
      return yield* new ProfileRelayError({
        reason: "ssrf_blocked",
        detail: `S3 relay target IP ${addr.address} is blocked by SSRF policy.`,
      });
    }
    if (!isHttps && !isPrivateLanOrTailscaleIp(addr.address, options)) {
      return yield* new ProfileRelayError({
        reason: "https_required",
        detail:
          "Public S3 relay endpoints must use HTTPS; HTTP is restricted to LAN/Tailscale hosts.",
      });
    }
  }

  return {
    url: parsed,
    isHttps,
    addresses,
  } satisfies ValidatedS3Endpoint;
});

function validateRelayKey(key: string): Result.Result<string, ProfileRelayError> {
  if (key.length === 0 || key.startsWith("/") || key.includes("\\") || key.includes("\0")) {
    return Result.fail(
      new ProfileRelayError({
        reason: "invalid_key",
        detail: "Relay object key must be a non-empty relative POSIX path.",
      }),
    );
  }
  const segments = key.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return Result.fail(
        new ProfileRelayError({
          reason: "invalid_key",
          detail: "Relay object key must not contain empty or dot-traversal path segments.",
        }),
      );
    }
  }
  return Result.succeed(key);
}

function validateRelayPrefix(prefix: string): Result.Result<string, ProfileRelayError> {
  if (prefix === "") return Result.succeed("");
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (trimmed === "") {
    return Result.fail(
      new ProfileRelayError({
        reason: "invalid_key",
        detail: "Relay list prefix must not be a leading slash.",
      }),
    );
  }
  const checked = validateRelayKey(trimmed);
  if (Result.isFailure(checked)) return checked;
  return Result.succeed(prefix);
}

function isErrnoCode(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { readonly code: unknown }).code === code
  );
}

function maxBytesForRelayKey(key: string): number {
  return key.startsWith("blobs/") ? RELAY_MAX_BLOB_BYTES : RELAY_MAX_OBJECT_BYTES;
}

export function createFolderRelayStore(rootDir: string): RelayObjectStore {
  const resolvedRoot = NodePath.resolve(rootDir);

  const resolveSafePath = (key: string): Result.Result<string, ProfileRelayError> => {
    const checked = validateRelayKey(key);
    if (Result.isFailure(checked)) return checked;
    const fullPath = NodePath.resolve(resolvedRoot, checked.success);
    const relative = NodePath.relative(resolvedRoot, fullPath);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
      return Result.fail(
        new ProfileRelayError({
          reason: "invalid_key",
          detail: "Relay object key escapes folder root directory.",
        }),
      );
    }
    return Result.succeed(fullPath);
  };

  const assertNoSymlinkSegments = (key: string): void => {
    let current = resolvedRoot;
    for (const segment of key.split("/")) {
      current = NodePath.join(current, segment);
      try {
        if (NodeFS.lstatSync(current).isSymbolicLink()) {
          throw new ProfileRelayError({
            reason: "invalid_key",
            detail: `Refusing symlink inside folder relay at ${key}.`,
          });
        }
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) return;
        throw err;
      }
    }
  };

  const put = Effect.fn("ProfileSync.folderRelayPut")(function* (
    key: string,
    bytes: Uint8Array,
    opts?: { readonly ifNoneMatch?: boolean },
  ) {
    const targetPath = yield* Effect.fromResult(resolveSafePath(key));
    yield* Effect.try({
      try: () => {
        assertNoSymlinkSegments(key);
        const parent = NodePath.dirname(targetPath);
        NodeFS.mkdirSync(parent, { recursive: true });
        assertNoSymlinkSegments(key);
        const tmpPath = `${targetPath}.tmp.${randomHex(8)}`;
        try {
          NodeFS.writeFileSync(tmpPath, bytes);
          if (opts?.ifNoneMatch) {
            try {
              NodeFS.linkSync(tmpPath, targetPath);
              NodeFS.unlinkSync(tmpPath);
            } catch (linkErr) {
              NodeFS.rmSync(tmpPath, { force: true });
              if (isErrnoCode(linkErr, "EEXIST")) {
                throw new ProfileRelayError({
                  reason: "already_exists",
                  detail: `Immutable relay object already exists at ${key}.`,
                });
              }
              if (
                isErrnoCode(linkErr, "EXDEV") ||
                isErrnoCode(linkErr, "EOPNOTSUPP") ||
                isErrnoCode(linkErr, "ENOTSUP") ||
                isErrnoCode(linkErr, "EPERM")
              ) {
                try {
                  NodeFS.writeFileSync(targetPath, bytes, { flag: "wx" });
                } catch (wxErr) {
                  if (isErrnoCode(wxErr, "EEXIST")) {
                    throw new ProfileRelayError({
                      reason: "already_exists",
                      detail: `Immutable relay object already exists at ${key}.`,
                    });
                  }
                  throw wxErr;
                }
              } else {
                throw linkErr;
              }
            }
          } else {
            NodeFS.renameSync(tmpPath, targetPath);
          }
        } catch (err) {
          NodeFS.rmSync(tmpPath, { force: true });
          throw err;
        }
      },
      catch: (cause) =>
        isProfileRelayError(cause)
          ? cause
          : new ProfileRelayError({
              reason: "io_error",
              detail: `Failed to atomically write folder relay object ${key}.`,
              cause,
            }),
    });
  });

  const get = Effect.fn("ProfileSync.folderRelayGet")(function* (key: string) {
    const targetPath = yield* Effect.fromResult(resolveSafePath(key));
    const maxBytes = maxBytesForRelayKey(key);
    return yield* Effect.try({
      try: () => {
        assertNoSymlinkSegments(key);
        const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
        let fd: number;
        try {
          fd = NodeFS.openSync(targetPath, openFlags);
        } catch (err) {
          if (isErrnoCode(err, "ENOENT")) return null;
          if (isErrnoCode(err, "ELOOP")) {
            throw new ProfileRelayError({
              reason: "invalid_key",
              detail: `Refusing symlink inside folder relay at ${key}.`,
            });
          }
          throw err;
        }
        try {
          const stat = NodeFS.fstatSync(fd);
          if (!stat.isFile()) {
            throw new ProfileRelayError({
              reason: "invalid_key",
              detail: `Folder relay object ${key} is not a regular file.`,
            });
          }
          if (stat.size > maxBytes) {
            throw new ProfileRelayError({
              reason: "invalid_document",
              detail: `Folder relay object ${key} (${stat.size} bytes) exceeded limit (${maxBytes}).`,
            });
          }
          const chunks: Array<Uint8Array> = [];
          const chunkSize = Math.min(64 * 1024, maxBytes + 1);
          let totalRead = 0;
          while (totalRead <= maxBytes) {
            const remainingBudget = maxBytes + 1 - totalRead;
            const buf = new Uint8Array(Math.min(chunkSize, remainingBudget));
            const bytesRead = NodeFS.readSync(fd, buf, 0, buf.byteLength, null);
            if (bytesRead <= 0) break;
            chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
            totalRead += bytesRead;
          }
          if (totalRead > maxBytes) {
            throw new ProfileRelayError({
              reason: "invalid_document",
              detail: `Folder relay object ${key} exceeded limit (${maxBytes}).`,
            });
          }
          if (chunks.length === 0) return new Uint8Array(0);
          if (chunks.length === 1) return Uint8Array.from(chunks[0]!);
          const out = new Uint8Array(totalRead);
          let offset = 0;
          for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return out;
        } finally {
          NodeFS.closeSync(fd);
        }
      },
      catch: (cause) =>
        isProfileRelayError(cause)
          ? cause
          : new ProfileRelayError({
              reason: "io_error",
              detail: `Failed to read folder relay object ${key}.`,
              cause,
            }),
    });
  });

  const list = Effect.fn("ProfileSync.folderRelayList")(function* (prefix: string) {
    const validPrefix = yield* Effect.fromResult(validateRelayPrefix(prefix));
    return yield* Effect.try({
      try: () => {
        if (!NodeFS.existsSync(resolvedRoot)) return [] as ReadonlyArray<string>;
        const found: Array<string> = [];
        const walk = (dir: string, relBase: string): void => {
          const entries = NodeFS.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name.includes(".tmp.") || entry.isSymbolicLink()) continue;
            const rel = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
            const full = NodePath.join(dir, entry.name);
            if (entry.isDirectory()) {
              if (
                validPrefix === "" ||
                rel.startsWith(validPrefix) ||
                validPrefix.startsWith(`${rel}/`)
              ) {
                walk(full, rel);
              }
            } else if (entry.isFile()) {
              if (rel.startsWith(validPrefix)) {
                found.push(rel);
              }
            }
          }
        };
        walk(resolvedRoot, "");
        return found.sort(compareLex);
      },
      catch: (cause) =>
        isProfileRelayError(cause)
          ? cause
          : new ProfileRelayError({
              reason: "io_error",
              detail: "Failed to list folder relay objects.",
              cause,
            }),
    });
  });

  const del = Effect.fn("ProfileSync.folderRelayDelete")(function* (key: string) {
    const targetPath = yield* Effect.fromResult(resolveSafePath(key));
    yield* Effect.try({
      try: () => {
        assertNoSymlinkSegments(key);
        NodeFS.rmSync(targetPath, { force: true });
      },
      catch: (cause) =>
        isProfileRelayError(cause)
          ? cause
          : new ProfileRelayError({
              reason: "io_error",
              detail: `Failed to delete folder relay object ${key}.`,
              cause,
            }),
    });
  });

  return {
    kind: "folder",
    put,
    get,
    list,
    delete: del,
  };
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3CanonicalUri(pathname: string): string {
  if (pathname === "" || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => {
      try {
        return rfc3986Encode(decodeURIComponent(segment));
      } catch {
        return rfc3986Encode(segment);
      }
    })
    .join("/");
}

function encodeS3CanonicalQuery(searchParams: URLSearchParams): string {
  const pairs: Array<readonly [string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)] as const);
  }
  pairs.sort((left, right) => compareLex(left[0], right[0]) || compareLex(left[1], right[1]));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function hmacSha256(key: Uint8Array | string, data: string): Uint8Array {
  return Uint8Array.from(NodeCrypto.createHmac("sha256", key).update(data, "utf8").digest());
}

function formatAmzDates(nowMs: number): { readonly amzDate: string; readonly dateStamp: string } {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  const y = String(parts.year).padStart(4, "0");
  const mo = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  const h = String(parts.hour).padStart(2, "0");
  const mi = String(parts.minute).padStart(2, "0");
  const s = String(parts.second).padStart(2, "0");
  const dateStamp = `${y}${mo}${d}`;
  return { amzDate: `${dateStamp}T${h}${mi}${s}Z`, dateStamp };
}

export function signAwsSigV4Request(input: AwsSigV4SignInput): AwsSigV4SignedRequest {
  const url = typeof input.url === "string" ? new URL(input.url) : input.url;
  const service = input.service ?? "s3";
  const method = input.method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDates(input.nowMs);
  const payloadHash = sha256Hex(input.bodyBytes);

  const normalizedHeaders = new Map<string, string>();
  normalizedHeaders.set("host", url.host);
  normalizedHeaders.set("x-amz-content-sha256", payloadHash);
  normalizedHeaders.set("x-amz-date", amzDate);
  if (input.sessionToken !== undefined && input.sessionToken.length > 0) {
    normalizedHeaders.set("x-amz-security-token", input.sessionToken);
  }
  if (input.headers !== undefined) {
    for (const [name, value] of Object.entries(input.headers)) {
      const lower = name.toLowerCase();
      if (lower === "authorization") continue;
      normalizedHeaders.set(lower, value.trim().replace(/\s+/g, " "));
    }
  }

  const sortedNames = [...normalizedHeaders.keys()].sort(compareLex);
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${normalizedHeaders.get(name)!}\n`)
    .join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalUri = encodeS3CanonicalUri(url.pathname);
  const canonicalQuery = encodeS3CanonicalQuery(url.searchParams);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = NodeCrypto.createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const outHeaders: Record<string, string> = {};
  for (const name of sortedNames) {
    outHeaders[name] = normalizedHeaders.get(name)!;
  }
  outHeaders.authorization = authorization;

  return {
    authorization,
    amzDate,
    dateStamp,
    payloadHash,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
    headers: outHeaders,
  };
}

const HTTP_MONTHS: Readonly<Record<string, string>> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

export function parseHttpDateHeaderMs(headerValue: string | undefined): number | null {
  if (headerValue === undefined) return null;
  const match =
    /^(?:[A-Za-z]{3}),\s*(\d{2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$/i.exec(
      headerValue.trim(),
    );
  if (match === null) return null;
  const month = HTTP_MONTHS[match[2]!.toLowerCase()];
  if (month === undefined) return null;
  const iso = `${match[3]}-${month}-${match[1]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
}

function unescapeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseListObjectsV2Xml(xmlText: string): {
  readonly keys: ReadonlyArray<string>;
  readonly isTruncated: boolean;
  readonly nextContinuationToken: string | null;
} {
  const keys: Array<string> = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (const match of xmlText.matchAll(contentsRegex)) {
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(match[1] ?? "");
    if (keyMatch !== null) {
      keys.push(unescapeXmlEntities(keyMatch[1]!));
    }
  }
  const truncatedMatch = /<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/i.exec(xmlText);
  const isTruncated = truncatedMatch !== null && truncatedMatch[1]!.toLowerCase() === "true";
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xmlText);
  const nextContinuationToken = tokenMatch !== null ? unescapeXmlEntities(tokenMatch[1]!) : null;
  return { keys, isTruncated, nextContinuationToken };
}

function buildS3ObjectUrl(
  endpointUrl: URL,
  bucket: string,
  forcePathStyle: boolean,
  objectKey?: string,
  queryParams?: Readonly<Record<string, string>>,
): URL {
  const out = new URL(endpointUrl.toString());
  const basePath = out.pathname.replace(/\/+$/, "");
  if (forcePathStyle) {
    const encodedBucket = rfc3986Encode(bucket);
    const encodedKey =
      objectKey !== undefined && objectKey.length > 0
        ? `/${objectKey.split("/").map(rfc3986Encode).join("/")}`
        : "";
    out.pathname = `${basePath}/${encodedBucket}${encodedKey}`;
  } else {
    out.hostname = `${bucket}.${out.hostname}`;
    const encodedKey =
      objectKey !== undefined && objectKey.length > 0
        ? `/${objectKey.split("/").map(rfc3986Encode).join("/")}`
        : "/";
    out.pathname = `${basePath}${encodedKey}`;
  }
  out.search = "";
  if (queryParams !== undefined) {
    for (const [k, v] of Object.entries(queryParams)) {
      out.searchParams.set(k, v);
    }
  }
  return out;
}

function normalizeS3Prefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix.trim() === "") return "";
  const cleaned = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
  return cleaned.length > 0 ? `${cleaned}/` : "";
}

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Uint8Array;
}

function executePinnedHttpRequest(input: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes: Uint8Array;
  readonly addresses: ReadonlyArray<ResolvedAddress>;
  readonly timeoutMs: number;
  readonly maxResponseBytes?: number;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (value: RawHttpResult) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const isHttps = input.url.protocol === "https:";
    const transport = isHttps ? NodeHttps : NodeHttp;
    // Pin the connect-time DNS resolution to eliminate DNS rebinding TOCTOU windows.
    const pinnedLookup = (
      _hostname: string,
      options: unknown,
      callback: (...args: ReadonlyArray<unknown>) => void,
    ) => {
      const wantsAll =
        typeof options === "object" &&
        options !== null &&
        "all" in options &&
        (options as { readonly all?: unknown }).all === true;
      if (wantsAll) {
        callback(
          null,
          input.addresses.map((item) => ({ address: item.address, family: item.family })),
        );
      } else {
        const first = input.addresses[0]!;
        callback(null, first.address, first.family);
      }
    };

    const req = transport.request(
      input.url,
      {
        method: input.method,
        headers: {
          ...input.headers,
          ...(input.bodyBytes.byteLength > 0
            ? { "content-length": String(input.bodyBytes.byteLength) }
            : {}),
        },
        lookup: pinnedLookup as never,
      },
      (res) => {
        const maxBytes = input.maxResponseBytes;
        if (maxBytes !== undefined) {
          const rawLen = res.headers["content-length"];
          const declaredLen = typeof rawLen === "string" ? Number(rawLen) : Number.NaN;
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            res.destroy();
            req.destroy();
            fail(
              new ProfileRelayError({
                reason: "invalid_document",
                detail: `S3 relay response Content-Length (${declaredLen}) exceeded limit (${maxBytes}).`,
                statusCode: res.statusCode ?? 0,
              }),
            );
            return;
          }
        }
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          totalBytes += buf.byteLength;
          if (maxBytes !== undefined && totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            fail(
              new ProfileRelayError({
                reason: "invalid_document",
                detail: `S3 relay response body exceeded limit (${maxBytes} bytes).`,
                statusCode: res.statusCode ?? 0,
              }),
            );
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          ok({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Uint8Array.from(Buffer.concat(chunks)),
          });
        });
        res.on("error", fail);
      },
    );

    req.setTimeout(input.timeoutMs, () => {
      req.destroy(new Error("S3 relay request timed out"));
    });
    req.on("error", fail);
    if (input.bodyBytes.byteLength > 0) {
      req.write(input.bodyBytes);
    }
    req.end();
  });
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export function createS3RelayStore(config: S3RelayStoreConfig): RelayObjectStore {
  const keyPrefix = normalizeS3Prefix(config.prefix);
  const forcePathStyle = config.forcePathStyle ?? false;
  const maxRedirects = config.maxRedirects ?? RELAY_DEFAULT_MAX_REDIRECTS;
  const maxListPages = config.maxListPages ?? RELAY_S3_MAX_LIST_PAGES;
  const timeoutMs = config.requestTimeoutMs ?? RELAY_DEFAULT_REQUEST_TIMEOUT_MS;
  const ssrfOpts: ValidateS3EndpointOptions = {
    ...(config.allowLoopbackForTest !== undefined
      ? { allowLoopbackForTest: config.allowLoopbackForTest }
      : {}),
    ...(config.dnsLookup !== undefined ? { dnsLookup: config.dnsLookup } : {}),
  };

  let lastTlsDateMs: number | null = null;

  const signedRequest = Effect.fn("ProfileSync.s3RelayRequest")(function* (input: {
    readonly method: "GET" | "PUT" | "DELETE" | "HEAD";
    readonly objectKey?: string;
    readonly queryParams?: Readonly<Record<string, string>>;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly bodyBytes?: Uint8Array;
    readonly maxResponseBytes?: number;
  }) {
    const initialEndpoint = yield* validateS3RelayEndpoint(config.endpoint, ssrfOpts);
    const bodyBytes = input.bodyBytes ?? new Uint8Array(0);
    let currentUrl = buildS3ObjectUrl(
      initialEndpoint.url,
      config.bucket,
      forcePathStyle,
      input.objectKey,
      input.queryParams,
    );
    const initialOrigin = currentUrl.origin;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const validated = yield* validateS3RelayEndpoint(currentUrl.toString(), ssrfOpts);
      const nowMs = config.nowMs !== undefined ? config.nowMs() : yield* Clock.currentTimeMillis;
      const signed = signAwsSigV4Request({
        method: input.method,
        url: validated.url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.sessionToken !== undefined ? { sessionToken: config.sessionToken } : {}),
        ...(input.extraHeaders !== undefined ? { headers: input.extraHeaders } : {}),
        bodyBytes,
        nowMs,
      });

      const response = yield* Effect.tryPromise({
        try: () =>
          executePinnedHttpRequest({
            url: validated.url,
            method: input.method,
            headers: signed.headers,
            bodyBytes,
            addresses: validated.addresses,
            timeoutMs,
            ...(input.maxResponseBytes !== undefined
              ? { maxResponseBytes: input.maxResponseBytes }
              : {}),
          }),
        catch: (cause) =>
          isProfileRelayError(cause)
            ? cause
            : new ProfileRelayError({
                reason: "http_error",
                detail: `S3 relay ${input.method} request failed.`,
                cause,
              }),
      });

      // Only trust Date headers authenticated over HTTPS; never trust plaintext LAN HTTP Date headers.
      if (validated.isHttps && typeof response.headers.date === "string") {
        const parsedDate = parseHttpDateHeaderMs(response.headers.date);
        if (parsedDate !== null) {
          lastTlsDateMs = parsedDate;
        }
      }

      if (REDIRECT_STATUS_CODES.has(response.statusCode)) {
        const location = response.headers.location;
        if (typeof location !== "string" || location.length === 0) {
          return yield* new ProfileRelayError({
            reason: "redirect_blocked",
            detail: "S3 relay redirect response is missing Location header.",
            statusCode: response.statusCode,
          });
        }
        if (hop >= maxRedirects) {
          return yield* new ProfileRelayError({
            reason: "too_many_redirects",
            detail: `S3 relay exceeded maximum redirects (${maxRedirects}).`,
            statusCode: response.statusCode,
          });
        }
        const nextUrl = yield* Effect.try({
          try: () => new URL(location, validated.url),
          catch: (cause) =>
            new ProfileRelayError({
              reason: "redirect_blocked",
              detail: "S3 relay redirect Location header is invalid.",
              cause,
            }),
        });
        // Re-validate redirect target against SSRF policy before rejecting cross-origin credential leaks.
        yield* validateS3RelayEndpoint(nextUrl.toString(), ssrfOpts);
        if (nextUrl.origin !== initialOrigin) {
          return yield* new ProfileRelayError({
            reason: "redirect_blocked",
            detail: "Refusing cross-origin redirect on signed S3 relay request.",
            statusCode: response.statusCode,
          });
        }
        currentUrl = nextUrl;
        continue;
      }

      return response;
    }

    return yield* new ProfileRelayError({
      reason: "too_many_redirects",
      detail: "S3 relay redirect loop terminated.",
    });
  });

  const put = Effect.fn("ProfileSync.s3RelayPut")(function* (
    key: string,
    bytes: Uint8Array,
    opts?: { readonly ifNoneMatch?: boolean },
  ) {
    const validKey = yield* Effect.fromResult(validateRelayKey(key));
    const response = yield* signedRequest({
      method: "PUT",
      objectKey: `${keyPrefix}${validKey}`,
      bodyBytes: bytes,
      maxResponseBytes: RELAY_MAX_OBJECT_BYTES,
      ...(opts?.ifNoneMatch ? { extraHeaders: { "if-none-match": "*" } } : {}),
    });
    if (response.statusCode === 412 && opts?.ifNoneMatch) {
      return yield* new ProfileRelayError({
        reason: "already_exists",
        detail: `S3 relay object already exists at ${key}.`,
        statusCode: 412,
      });
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return yield* new ProfileRelayError({
        reason: "http_error",
        detail: `S3 relay PUT returned HTTP ${response.statusCode}.`,
        statusCode: response.statusCode,
      });
    }
  });

  const get = Effect.fn("ProfileSync.s3RelayGet")(function* (key: string) {
    const validKey = yield* Effect.fromResult(validateRelayKey(key));
    const response = yield* signedRequest({
      method: "GET",
      objectKey: `${keyPrefix}${validKey}`,
      maxResponseBytes: maxBytesForRelayKey(validKey),
    });
    if (response.statusCode === 404) return null;
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return yield* new ProfileRelayError({
        reason: "http_error",
        detail: `S3 relay GET returned HTTP ${response.statusCode}.`,
        statusCode: response.statusCode,
      });
    }
    return response.body;
  });

  const list = Effect.fn("ProfileSync.s3RelayList")(function* (prefix: string) {
    const validPrefix = yield* Effect.fromResult(validateRelayPrefix(prefix));
    const fullPrefix = `${keyPrefix}${validPrefix}`;
    const collected: Array<string> = [];
    const seenTokens = new Set<string>();
    let continuationToken: string | null = null;

    for (let page = 0; ; page += 1) {
      if (page >= maxListPages) {
        return yield* new ProfileRelayError({
          reason: "invalid_document",
          detail: `S3 relay ListObjectsV2 exceeded maximum pagination limit (${maxListPages} pages).`,
        });
      }
      const queryParams: Record<string, string> = {
        "list-type": "2",
        prefix: fullPrefix,
        ...(continuationToken !== null ? { "continuation-token": continuationToken } : {}),
      };
      const response = yield* signedRequest({
        method: "GET",
        queryParams,
        maxResponseBytes: RELAY_MAX_OBJECT_BYTES,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return yield* new ProfileRelayError({
          reason: "http_error",
          detail: `S3 relay ListObjectsV2 returned HTTP ${response.statusCode}.`,
          statusCode: response.statusCode,
        });
      }
      const parsed = parseListObjectsV2Xml(UTF8_DECODER.decode(response.body));
      for (const rawKey of parsed.keys) {
        if (keyPrefix.length === 0) {
          collected.push(rawKey);
        } else if (rawKey.startsWith(keyPrefix)) {
          collected.push(rawKey.slice(keyPrefix.length));
        }
      }
      if (!parsed.isTruncated || parsed.nextContinuationToken === null) {
        break;
      }
      if (seenTokens.has(parsed.nextContinuationToken)) {
        return yield* new ProfileRelayError({
          reason: "invalid_document",
          detail: "S3 relay ListObjectsV2 returned a repeated continuation token.",
        });
      }
      seenTokens.add(parsed.nextContinuationToken);
      continuationToken = parsed.nextContinuationToken;
    }

    return collected.sort(compareLex);
  });

  const del = Effect.fn("ProfileSync.s3RelayDelete")(function* (key: string) {
    const validKey = yield* Effect.fromResult(validateRelayKey(key));
    const response = yield* signedRequest({
      method: "DELETE",
      objectKey: `${keyPrefix}${validKey}`,
      maxResponseBytes: RELAY_MAX_OBJECT_BYTES,
    });
    if (response.statusCode === 404) return;
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return yield* new ProfileRelayError({
        reason: "http_error",
        detail: `S3 relay DELETE returned HTTP ${response.statusCode}.`,
        statusCode: response.statusCode,
      });
    }
  });

  const headDateMs = Effect.fn("ProfileSync.s3RelayHeadDateMs")(function* () {
    const validated = yield* validateS3RelayEndpoint(config.endpoint, ssrfOpts);
    if (!validated.isHttps) {
      return null;
    }
    const response = yield* signedRequest({ method: "HEAD" });
    if (typeof response.headers.date === "string") {
      const parsed = parseHttpDateHeaderMs(response.headers.date);
      if (parsed !== null) {
        lastTlsDateMs = parsed;
        return parsed;
      }
    }
    return lastTlsDateMs;
  });

  return {
    kind: "s3",
    put,
    get,
    list,
    delete: del,
    headDateMs,
  };
}

function parseHeadPath(
  path: string,
): { readonly memberId: ProfileMemberId; readonly headSeq: number } | null {
  const match = /^heads\/([^/]+)\/(\d{20})\.json$/.exec(path);
  if (match === null) return null;
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { memberId: match[1]! as ProfileMemberId, headSeq: seq };
}

function parseKeyWrapPath(
  path: string,
): { readonly memberId: ProfileMemberId; readonly gen: number; readonly rev: number } | null {
  const match = /^keys\/([^/]+)\/(\d+)\.(\d+)\.json$/.exec(path);
  if (match === null) return null;
  const gen = Number(match[2]);
  const rev = Number(match[3]);
  if (!Number.isSafeInteger(gen) || gen < 1 || !Number.isSafeInteger(rev) || rev < 0) return null;
  return { memberId: match[1]! as ProfileMemberId, gen, rev };
}

function isPerObjectCorruptionError(error: ProfileRelayError): boolean {
  return error.reason === "invalid_document" || error.reason === "invalid_key";
}

function isHeadObjectRef(raw: unknown): raw is RelayHeadObjectRef {
  if (typeof raw !== "object" || raw === null) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.path === "string" &&
    typeof obj.objId === "string" &&
    typeof obj.sha256Ct === "string"
  );
}

function isPeerHeadRef(raw: unknown): raw is RelayPeerHeadRef {
  if (typeof raw !== "object" || raw === null) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.memberId === "string" &&
    typeof obj.headSeq === "number" &&
    Number.isSafeInteger(obj.headSeq) &&
    obj.headSeq >= 1 &&
    typeof obj.headHash === "string"
  );
}

function isRelayWrapEntry(raw: unknown): raw is RelayWrapEntry {
  if (typeof raw !== "object" || raw === null) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.memberId === "string" &&
    typeof obj.ephPubB64 === "string" &&
    typeof obj.ivB64 === "string" &&
    typeof obj.ctB64 === "string" &&
    typeof obj.tagB64 === "string"
  );
}

function parseHeadDocument(bytes: Uint8Array): RelayHeadDocument | null {
  const raw = decodeJson(bytes);
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.profileId !== "string" ||
    typeof obj.memberId !== "string" ||
    typeof obj.headSeq !== "number" ||
    !Number.isSafeInteger(obj.headSeq) ||
    obj.headSeq < 1 ||
    typeof obj.prevHeadHash !== "string" ||
    typeof obj.originSeqHi !== "number" ||
    !Number.isSafeInteger(obj.originSeqHi) ||
    obj.originSeqHi < 0 ||
    typeof obj.keyGen !== "number" ||
    !Number.isSafeInteger(obj.keyGen) ||
    obj.keyGen < 1 ||
    typeof obj.keyRev !== "number" ||
    !Number.isSafeInteger(obj.keyRev) ||
    obj.keyRev < 0 ||
    typeof obj.createdAtMs !== "number" ||
    !Number.isSafeInteger(obj.createdAtMs) ||
    obj.createdAtMs < 0 ||
    !Array.isArray(obj.objects) ||
    !obj.objects.every(isHeadObjectRef) ||
    !Array.isArray(obj.peerHeads) ||
    !obj.peerHeads.every(isPeerHeadRef) ||
    typeof obj.headHash !== "string" ||
    typeof obj.sigB64 !== "string"
  ) {
    return null;
  }
  return obj as unknown as RelayHeadDocument;
}

function parseKeyWrapDocument(bytes: Uint8Array): RelayKeyWrapDocument | null {
  const raw = decodeJson(bytes);
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.profileId !== "string" ||
    typeof obj.senderMemberId !== "string" ||
    typeof obj.gen !== "number" ||
    !Number.isSafeInteger(obj.gen) ||
    obj.gen < 1 ||
    typeof obj.rev !== "number" ||
    !Number.isSafeInteger(obj.rev) ||
    obj.rev < 0 ||
    typeof obj.rosterHash !== "string" ||
    !Array.isArray(obj.wraps) ||
    !obj.wraps.every(isRelayWrapEntry) ||
    typeof obj.digest !== "string" ||
    typeof obj.sigB64 !== "string"
  ) {
    return null;
  }
  return obj as unknown as RelayKeyWrapDocument;
}

function parseRelayObjectPayload(bytes: Uint8Array): RelayObjectPayload | null {
  const raw = decodeJson(bytes);
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    (obj.kind !== "delta" && obj.kind !== "snap") ||
    !Array.isArray(obj.entries) ||
    !Array.isArray(obj.withdrawals) ||
    typeof obj.blobKeys !== "object" ||
    obj.blobKeys === null ||
    Array.isArray(obj.blobKeys)
  ) {
    return null;
  }
  const cleanBlobKeys: Record<string, RelayBlobKeyDescriptor> = {};
  for (const [hash, value] of Object.entries(obj.blobKeys as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) return null;
    const desc = value as Record<string, unknown>;
    if (
      typeof desc.uploaderMemberId !== "string" ||
      typeof desc.objId !== "string" ||
      typeof desc.blobCekB64 !== "string" ||
      (desc.sha256Ct !== undefined && typeof desc.sha256Ct !== "string")
    ) {
      return null;
    }
    cleanBlobKeys[hash] = {
      uploaderMemberId: desc.uploaderMemberId as ProfileMemberId,
      objId: desc.objId,
      blobCekB64: desc.blobCekB64,
      ...(typeof desc.sha256Ct === "string" ? { sha256Ct: desc.sha256Ct } : {}),
    };
  }
  return {
    kind: obj.kind,
    entries: obj.entries as ReadonlyArray<WireSignedEntry>,
    withdrawals: obj.withdrawals as ReadonlyArray<WireSignedWithdrawal>,
    blobKeys: cleanBlobKeys,
  };
}

function memberEntryMergePriority(entry: SignedLedgerEntry): number {
  if (entry.ns !== MEMBER_NAMESPACE) return 2;
  const parsed = parseMemberKey(entry.key);
  return parsed !== null && parsed.kind === "admit" ? 0 : 1;
}

function excludedOriginsFromRoster(roster: ResolvedRoster): ReadonlySet<ProfileMemberId> {
  const excluded = new Set<ProfileMemberId>(roster.removedMembers);
  for (const memberId of roster.unkeptChildren) {
    excluded.add(memberId);
  }
  for (const memberId of roster.disputedMembers) {
    excluded.add(memberId);
  }
  return excluded;
}

function verifyHeadDocumentSignature(
  head: RelayHeadDocument,
  expectedProfileId: ProfileId,
  expectedMemberId: ProfileMemberId,
  expectedHeadSeq: number,
  signPubKeyB64: string,
): boolean {
  if (
    head.profileId !== expectedProfileId ||
    head.memberId !== expectedMemberId ||
    head.headSeq !== expectedHeadSeq
  ) {
    return false;
  }
  const sigBytes = tryBase64ToBytes(head.sigB64);
  if (sigBytes === null) return false;
  return verifyRelayHead(
    {
      profileId: head.profileId,
      memberId: head.memberId,
      headSeq: head.headSeq,
      prevHeadHash: head.prevHeadHash,
      originSeqHi: head.originSeqHi,
      keyGen: head.keyGen,
      keyRev: head.keyRev,
      objects: head.objects,
      peerHeads: head.peerHeads,
    },
    sigBytes,
    signPubKeyB64,
    head.headHash,
  );
}

function verifyKeyWrapDocumentSignature(
  wrapDoc: RelayKeyWrapDocument,
  expectedProfileId: ProfileId,
  expectedSenderMemberId: ProfileMemberId,
  expectedGen: number,
  signPubKeyB64: string,
): boolean {
  if (
    wrapDoc.profileId !== expectedProfileId ||
    wrapDoc.senderMemberId !== expectedSenderMemberId ||
    wrapDoc.gen !== expectedGen
  ) {
    return false;
  }
  const sigBytes = tryBase64ToBytes(wrapDoc.sigB64);
  if (sigBytes === null) return false;
  return verifyRelayWrap(
    {
      profileId: wrapDoc.profileId,
      senderMemberId: wrapDoc.senderMemberId,
      gen: wrapDoc.gen,
      rev: wrapDoc.rev,
      rosterHash: wrapDoc.rosterHash,
      wraps: wrapDoc.wraps,
    },
    sigBytes,
    signPubKeyB64,
    wrapDoc.digest,
  );
}

interface OwnRelayKeyState {
  readonly headSeq: number;
  readonly headHash: string;
  readonly headCreatedAtMs: number;
  readonly keyGen: number;
  readonly keyRev: number;
  readonly skM: Uint8Array | null;
  readonly wrappedMemberIds: ReadonlySet<ProfileMemberId>;
  readonly forceSnapshot?: boolean;
}

interface DecodedRelayBlobKey {
  readonly uploaderMemberId: ProfileMemberId;
  readonly objId: string;
  readonly blobCek: Uint8Array;
  readonly sha256Ct?: string;
}

export function createProfileRelaySync(input: {
  readonly store: RelayObjectStore;
  readonly ledger: ProfileLedger["Service"];
  readonly keys: MemberKeyPair;
}): ProfileRelaySync {
  const { store, ledger, keys } = input;
  let cachedOwnState: OwnRelayKeyState | null = null;
  const cachedPeerSkByGen = new Map<string, Uint8Array>();
  const firstObservedGapMs = new Map<string, number>();

  const loadProfileAndRoster = Effect.fn("ProfileSync.relayLoadRoster")(function* () {
    const profile = yield* ledger.getProfile().pipe(
      Effect.mapError(
        (cause) =>
          new ProfileRelayError({
            reason: "ledger_failed",
            detail: "Failed to read profile metadata for relay sync.",
            cause,
          }),
      ),
    );
    if (profile === null) {
      return yield* new ProfileRelayError({
        reason: "not_initialized",
        detail: "Profile ledger is not initialized for relay sync.",
      });
    }
    const memberEntries = yield* ledger.listEntries(MEMBER_NAMESPACE).pipe(
      Effect.mapError(
        (cause) =>
          new ProfileRelayError({
            reason: "ledger_failed",
            detail: "Failed to list member entries for relay sync.",
            cause,
          }),
      ),
    );
    const decisions = yield* ledger.listLocalDecisions().pipe(
      Effect.mapError(
        (cause) =>
          new ProfileRelayError({
            reason: "ledger_failed",
            detail: "Failed to list local roster decisions for relay sync.",
            cause,
          }),
      ),
    );
    const roster = resolveRoster(memberEntries, profile.founderMemberId, decisions);
    return { profile, roster } as const;
  });

  const recoverOwnRelayState = Effect.fn("ProfileSync.relayRecoverOwnState")(function* (
    profileId: ProfileId,
    selfMemberId: ProfileMemberId,
  ) {
    if (cachedOwnState !== null) {
      return cachedOwnState;
    }

    const localSelfState = yield* ledger
      .getRelayPeerState(selfMemberId)
      .pipe(Effect.orElseSucceed(() => null));
    const localSelfSeq = localSelfState?.lastSeenHeadSeq ?? 0;

    const headPaths = yield* store.list(`heads/${selfMemberId}/`);
    const parsedHeads = headPaths
      .map((path) => ({ path, parsed: parseHeadPath(path) }))
      .filter(
        (
          item,
        ): item is {
          readonly path: string;
          readonly parsed: NonNullable<ReturnType<typeof parseHeadPath>>;
        } => item.parsed !== null && item.parsed.memberId === selfMemberId,
      )
      .sort((left, right) => left.parsed.headSeq - right.parsed.headSeq);

    let latestValidHead: RelayHeadDocument | null = null;
    const wrapRefByGenRev = new Map<string, RelayHeadObjectRef>();

    for (const item of parsedHeads) {
      const getRes = yield* Effect.result(store.get(item.path));
      if (getRes._tag === "Failure") {
        if (isPerObjectCorruptionError(getRes.failure)) continue;
        return yield* getRes.failure;
      }
      const bytes = getRes.success;
      if (bytes === null) continue;
      const head = parseHeadDocument(bytes);
      if (
        head === null ||
        !verifyHeadDocumentSignature(
          head,
          profileId,
          selfMemberId,
          item.parsed.headSeq,
          keys.signPubB64,
        )
      ) {
        continue;
      }
      latestValidHead = head;
      const wrapPath = formatRelayKeyWrapPath(selfMemberId, head.keyGen, head.keyRev);
      for (const obj of head.objects) {
        if (obj.path === wrapPath) {
          wrapRefByGenRev.set(`${head.keyGen}.${head.keyRev}`, obj);
        }
      }
    }

    const relayMaxSeq = latestValidHead?.headSeq ?? 0;
    if (latestValidHead === null && localSelfSeq === 0) return null;

    // Scan keys/<self>/ ignoring junk filenames so missing/corrupt wraps rotate keyGen+1 instead of colliding at seq 1.
    const keyPaths = yield* store
      .list(`keys/${selfMemberId}/`)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let maxExistingKeyGen = latestValidHead?.keyGen ?? 0;
    for (const keyPath of keyPaths) {
      const parsedKey = parseKeyWrapPath(keyPath);
      if (parsedKey === null || parsedKey.memberId !== selfMemberId) continue;
      if (parsedKey.gen > maxExistingKeyGen) {
        maxExistingKeyGen = parsedKey.gen;
      }
    }

    // Relay was wiped or switched behind localSelfState: advance past localSelfSeq with zero prevHeadHash + snapshot.
    if (localSelfSeq > relayMaxSeq) {
      return {
        headSeq: localSelfSeq,
        headHash: ZERO_HASH,
        headCreatedAtMs: localSelfState?.lastSeenAt ?? 0,
        keyGen: maxExistingKeyGen,
        keyRev: 0,
        skM: null,
        wrappedMemberIds: new Set<ProfileMemberId>(),
        forceSnapshot: true,
      } satisfies OwnRelayKeyState;
    }

    if (latestValidHead === null) return null;

    const expectedWrapPath = formatRelayKeyWrapPath(
      selfMemberId,
      latestValidHead.keyGen,
      latestValidHead.keyRev,
    );
    const expectedWrapRef = wrapRefByGenRev.get(
      `${latestValidHead.keyGen}.${latestValidHead.keyRev}`,
    );

    const wrapGetRes = yield* Effect.result(store.get(expectedWrapPath));
    if (wrapGetRes._tag === "Failure" && !isPerObjectCorruptionError(wrapGetRes.failure)) {
      return yield* wrapGetRes.failure;
    }
    const wrapBytes = wrapGetRes._tag === "Success" ? wrapGetRes.success : null;

    let recoveredSkM: Uint8Array | null = null;
    let recoveredWrappedMembers = new Set<ProfileMemberId>();
    if (
      wrapBytes !== null &&
      (expectedWrapRef === undefined || sha256Hex(wrapBytes) === expectedWrapRef.sha256Ct)
    ) {
      const wrapDoc = parseKeyWrapDocument(wrapBytes);
      if (
        wrapDoc !== null &&
        wrapDoc.rev === latestValidHead.keyRev &&
        verifyKeyWrapDocumentSignature(
          wrapDoc,
          profileId,
          selfMemberId,
          latestValidHead.keyGen,
          keys.signPubB64,
        )
      ) {
        const selfWrap = wrapDoc.wraps.find((entry) => entry.memberId === selfMemberId);
        if (selfWrap !== undefined) {
          const unwrapped = unwrapRelaySenderKey({
            wrap: selfWrap,
            recipientEncPrivDer: keys.encPrivDer,
            profileId,
            senderMemberId: selfMemberId,
            gen: wrapDoc.gen,
          });
          if (Result.isSuccess(unwrapped)) {
            recoveredSkM = unwrapped.success;
            recoveredWrappedMembers = new Set(
              wrapDoc.wraps.map((entry) => entry.memberId as ProfileMemberId),
            );
          }
        }
      }
    }

    const recovered: OwnRelayKeyState = {
      headSeq: latestValidHead.headSeq,
      headHash: latestValidHead.headHash,
      headCreatedAtMs: latestValidHead.createdAtMs,
      keyGen: recoveredSkM !== null ? latestValidHead.keyGen : maxExistingKeyGen,
      keyRev: latestValidHead.keyRev,
      skM: recoveredSkM,
      wrappedMemberIds: recoveredWrappedMembers,
    };
    if (recoveredSkM !== null) {
      cachedOwnState = recovered;
    }
    return recovered;
  });

  const pushToRelay = Effect.fn("ProfileSync.pushToRelay")(
    function* (options?: RelayPushOptions) {
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      const { profile, roster } = yield* loadProfileAndRoster();
      const selfId = profile.memberId;

      const activeMembers = [...roster.activeMembers]
        .filter((memberId) => roster.identities.has(memberId))
        .sort(compareLex);
      if (!activeMembers.includes(selfId)) {
        return yield* new ProfileRelayError({
          reason: "invalid_document",
          detail: "Local member is not active in the profile roster and cannot push to relay.",
        });
      }
      const activeSet = new Set<ProfileMemberId>(activeMembers);

      const prevState = yield* recoverOwnRelayState(profile.profileId, selfId);
      let keyGen = prevState?.keyGen ?? 1;
      let keyRev = prevState?.keyRev ?? 0;
      let skM = prevState?.skM ?? null;
      let needsKeyWrap = false;
      let needsSnapshot = options?.forceSnapshot === true || prevState?.forceSnapshot === true;
      let rotatedKey = false;
      let extendedWrap = false;

      if (prevState === null) {
        skM = Uint8Array.from(NodeCrypto.randomBytes(32));
        keyGen = 1;
        keyRev = 0;
        needsKeyWrap = true;
        needsSnapshot = true;
      } else if (skM === null) {
        // Prior head exists but its key wrap could not be recovered: rotate SK_M[gen+1] at headSeq+1.
        skM = Uint8Array.from(NodeCrypto.randomBytes(32));
        keyGen = prevState.keyGen + 1;
        keyRev = 0;
        needsKeyWrap = true;
        needsSnapshot = true;
        rotatedKey = true;
      } else {
        const removedAny = [...prevState.wrappedMemberIds].some((id) => !activeSet.has(id));
        const addedAny = activeMembers.some((id) => !prevState.wrappedMemberIds.has(id));
        if (options?.forceRotateKey === true || removedAny) {
          // Member removed (-X) or replica succession: rotate SK_M[gen+1] and write a snapshot without re-uploading blobs.
          skM = Uint8Array.from(NodeCrypto.randomBytes(32));
          keyGen = prevState.keyGen + 1;
          keyRev = 0;
          needsKeyWrap = true;
          needsSnapshot = true;
          rotatedKey = true;
        } else if (addedAny) {
          // Member added (+C): extend wrap at rev+1 and write a snapshot without rotating SK_M or re-uploading blobs.
          keyRev = prevState.keyRev + 1;
          needsKeyWrap = true;
          needsSnapshot = true;
          extendedWrap = true;
        }
      }

      const lastPushedFeedSeq = yield* ledger.getCursor(RELAY_SELF_CURSOR_KEY).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to read local relay push cursor.",
              cause,
            }),
        ),
      );
      const newEntries: Array<SignedLedgerEntry> = [];
      const newWithdrawals: Array<SignedWithdrawal> = [];
      let latestFeedSeq = lastPushedFeedSeq;
      let hasMore = true;

      while (hasMore) {
        const page = yield* ledger.pullFeed(latestFeedSeq, 500).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "ledger_failed",
                detail: "Failed to pull local feed for relay push.",
                cause,
              }),
          ),
        );
        for (const item of page.items) {
          if (item.kind === "entry") {
            if (item.entry.originMemberId === selfId) {
              newEntries.push(item.entry);
            }
          } else if (item.withdrawal.originMemberId === selfId) {
            newWithdrawals.push(item.withdrawal);
          }
        }
        latestFeedSeq = page.nextFeedSeq;
        hasMore = page.hasMore && page.items.length > 0;
      }

      // Stamp unreferenced_since immediately after tombstones so re-added identical blobs never reuse old blob_cek.
      if (newEntries.some((entry) => entry.deleted > 0)) {
        yield* ledger.gcUnreferencedBlobs(nowMs, RELAY_BLOB_GC_GRACE_MS).pipe(Effect.ignore);
      }

      const allEntries = yield* ledger.listEntries().pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to list entries for relay push.",
              cause,
            }),
        ),
      );

      const blobHashesToInspect = new Set<string>();
      for (const entry of needsSnapshot || options?.healMissingBlobs === true
        ? allEntries
        : newEntries) {
        for (const hash of entry.blobHashes) {
          blobHashesToInspect.add(hash);
        }
      }
      if (options?.healMissingBlobs === true) {
        for (const entry of allEntries) {
          for (const hash of entry.blobHashes) {
            blobHashesToInspect.add(hash);
          }
        }
      }

      const blobKeysMap: Record<string, RelayBlobKeyDescriptor> = {};
      let uploadedBlobs = 0;
      let healedBlobs = 0;

      for (const blobHash of [...blobHashesToInspect].sort(compareLex)) {
        const existingIdx = yield* ledger.getRelayBlobIndex(blobHash).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "ledger_failed",
                detail: "Failed to read relay_blob_index.",
                cause,
              }),
          ),
        );

        let missingOnRelay = false;
        if (
          existingIdx !== null &&
          existingIdx.unreferencedSince === null &&
          options?.healMissingBlobs === true
        ) {
          const remoteBlob = yield* store.get(
            formatRelayBlobPath(existingIdx.uploaderMemberId, existingIdx.objId),
          );
          if (remoteBlob === null) {
            missingOnRelay = true;
          }
        }

        // Never reuse a previously unreferenced/deleted blob's blob_cek; always allocate a fresh objId + blob_cek.
        const mustUploadFresh =
          existingIdx === null || existingIdx.unreferencedSince !== null || missingOnRelay;

        if (mustUploadFresh) {
          const localBlobBytes = yield* ledger.getBlob(blobHash).pipe(
            Effect.mapError(
              (cause) =>
                new ProfileRelayError({
                  reason: "ledger_failed",
                  detail: "Failed to read local blob bytes for relay upload.",
                  cause,
                }),
            ),
          );
          if (localBlobBytes === null) continue;

          const blobObjId = randomHex(16);
          const encBlob = yield* Effect.fromResult(
            encryptRelayBlob({
              profileId: profile.profileId,
              objId: blobObjId,
              plaintext: localBlobBytes,
            }),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProfileRelayError({
                  reason: "crypto_error",
                  detail: "Failed to encrypt relay blob with fresh blob_cek.",
                  cause,
                }),
            ),
          );

          yield* store.put(formatRelayBlobPath(selfId, blobObjId), encBlob.packet);
          yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, encBlob.packet.byteLength, {
            direction: "sent",
            kind: "blob",
          });
          yield* ledger
            .upsertRelayBlobIndex({
              blobSha256: blobHash,
              uploaderMemberId: selfId,
              objId: blobObjId,
              blobCek: encBlob.blobCek,
              uploadedAt: nowMs,
              unreferencedSince: null,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProfileRelayError({
                    reason: "ledger_failed",
                    detail: "Failed to index uploaded relay blob.",
                    cause,
                  }),
              ),
            );

          blobKeysMap[blobHash] = {
            uploaderMemberId: selfId,
            objId: blobObjId,
            blobCekB64: bytesToBase64(encBlob.blobCek),
            sha256Ct: sha256Hex(encBlob.packet),
          };
          uploadedBlobs += 1;
          if (missingOnRelay) {
            healedBlobs += 1;
          }
        } else {
          blobKeysMap[blobHash] = {
            uploaderMemberId: existingIdx.uploaderMemberId,
            objId: existingIdx.objId,
            blobCekB64: bytesToBase64(existingIdx.blobCek),
          };
        }
      }

      const isHeartbeatDue =
        options?.alwaysOn === true &&
        prevState !== null &&
        nowMs - prevState.headCreatedAtMs >= RELAY_HEARTBEAT_INTERVAL_MS;

      const hasDataToWrite = newEntries.length > 0 || newWithdrawals.length > 0 || healedBlobs > 0;
      if (!needsKeyWrap && !needsSnapshot && !hasDataToWrite && !isHeartbeatDue) {
        return {
          pushed: false,
          headSeq: prevState?.headSeq ?? 0,
          headHash: prevState?.headHash ?? null,
          keyGen,
          keyRev,
          rotatedKey: false,
          extendedWrap: false,
          wroteSnapshot: false,
          isHeartbeat: false,
          uploadedBlobs: 0,
          healedBlobs: 0,
        } satisfies RelayPushResult;
      }

      const headObjects: Array<RelayHeadObjectRef> = [];

      if (needsKeyWrap) {
        const rosterMembers = activeMembers.map((memberId) => {
          const id = roster.identities.get(memberId)!;
          return {
            memberId,
            signPubKey: id.signPubKeyB64,
            encPubKey: id.encPubKeyB64,
          };
        });
        const rosterHash = computeRosterHash(rosterMembers);
        const wraps: Array<RelayWrapEntry> = [];
        for (const member of rosterMembers) {
          const wrapped = yield* Effect.fromResult(
            wrapRelaySenderKey({
              skM,
              recipientEncPubKey: member.encPubKey,
              profileId: profile.profileId,
              senderMemberId: selfId,
              recipientMemberId: member.memberId,
              gen: keyGen,
            }),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProfileRelayError({
                  reason: "crypto_error",
                  detail: "Failed to wrap relay sender key SK_M for roster member.",
                  cause,
                }),
            ),
          );
          wraps.push(wrapped);
        }
        const { digest, sig } = signRelayWrap(
          {
            profileId: profile.profileId,
            senderMemberId: selfId,
            gen: keyGen,
            rev: keyRev,
            rosterHash,
            wraps,
          },
          keys.signPrivDer,
        );
        const wrapDoc: RelayKeyWrapDocument = {
          profileId: profile.profileId,
          senderMemberId: selfId,
          gen: keyGen,
          rev: keyRev,
          rosterHash,
          wraps,
          digest,
          sigB64: bytesToBase64(sig),
        };
        const wrapBytes = encodeJson(wrapDoc);
        const wrapPath = formatRelayKeyWrapPath(selfId, keyGen, keyRev);
        yield* store.put(wrapPath, wrapBytes);
        headObjects.push({
          path: wrapPath,
          objId: `${keyGen}.${keyRev}`,
          sha256Ct: sha256Hex(wrapBytes),
        });
      }

      if (needsSnapshot) {
        const snapObjId = randomHex(16);
        const snapPayload: RelayObjectPayload = {
          kind: "snap",
          entries: allEntries.map(entryToWire),
          withdrawals: newWithdrawals.map(withdrawalToWire),
          blobKeys: blobKeysMap,
        };
        const snapCt = yield* Effect.fromResult(
          encryptRelayObject({
            skM,
            profileId: profile.profileId,
            senderMemberId: selfId,
            gen: keyGen,
            objId: snapObjId,
            plaintext: encodeJson(snapPayload),
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "crypto_error",
                detail: "Failed to encrypt relay snapshot object.",
                cause,
              }),
          ),
        );
        const snapPath = formatRelaySnapPath(selfId, snapObjId);
        yield* store.put(snapPath, snapCt);
        yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, snapCt.byteLength, {
          direction: "sent",
          kind: "delta",
        });
        headObjects.push({
          path: snapPath,
          objId: snapObjId,
          sha256Ct: sha256Hex(snapCt),
        });
      } else if (hasDataToWrite) {
        const deltaObjId = randomHex(16);
        const deltaPayload: RelayObjectPayload = {
          kind: "delta",
          entries: newEntries.map(entryToWire),
          withdrawals: newWithdrawals.map(withdrawalToWire),
          blobKeys: blobKeysMap,
        };
        const deltaCt = yield* Effect.fromResult(
          encryptRelayObject({
            skM,
            profileId: profile.profileId,
            senderMemberId: selfId,
            gen: keyGen,
            objId: deltaObjId,
            plaintext: encodeJson(deltaPayload),
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "crypto_error",
                detail: "Failed to encrypt relay delta object.",
                cause,
              }),
          ),
        );
        const deltaPath = formatRelayDeltaPath(selfId, deltaObjId);
        yield* store.put(deltaPath, deltaCt);
        yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, deltaCt.byteLength, {
          direction: "sent",
          kind: "delta",
        });
        headObjects.push({
          path: deltaPath,
          objId: deltaObjId,
          sha256Ct: sha256Hex(deltaCt),
        });
      }

      const peerStates = yield* ledger.listRelayPeerStates().pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to list relay peer states for head manifest.",
              cause,
            }),
        ),
      );
      const peerHeads: Array<RelayPeerHeadRef> = peerStates
        .filter(
          (peer) =>
            peer.memberId !== selfId && activeSet.has(peer.memberId) && peer.lastSeenHeadSeq > 0,
        )
        .map((peer) => ({
          memberId: peer.memberId,
          headSeq: peer.lastSeenHeadSeq,
          headHash: peer.lastSeenHeadHash,
        }))
        .sort((left, right) => compareLex(left.memberId, right.memberId));

      const nextHeadSeq = (prevState?.headSeq ?? 0) + 1;
      const prevHeadHash = prevState?.headHash ?? ZERO_HASH;
      const originSeqHi = Math.max(0, profile.nextOriginSeq - 1);
      const isHeartbeat = !needsKeyWrap && !needsSnapshot && !hasDataToWrite && isHeartbeatDue;

      const { headHash, sig: headSig } = signRelayHead(
        {
          profileId: profile.profileId,
          memberId: selfId,
          headSeq: nextHeadSeq,
          prevHeadHash,
          originSeqHi,
          keyGen,
          keyRev,
          objects: headObjects,
          peerHeads,
        },
        keys.signPrivDer,
      );

      const headDoc: RelayHeadDocument = {
        profileId: profile.profileId,
        memberId: selfId,
        headSeq: nextHeadSeq,
        prevHeadHash,
        originSeqHi,
        keyGen,
        keyRev,
        createdAtMs: nowMs,
        ...(isHeartbeat ? { isHeartbeat: true } : {}),
        objects: headObjects,
        peerHeads,
        headHash,
        sigB64: bytesToBase64(headSig),
      };

      yield* store.put(formatRelayHeadPath(selfId, nextHeadSeq), encodeJson(headDoc), {
        ifNoneMatch: true,
      });

      yield* ledger.setCursor(RELAY_SELF_CURSOR_KEY, latestFeedSeq).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to advance local relay push cursor.",
              cause,
            }),
        ),
      );
      yield* ledger
        .upsertRelayPeerState({
          memberId: selfId,
          lastSeenHeadSeq: nextHeadSeq,
          lastSeenHeadHash: headHash,
          lastSeenAt: nowMs,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "ledger_failed",
                detail: "Failed to persist own relay head state.",
                cause,
              }),
          ),
        );

      cachedOwnState = {
        headSeq: nextHeadSeq,
        headHash,
        headCreatedAtMs: nowMs,
        keyGen,
        keyRev,
        skM,
        wrappedMemberIds: activeSet,
      };

      // Best-effort prune obsolete own heads strictly older than snapshotHeadSeq - 1 to keep relay head count bounded.
      if (needsSnapshot && nextHeadSeq > 2) {
        const ownHeadPaths = yield* store
          .list(`heads/${selfId}/`)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        for (const headPath of ownHeadPaths) {
          const parsedHead = parseHeadPath(headPath);
          if (
            parsedHead !== null &&
            parsedHead.memberId === selfId &&
            parsedHead.headSeq < nextHeadSeq - 1
          ) {
            yield* store.delete(headPath).pipe(Effect.ignore);
          }
        }
      }

      return {
        pushed: true,
        headSeq: nextHeadSeq,
        headHash,
        keyGen,
        keyRev,
        rotatedKey,
        extendedWrap,
        wroteSnapshot: needsSnapshot,
        isHeartbeat,
        uploadedBlobs,
        healedBlobs,
      } satisfies RelayPushResult;
    },
    (effect) =>
      effect.pipe(
        Effect.tap((result) =>
          Effect.gen(function* () {
            if (result.rotatedKey) {
              yield* FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
                backend: store.kind,
                action: "rotate",
                outcome: "ok",
              });
            }
            if (result.pushed) {
              yield* FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
                backend: store.kind,
                action: "push",
                outcome: "ok",
              });
            }
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
            backend: store.kind,
            action: "push",
            outcome: error.reason === "ssrf_blocked" ? "ssrf_blocked" : "failed",
          }),
        ),
      ),
  );

  // Shares the enclosing pullFromRelay span.
  const mergeRelayEntries = Effect.fnUntraced(function* (
    entries: ReadonlyArray<SignedLedgerEntry>,
    roster: ResolvedRoster,
    nowMs: number,
  ) {
    let remaining = [...entries].sort(
      (left, right) =>
        memberEntryMergePriority(left) - memberEntryMergePriority(right) ||
        left.originSeq - right.originSeq,
    );
    let merged = 0;
    let sawMemberChange = false;
    let progress = true;
    const mergedByClass = new Map<FeatureMetrics.ProfileSyncEntryClass, number>();

    const excludedOrigins = excludedOriginsFromRoster(roster);

    while (progress && remaining.length > 0) {
      progress = false;
      const deferred: Array<SignedLedgerEntry> = [];
      for (const entry of remaining) {
        const res = yield* Effect.result(
          ledger.mergeEntry(entry, {
            wallNowMs: nowMs,
            removedMembers: excludedOrigins,
          }),
        );
        if (res._tag === "Success") {
          if (res.success.outcome === "applied") {
            merged += 1;
            const entryClass = FeatureMetrics.profileSyncEntryClass(entry.ns);
            mergedByClass.set(entryClass, (mergedByClass.get(entryClass) ?? 0) + 1);
            progress = true;
            if (entry.ns === MEMBER_NAMESPACE) {
              sawMemberChange = true;
            }
          }
        } else if (
          res.failure._tag === "InvalidEnvelopeError" &&
          res.failure.reason === "unknown_origin"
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

    return { merged, sawMemberChange } as const;
  });

  // Shares the enclosing pullFromRelay span.
  const fetchVerifiedHead = Effect.fnUntraced(function* (
    headRef: { readonly headSeq: number; readonly path: string },
    profileId: ProfileId,
    peerId: ProfileMemberId,
    signPubKeyB64: string,
  ) {
    const headGetRes = yield* Effect.result(store.get(headRef.path));
    if (headGetRes._tag === "Failure") {
      if (isPerObjectCorruptionError(headGetRes.failure)) return null;
      return yield* headGetRes.failure;
    }
    const rawBytes = headGetRes.success;
    if (rawBytes === null) return null;
    const head = parseHeadDocument(rawBytes);
    if (
      head === null ||
      !verifyHeadDocumentSignature(head, profileId, peerId, headRef.headSeq, signPubKeyB64)
    ) {
      return null;
    }
    return head;
  });

  const pullFromRelay = Effect.fn("ProfileSync.pullFromRelay")(
    function* (options?: RelayPullOptions) {
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      let tlsDateMs: number | null = null;

      if (store.kind === "s3" && store.headDateMs !== undefined) {
        const remoteDate = yield* store.headDateMs().pipe(Effect.orElseSucceed(() => null));
        if (remoteDate !== null) {
          tlsDateMs = remoteDate;
          const report: AuthenticatedClockReport = {
            sourceId: "relay:tls_s3",
            sourceKind: "tls_s3",
            reportedRemoteWallMs: remoteDate,
            observedLocalWallMs: nowMs,
            observedAtMs: nowMs,
          };
          options?.clockTracker?.recordReport(report);
        }
      }

      const headKeys = yield* store.list("heads/");
      const headPathsByMember = new Map<
        ProfileMemberId,
        Array<{ readonly headSeq: number; readonly path: string }>
      >();
      for (const key of headKeys) {
        const parsed = parseHeadPath(key);
        if (parsed === null) continue;
        let list = headPathsByMember.get(parsed.memberId);
        if (list === undefined) {
          list = [];
          headPathsByMember.set(parsed.memberId, list);
        }
        list.push({ headSeq: parsed.headSeq, path: key });
      }
      for (const list of headPathsByMember.values()) {
        list.sort((left, right) => left.headSeq - right.headSeq);
      }

      let mergedEntries = 0;
      let appliedWithdrawals = 0;
      let downloadedBlobs = 0;
      let cloneDetected = false;
      const latestHeadByPeer = new Map<ProfileMemberId, RelayHeadDocument>();
      const activePeerReferencedBlobs = new Set<string>();
      const discoveredBlobKeys = new Map<string, DecodedRelayBlobKey>();
      const peerHeadGaps = new Map<
        ProfileMemberId,
        {
          readonly missingSeq: number;
          readonly highestObservedSeq: number;
          readonly observedHeadCreatedAtMs: number;
          readonly localHeadSeq: number;
        }
      >();

      // Run up to 4 discovery passes so newly admitted members learned in pass 1 are also pulled.
      for (let pass = 0; pass < 4; pass += 1) {
        const { profile, roster } = yield* loadProfileAndRoster();
        const selfId = profile.memberId;
        const excludedOrigins = excludedOriginsFromRoster(roster);
        let passDiscoveredMember = false;

        for (const [peerId, headRefs] of headPathsByMember) {
          if (peerId === selfId) continue;
          if (!roster.activeMembers.has(peerId)) continue;
          const peerIdentity = roster.identities.get(peerId);
          if (peerIdentity === undefined) continue;
          peerHeadGaps.delete(peerId);

          const storedState = yield* ledger.getRelayPeerState(peerId).pipe(
            Effect.mapError(
              (cause) =>
                new ProfileRelayError({
                  reason: "ledger_failed",
                  detail: "Failed to read relay_peer_state.",
                  cause,
                }),
            ),
          );

          const lastSeenSeq = storedState?.lastSeenHeadSeq ?? 0;
          const newerRefs = headRefs.filter((ref) => ref.headSeq > lastSeenSeq);
          const preloadedBySeq = new Map<number, RelayHeadDocument>();
          let refsToVerify: ReadonlyArray<{ readonly headSeq: number; readonly path: string }>;
          let cleanResetFromSeq1 = false;

          if (storedState === null || newerRefs.length > 0) {
            refsToVerify = newerRefs;
          } else {
            const tipRef = headRefs.find((ref) => ref.headSeq === lastSeenSeq);
            const tipHead =
              tipRef !== undefined
                ? yield* fetchVerifiedHead(
                    tipRef,
                    profile.profileId,
                    peerId,
                    peerIdentity.signPubKeyB64,
                  )
                : null;
            if (tipHead !== null && tipHead.headHash === storedState.lastSeenHeadHash) {
              latestHeadByPeer.set(peerId, tipHead);
              continue;
            }
            const seq1Ref = headRefs.find((ref) => ref.headSeq === 1);
            const seq1Head =
              seq1Ref === undefined
                ? null
                : lastSeenSeq === 1
                  ? tipHead
                  : yield* fetchVerifiedHead(
                      seq1Ref,
                      profile.profileId,
                      peerId,
                      peerIdentity.signPubKeyB64,
                    );
            const seq1HasSnapshot =
              seq1Head !== null &&
              seq1Head.prevHeadHash === ZERO_HASH &&
              seq1Head.objects.some((obj) => obj.path.startsWith(`snap/${peerId}/`));
            if (seq1Head !== null && seq1HasSnapshot) {
              cleanResetFromSeq1 = true;
              preloadedBySeq.set(1, seq1Head);
              if (tipHead !== null && tipHead.headSeq !== 1) {
                preloadedBySeq.set(tipHead.headSeq, tipHead);
              }
              refsToVerify = headRefs;
            } else {
              if (tipHead !== null && tipHead.headHash !== storedState.lastSeenHeadHash) {
                cloneDetected = true;
                yield* ledger
                  .upsertAttention({
                    id: `relay_head_fork:${peerId}:${tipHead.headSeq}`,
                    ns: MEMBER_NAMESPACE,
                    key: `${peerId}/replica`,
                    kind: "duplicate_replica",
                    detailJson: stringifyJson({
                      reason: "relay_head_fork",
                      memberId: peerId,
                      headSeq: tipHead.headSeq,
                      existingHeadHash: storedState.lastSeenHeadHash,
                      conflictingHeadHash: tipHead.headHash,
                    }),
                    createdAt: formatIsoFromMs(nowMs),
                  })
                  .pipe(Effect.ignore);
              }
              continue;
            }
          }

          // Verify only the fetched heads for peerId and collect key wrap refs.
          const verifiedHeads: Array<RelayHeadDocument> = [];
          const verifiedBySeq = new Map<number, RelayHeadDocument>();
          const wrapRefByGen = new Map<
            number,
            { readonly rev: number; readonly ref: RelayHeadObjectRef }
          >();
          let peerForked = false;
          let candidateRebaselineHead: RelayHeadDocument | null = null;
          let rebaselineFallbackExpectedPrev: string | null = null;

          for (const headRef of refsToVerify) {
            const head =
              preloadedBySeq.get(headRef.headSeq) ??
              (yield* fetchVerifiedHead(
                headRef,
                profile.profileId,
                peerId,
                peerIdentity.signPubKeyB64,
              ));
            if (head === null) continue;

            if (cleanResetFromSeq1) {
              const prevVerified = verifiedHeads[verifiedHeads.length - 1];
              const expectedPrevHash =
                head.headSeq === 1
                  ? ZERO_HASH
                  : prevVerified !== undefined && head.headSeq === prevVerified.headSeq + 1
                    ? prevVerified.headHash
                    : null;
              if (expectedPrevHash !== null && head.prevHeadHash !== expectedPrevHash) {
                cloneDetected = true;
                peerForked = true;
                yield* ledger
                  .upsertAttention({
                    id: `relay_head_chain:${peerId}:${head.headSeq}`,
                    ns: MEMBER_NAMESPACE,
                    key: `${peerId}/replica`,
                    kind: "duplicate_replica",
                    detailJson: stringifyJson({
                      reason: "relay_head_chain_mismatch",
                      memberId: peerId,
                      headSeq: head.headSeq,
                      expectedPrevHash,
                      actualPrevHash: head.prevHeadHash,
                    }),
                    createdAt: formatIsoFromMs(nowMs),
                  })
                  .pipe(Effect.ignore);
                continue;
              }
              if (head.headSeq === 1) {
                candidateRebaselineHead = head;
              }
            } else {
              if (
                storedState !== null &&
                head.headSeq === storedState.lastSeenHeadSeq &&
                head.headHash !== storedState.lastSeenHeadHash
              ) {
                cloneDetected = true;
                peerForked = true;
                yield* ledger
                  .upsertAttention({
                    id: `relay_head_fork:${peerId}:${head.headSeq}`,
                    ns: MEMBER_NAMESPACE,
                    key: `${peerId}/replica`,
                    kind: "duplicate_replica",
                    detailJson: stringifyJson({
                      reason: "relay_head_fork",
                      memberId: peerId,
                      headSeq: head.headSeq,
                      existingHeadHash: storedState.lastSeenHeadHash,
                      conflictingHeadHash: head.headHash,
                    }),
                    createdAt: formatIsoFromMs(nowMs),
                  })
                  .pipe(Effect.ignore);
                continue;
              }

              const prevVerified = verifiedHeads[verifiedHeads.length - 1];
              const expectedPrevHash =
                head.headSeq === 1
                  ? ZERO_HASH
                  : storedState !== null && head.headSeq === storedState.lastSeenHeadSeq + 1
                    ? storedState.lastSeenHeadHash
                    : prevVerified !== undefined && head.headSeq === prevVerified.headSeq + 1
                      ? prevVerified.headHash
                      : null;

              if (expectedPrevHash !== null && head.prevHeadHash !== expectedPrevHash) {
                const isCleanRebaselineCandidate =
                  storedState !== null &&
                  head.headSeq === storedState.lastSeenHeadSeq + 1 &&
                  head.prevHeadHash === ZERO_HASH &&
                  head.objects.some((obj) => obj.path.startsWith(`snap/${peerId}/`));
                if (isCleanRebaselineCandidate) {
                  candidateRebaselineHead = head;
                  rebaselineFallbackExpectedPrev = expectedPrevHash;
                } else {
                  cloneDetected = true;
                  peerForked = true;
                  yield* ledger
                    .upsertAttention({
                      id: `relay_head_chain:${peerId}:${head.headSeq}`,
                      ns: MEMBER_NAMESPACE,
                      key: `${peerId}/replica`,
                      kind: "duplicate_replica",
                      detailJson: stringifyJson({
                        reason: "relay_head_chain_mismatch",
                        memberId: peerId,
                        headSeq: head.headSeq,
                        expectedPrevHash,
                        actualPrevHash: head.prevHeadHash,
                      }),
                      createdAt: formatIsoFromMs(nowMs),
                    })
                    .pipe(Effect.ignore);
                  continue;
                }
              }
            }

            verifiedHeads.push(head);
            verifiedBySeq.set(head.headSeq, head);
            for (const obj of head.objects) {
              if (obj.path.startsWith(`keys/${peerId}/`)) {
                const expectedPath = formatRelayKeyWrapPath(peerId, head.keyGen, head.keyRev);
                if (obj.path === expectedPath) {
                  const existing = wrapRefByGen.get(head.keyGen);
                  if (existing === undefined || head.keyRev > existing.rev) {
                    wrapRefByGen.set(head.keyGen, { rev: head.keyRev, ref: obj });
                  }
                }
              }
            }
          }

          if (verifiedHeads.length === 0) continue;
          const latestVerified = verifiedHeads[verifiedHeads.length - 1]!;
          latestHeadByPeer.set(peerId, latestVerified);

          if (candidateRebaselineHead !== null) {
            const peerPrefix = `${peerId}:`;
            for (const cacheKey of Array.from(cachedPeerSkByGen.keys())) {
              if (cacheKey.startsWith(peerPrefix)) {
                cachedPeerSkByGen.delete(cacheKey);
              }
            }
          }

          // Unwrap every SK_P[gen] whose verified key wrap includes localMemberId.
          const skByGen = new Map<number, Uint8Array>();
          const unwrapKeyWrapBytes = (
            wrapBytes: Uint8Array,
            gen: number,
            expectedRev?: number,
          ): Uint8Array | null => {
            const wrapDoc = parseKeyWrapDocument(wrapBytes);
            if (
              wrapDoc === null ||
              (expectedRev !== undefined && wrapDoc.rev !== expectedRev) ||
              !verifyKeyWrapDocumentSignature(
                wrapDoc,
                profile.profileId,
                peerId,
                gen,
                peerIdentity.signPubKeyB64,
              )
            ) {
              return null;
            }
            const myWrap = wrapDoc.wraps.find((wrap) => wrap.memberId === selfId);
            if (myWrap === undefined) return null;
            const unwrapped = unwrapRelaySenderKey({
              wrap: myWrap,
              recipientEncPrivDer: keys.encPrivDer,
              profileId: profile.profileId,
              senderMemberId: peerId,
              gen,
            });
            return Result.isSuccess(unwrapped) ? unwrapped.success : null;
          };

          for (const [gen, wrapInfo] of wrapRefByGen) {
            const wrapGetRes = yield* Effect.result(store.get(wrapInfo.ref.path));
            if (wrapGetRes._tag === "Failure") {
              if (isPerObjectCorruptionError(wrapGetRes.failure)) continue;
              return yield* wrapGetRes.failure;
            }
            const wrapBytes = wrapGetRes.success;
            if (wrapBytes === null || sha256Hex(wrapBytes) !== wrapInfo.ref.sha256Ct) {
              continue;
            }
            const sk = unwrapKeyWrapBytes(wrapBytes, gen);
            if (sk !== null) {
              skByGen.set(gen, sk);
              cachedPeerSkByGen.set(`${peerId}:${gen}`, sk);
            }
          }

          // Recover SK_P[gen] from cache or signed key wrap object when incremental delta heads omit older wrap refs.
          for (const head of verifiedHeads) {
            if (skByGen.has(head.keyGen)) continue;
            const cachedSk = cachedPeerSkByGen.get(`${peerId}:${head.keyGen}`);
            if (cachedSk !== undefined) {
              skByGen.set(head.keyGen, cachedSk);
              continue;
            }
            const wrapPath = formatRelayKeyWrapPath(peerId, head.keyGen, head.keyRev);
            const wrapGetRes = yield* Effect.result(store.get(wrapPath));
            if (wrapGetRes._tag === "Failure") {
              if (isPerObjectCorruptionError(wrapGetRes.failure)) continue;
              return yield* wrapGetRes.failure;
            }
            const wrapBytes = wrapGetRes.success;
            if (wrapBytes === null) continue;
            const sk = unwrapKeyWrapBytes(wrapBytes, head.keyGen, head.keyRev);
            if (sk !== null) {
              skByGen.set(head.keyGen, sk);
              cachedPeerSkByGen.set(`${peerId}:${head.keyGen}`, sk);
            }
          }

          const findLatestReadableSnapshotAfter = (
            minExclusiveSeq: number,
          ): RelayHeadDocument | null => {
            let best: RelayHeadDocument | null = null;
            for (const candidate of verifiedHeads) {
              if (candidate.headSeq <= minExclusiveSeq) continue;
              if (!skByGen.has(candidate.keyGen)) continue;
              if (candidate.objects.some((obj) => obj.path.startsWith(`snap/${peerId}/`))) {
                best = candidate;
              }
            }
            return best;
          };

          // Process contiguous heads from lastSeen+1 (or clean reset snapshot); jump forward only to a readable snapshot beyond a gap.
          let expectedSeq =
            candidateRebaselineHead !== null ? candidateRebaselineHead.headSeq : lastSeenSeq + 1;
          if (candidateRebaselineHead === null && lastSeenSeq === 0) {
            const latestSnap = findLatestReadableSnapshotAfter(0);
            if (latestSnap !== null) {
              expectedSeq = latestSnap.headSeq;
            }
          }

          let maxIngestedHead: RelayHeadDocument | null = null;
          let rebaselineVerified = false;
          while (expectedSeq <= latestVerified.headSeq) {
            const head = verifiedBySeq.get(expectedSeq);
            if (head === undefined) {
              const catchUpSnap = findLatestReadableSnapshotAfter(expectedSeq);
              if (catchUpSnap !== null) {
                expectedSeq = catchUpSnap.headSeq;
                continue;
              }
              peerHeadGaps.set(peerId, {
                missingSeq: expectedSeq,
                highestObservedSeq: latestVerified.headSeq,
                observedHeadCreatedAtMs: latestVerified.createdAtMs,
                localHeadSeq: maxIngestedHead?.headSeq ?? lastSeenSeq,
              });
              break;
            }

            const skP = skByGen.get(head.keyGen);
            const dataObjects = head.objects.filter(
              (obj) =>
                obj.path.startsWith(`deltas/${peerId}/`) || obj.path.startsWith(`snap/${peerId}/`),
            );

            if (dataObjects.length > 0 && skP === undefined) {
              const catchUpSnap = findLatestReadableSnapshotAfter(expectedSeq);
              if (catchUpSnap !== null) {
                expectedSeq = catchUpSnap.headSeq;
                continue;
              }
              break;
            }

            let headClean = true;
            let decryptedSnapshotInHead = false;
            for (const objRef of dataObjects) {
              const ctGetRes = yield* Effect.result(store.get(objRef.path));
              if (ctGetRes._tag === "Failure") {
                if (isPerObjectCorruptionError(ctGetRes.failure)) {
                  headClean = false;
                  continue;
                }
                return yield* ctGetRes.failure;
              }
              const ctBytes = ctGetRes.success;
              if (ctBytes === null || sha256Hex(ctBytes) !== objRef.sha256Ct) {
                headClean = false;
                continue;
              }
              yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, ctBytes.byteLength, {
                direction: "received",
                kind: "delta",
              });
              const decrypted = decryptRelayObject({
                skM: skP!,
                profileId: profile.profileId,
                senderMemberId: peerId,
                gen: head.keyGen,
                objId: objRef.objId,
                packet: ctBytes,
              });
              if (Result.isFailure(decrypted)) {
                headClean = false;
                continue;
              }
              const payload = parseRelayObjectPayload(decrypted.success);
              if (payload === null) {
                headClean = false;
                continue;
              }
              if (objRef.path.startsWith(`snap/${peerId}/`) && payload.kind === "snap") {
                decryptedSnapshotInHead = true;
              }

              const decodedEntries: Array<SignedLedgerEntry> = [];
              let payloadMalformed = false;
              for (const rawEntry of payload.entries) {
                const decoded = tryWireToEntry(rawEntry);
                if (decoded === null) {
                  payloadMalformed = true;
                  break;
                }
                decodedEntries.push(decoded);
              }
              const decodedWithdrawals: Array<SignedWithdrawal> = [];
              if (!payloadMalformed) {
                for (const rawWithdrawal of payload.withdrawals) {
                  const decoded = tryWireToWithdrawal(rawWithdrawal);
                  if (decoded === null) {
                    payloadMalformed = true;
                    break;
                  }
                  decodedWithdrawals.push(decoded);
                }
              }
              if (payloadMalformed) {
                headClean = false;
                continue;
              }

              const memberBatch = decodedEntries.filter((entry) => entry.ns === MEMBER_NAMESPACE);
              const dataBatch = decodedEntries.filter((entry) => entry.ns !== MEMBER_NAMESPACE);

              const memberRes = yield* mergeRelayEntries(memberBatch, roster, nowMs);
              mergedEntries += memberRes.merged;
              if (memberRes.sawMemberChange) {
                passDiscoveredMember = true;
              }

              for (const withdrawal of decodedWithdrawals) {
                const wRes = yield* Effect.result(
                  ledger.applyWithdrawWithReplacements(withdrawal, {
                    wallNowMs: nowMs,
                    removedMembers: excludedOrigins,
                  }),
                );
                if (wRes._tag === "Success" && wRes.success.applied) {
                  appliedWithdrawals += 1;
                  mergedEntries += wRes.success.appliedReplacements.length;
                }
              }

              const dataRes = yield* mergeRelayEntries(dataBatch, roster, nowMs);
              mergedEntries += dataRes.merged;

              for (const [blobHash, descriptor] of Object.entries(payload.blobKeys)) {
                const decodedCek = tryBase64ToBytes(descriptor.blobCekB64);
                if (decodedCek === null || decodedCek.byteLength !== 32) {
                  continue;
                }
                if (payload.kind === "snap") {
                  activePeerReferencedBlobs.add(blobHash);
                }
                // Ignore foreign uploaderMemberId claims so peers cannot poison another member's relay_blob_index row.
                if (descriptor.uploaderMemberId !== peerId) {
                  continue;
                }
                const existingIdx = yield* ledger
                  .getRelayBlobIndex(blobHash)
                  .pipe(Effect.orElseSucceed(() => null));
                // Never allow a remote peer descriptor to overwrite a self-owned blob index row.
                if (existingIdx !== null && existingIdx.uploaderMemberId === selfId) {
                  continue;
                }
                discoveredBlobKeys.set(blobHash, {
                  uploaderMemberId: descriptor.uploaderMemberId,
                  objId: descriptor.objId,
                  blobCek: decodedCek,
                  ...(descriptor.sha256Ct !== undefined ? { sha256Ct: descriptor.sha256Ct } : {}),
                });
                yield* ledger
                  .upsertRelayBlobIndex({
                    blobSha256: blobHash,
                    uploaderMemberId: descriptor.uploaderMemberId,
                    objId: descriptor.objId,
                    blobCek: decodedCek,
                    uploadedAt: nowMs,
                    unreferencedSince: null,
                  })
                  .pipe(Effect.ignore);
              }
            }

            if (!headClean) {
              if (
                candidateRebaselineHead !== null &&
                head.headSeq === candidateRebaselineHead.headSeq
              ) {
                break;
              }
              const catchUpSnap = findLatestReadableSnapshotAfter(expectedSeq);
              if (catchUpSnap !== null) {
                expectedSeq = catchUpSnap.headSeq;
                continue;
              }
              if (expectedSeq < latestVerified.headSeq) {
                peerHeadGaps.set(peerId, {
                  missingSeq: expectedSeq,
                  highestObservedSeq: latestVerified.headSeq,
                  observedHeadCreatedAtMs: latestVerified.createdAtMs,
                  localHeadSeq: maxIngestedHead?.headSeq ?? lastSeenSeq,
                });
              }
              break;
            }

            if (
              candidateRebaselineHead !== null &&
              head.headSeq === candidateRebaselineHead.headSeq &&
              decryptedSnapshotInHead
            ) {
              rebaselineVerified = true;
            }
            maxIngestedHead = head;
            expectedSeq = head.headSeq + 1;
          }

          if (candidateRebaselineHead !== null && !rebaselineVerified) {
            cloneDetected = true;
            peerForked = true;
            yield* ledger
              .upsertAttention({
                id: cleanResetFromSeq1
                  ? `relay_head_fork:${peerId}:${candidateRebaselineHead.headSeq}`
                  : `relay_head_chain:${peerId}:${candidateRebaselineHead.headSeq}`,
                ns: MEMBER_NAMESPACE,
                key: `${peerId}/replica`,
                kind: "duplicate_replica",
                detailJson: stringifyJson(
                  cleanResetFromSeq1
                    ? {
                        reason: "relay_head_fork",
                        memberId: peerId,
                        headSeq: candidateRebaselineHead.headSeq,
                        existingHeadHash: storedState?.lastSeenHeadHash ?? ZERO_HASH,
                        conflictingHeadHash: candidateRebaselineHead.headHash,
                      }
                    : {
                        reason: "relay_head_chain_mismatch",
                        memberId: peerId,
                        headSeq: candidateRebaselineHead.headSeq,
                        expectedPrevHash: rebaselineFallbackExpectedPrev ?? ZERO_HASH,
                        actualPrevHash: candidateRebaselineHead.prevHeadHash,
                      },
                ),
                createdAt: formatIsoFromMs(nowMs),
              })
              .pipe(Effect.ignore);
          }

          if (
            !peerForked &&
            maxIngestedHead !== null &&
            (rebaselineVerified || maxIngestedHead.headSeq > lastSeenSeq)
          ) {
            yield* ledger
              .upsertRelayPeerState({
                memberId: peerId,
                lastSeenHeadSeq: maxIngestedHead.headSeq,
                lastSeenHeadHash: maxIngestedHead.headHash,
                lastSeenAt: nowMs,
              })
              .pipe(Effect.ignore);
          }
        }

        if (!passDiscoveredMember) break;
      }

      // Purge entries of newly removed members AND unkept children, then download all missing blobs.
      const { profile: finalProfile, roster: finalRoster } = yield* loadProfileAndRoster();
      for (const removedId of finalRoster.removedMembers) {
        yield* ledger.purgeRemovedOriginEntries(removedId).pipe(Effect.ignore);
      }
      for (const unkeptId of finalRoster.unkeptChildren) {
        yield* ledger.purgeRemovedOriginEntries(unkeptId).pipe(Effect.ignore);
      }

      const allEntries = yield* ledger.listEntries().pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to list entries for relay blob download.",
              cause,
            }),
        ),
      );
      const capByHash = new Map<string, number>();
      for (const entry of allEntries) {
        const cap = maxBlobBytesForNamespace(entry.ns, options?.maxBlobBytes);
        for (const hash of entry.blobHashes) {
          const prev = capByHash.get(hash);
          if (prev === undefined || cap > prev) capByHash.set(hash, cap);
        }
      }

      for (const [blobHash, cap] of capByHash) {
        const exists = yield* ledger.hasBlob(blobHash).pipe(Effect.orElseSucceed(() => false));
        if (exists) continue;
        const fromPayload = discoveredBlobKeys.get(blobHash);
        const fromIndex =
          fromPayload === undefined
            ? yield* ledger.getRelayBlobIndex(blobHash).pipe(Effect.orElseSucceed(() => null))
            : null;
        const uploaderMemberId = fromPayload?.uploaderMemberId ?? fromIndex?.uploaderMemberId;
        const objId = fromPayload?.objId ?? fromIndex?.objId;
        const blobCek = fromPayload?.blobCek ?? fromIndex?.blobCek;
        if (uploaderMemberId === undefined || objId === undefined || blobCek === undefined) {
          continue;
        }

        const blobGetRes = yield* Effect.result(
          store.get(formatRelayBlobPath(uploaderMemberId, objId)),
        );
        if (blobGetRes._tag === "Failure") {
          if (isPerObjectCorruptionError(blobGetRes.failure)) continue;
          return yield* blobGetRes.failure;
        }
        const ctBytes = blobGetRes.success;
        if (ctBytes === null) continue;
        if (fromPayload?.sha256Ct !== undefined && sha256Hex(ctBytes) !== fromPayload.sha256Ct) {
          continue;
        }
        const decryptedBlob = decryptRelayBlob({
          profileId: finalProfile.profileId,
          objId,
          expectedSha256Plaintext: blobHash,
          blobCek,
          packet: ctBytes,
        });
        if (Result.isFailure(decryptedBlob)) continue;
        if (decryptedBlob.success.byteLength > cap) continue;

        yield* ledger.putBlob(decryptedBlob.success, nowMs).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "ledger_failed",
                detail: "Failed to persist decrypted relay blob.",
                cause,
              }),
          ),
        );
        yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, ctBytes.byteLength, {
          direction: "received",
          kind: "blob",
        });
        downloadedBlobs += 1;
      }

      // Check peer_heads withholding gaps and missing head sequence gaps after grace period.
      const graceMs =
        options?.withholdingGraceMs ??
        (store.kind === "s3" ? RELAY_S3_WITHHOLDING_GRACE_MS : RELAY_FOLDER_WITHHOLDING_GRACE_MS);
      const withholdingWarnings: Array<RelayWithholdingWarning> = [];
      const warnedGapKeys = new Set<string>();

      for (const [peerId, gap] of peerHeadGaps) {
        if (peerId === finalProfile.memberId || !finalRoster.activeMembers.has(peerId)) {
          continue;
        }
        const gapKey = `seq_gap:${peerId}:${gap.missingSeq}`;
        const observedStart = firstObservedGapMs.get(gapKey);
        const candidateStart =
          gap.observedHeadCreatedAtMs <= nowMs ? gap.observedHeadCreatedAtMs : nowMs;
        const startedAt =
          observedStart !== undefined ? Math.min(observedStart, candidateStart) : candidateStart;
        firstObservedGapMs.set(gapKey, startedAt);

        if (nowMs - startedAt >= graceMs) {
          warnedGapKeys.add(`${peerId}:${gap.highestObservedSeq}`);
          withholdingWarnings.push({
            missingMemberId: peerId,
            reportedByMemberId: peerId,
            claimedHeadSeq: gap.highestObservedSeq,
            localHeadSeq: gap.localHeadSeq,
          });
          yield* ledger
            .upsertAttention({
              id: `relay_gap:${peerId}`,
              ns: "relay",
              key: peerId,
              kind: "relay_gap",
              detailJson: stringifyJson({
                message: `Relay is missing head ${gap.missingSeq} from ${peerId}`,
                missingMemberId: peerId,
                missingSeq: gap.missingSeq,
                claimedHeadSeq: gap.highestObservedSeq,
                localHeadSeq: gap.localHeadSeq,
              }),
              createdAt: formatIsoFromMs(nowMs),
            })
            .pipe(Effect.ignore);
        }
      }

      for (const gapKey of Array.from(firstObservedGapMs.keys())) {
        if (!gapKey.startsWith("seq_gap:")) continue;
        const memberId = gapKey.slice("seq_gap:".length).split(":")[0] as ProfileMemberId;
        if (!peerHeadGaps.has(memberId)) {
          firstObservedGapMs.delete(gapKey);
        }
      }

      for (const [reportingPeerId, latestHead] of latestHeadByPeer) {
        for (const claim of latestHead.peerHeads) {
          const missingId = claim.memberId as ProfileMemberId;
          if (missingId === finalProfile.memberId || !finalRoster.activeMembers.has(missingId)) {
            continue;
          }
          const localPeerState = yield* ledger
            .getRelayPeerState(missingId)
            .pipe(Effect.orElseSucceed(() => null));
          const localSeq = localPeerState?.lastSeenHeadSeq ?? 0;
          const gapKey = `${missingId}:${claim.headSeq}`;
          if (claim.headSeq > localSeq) {
            const observedStart = firstObservedGapMs.get(gapKey);
            const candidateStart = latestHead.createdAtMs <= nowMs ? latestHead.createdAtMs : nowMs;
            const startedAt =
              observedStart !== undefined
                ? Math.min(observedStart, candidateStart)
                : candidateStart;
            firstObservedGapMs.set(gapKey, startedAt);

            if (
              nowMs - startedAt >= graceMs &&
              !warnedGapKeys.has(`${missingId}:${claim.headSeq}`)
            ) {
              withholdingWarnings.push({
                missingMemberId: missingId,
                reportedByMemberId: reportingPeerId,
                claimedHeadSeq: claim.headSeq,
                localHeadSeq: localSeq,
              });
              yield* ledger
                .upsertAttention({
                  id: `relay_gap:${missingId}`,
                  ns: "relay",
                  key: missingId,
                  kind: "relay_gap",
                  detailJson: stringifyJson({
                    message: `Relay is missing updates from ${missingId}`,
                    missingMemberId: missingId,
                    reportedByMemberId: reportingPeerId,
                    claimedHeadSeq: claim.headSeq,
                    localHeadSeq: localSeq,
                  }),
                  createdAt: formatIsoFromMs(nowMs),
                })
                .pipe(Effect.ignore);
            }
          } else {
            firstObservedGapMs.delete(gapKey);
          }
        }
      }

      return {
        mergedEntries,
        appliedWithdrawals,
        downloadedBlobs,
        cloneDetected,
        withholdingWarnings,
        activePeerReferencedBlobs,
        tlsDateMs,
      } satisfies RelayPullResult;
    },
    (effect) =>
      effect.pipe(
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
            backend: store.kind,
            action: "pull",
            outcome: "ok",
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
            backend: store.kind,
            action: "pull",
            outcome: error.reason === "ssrf_blocked" ? "ssrf_blocked" : "failed",
          }),
        ),
      ),
  );

  const gcRelayBlobs = Effect.fn("ProfileSync.gcRelayBlobs")(
    function* (options?: RelayGcOptions) {
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      const gracePeriodMs = options?.gracePeriodMs ?? RELAY_BLOB_GC_GRACE_MS;
      const { profile } = yield* loadProfileAndRoster();
      const selfId = profile.memberId;

      // Refresh unreferenced_since markers in relay_blob_index based on local ledger root set.
      yield* ledger.gcUnreferencedBlobs(nowMs, gracePeriodMs).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to refresh local blob reference markers before relay GC.",
              cause,
            }),
        ),
      );

      if (options?.activePeerReferencedBlobs !== undefined) {
        for (const hash of options.activePeerReferencedBlobs) {
          const existing = yield* ledger
            .getRelayBlobIndex(hash)
            .pipe(Effect.orElseSucceed(() => null));
          if (existing !== null && existing.unreferencedSince !== null) {
            yield* ledger
              .upsertRelayBlobIndex({ ...existing, unreferencedSince: null })
              .pipe(Effect.ignore);
          }
        }
      }

      const candidates = yield* ledger.listUnreferencedRelayBlobs(nowMs - gracePeriodMs).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRelayError({
              reason: "ledger_failed",
              detail: "Failed to list expired unreferenced relay blobs.",
              cause,
            }),
        ),
      );

      const deletedBlobHashes: Array<string> = [];
      let skippedOtherUploaderCount = 0;

      for (const candidate of candidates) {
        if (options?.activePeerReferencedBlobs?.has(candidate.blobSha256)) {
          continue;
        }
        // Uploader-owned GC: only delete blobs uploaded by this member.
        if (candidate.uploaderMemberId !== selfId) {
          skippedOtherUploaderCount += 1;
          continue;
        }
        yield* store.delete(formatRelayBlobPath(selfId, candidate.objId));
        yield* ledger.deleteRelayBlobIndex(candidate.blobSha256).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRelayError({
                reason: "ledger_failed",
                detail: "Failed to remove deleted blob from relay_blob_index.",
                cause,
              }),
          ),
        );
        deletedBlobHashes.push(candidate.blobSha256);
      }

      return {
        deletedBlobHashes,
        skippedOtherUploaderCount,
      } satisfies RelayGcResult;
    },
    (effect) =>
      effect.pipe(
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
            backend: store.kind,
            action: "gc",
            outcome: "ok",
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
            backend: store.kind,
            action: "gc",
            outcome: error.reason === "ssrf_blocked" ? "ssrf_blocked" : "failed",
          }),
        ),
      ),
  );

  return {
    pushToRelay,
    pullFromRelay,
    gcRelayBlobs,
  };
}
