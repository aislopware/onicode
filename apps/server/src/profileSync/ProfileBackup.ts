// oxlint-disable effecttsgo/node-builtin-import -- ProfileBackup generates random IDs for newly imported profiles.
import * as NodeCrypto from "node:crypto";

import type {
  EnvironmentId,
  ExecutionEnvironmentPlatform,
  IsoDateTime,
  ProfileId,
  ProfileMemberId,
  ProfileReplicaId,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type MemberKeyPair,
  type ProfileBackupKdfParams,
  bytesToBase64,
  decryptProfileBackup,
  encryptProfileBackup,
  sha256Hex,
  tryBase64ToBytes,
} from "./ProfileCrypto.ts";
import type { AuthorBatchItem, ProfileLedger, ProfileStateRow } from "./ProfileLedger.ts";
import {
  MEMBER_NAMESPACE,
  PROFILE_NAMESPACE,
  buildReplicaSuccessionPayload,
  encodeMemberAdmitValue,
  encodeMemberReplicaValue,
  encodeMemberSelfValue,
  memberAdmitKey,
  memberReplicaKey,
  memberSelfKey,
} from "./ProfileMembership.ts";

const PROFILE_BACKUP_DOCUMENT_VERSION = 1;

const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

const BackupEntrySchema = Schema.Struct({
  ns: Schema.String,
  key: Schema.String,
  schemaVer: Schema.Int,
  valueB64: Schema.NullOr(Schema.String),
  blobHashes: Schema.Array(Schema.String),
});

const BackupBlobSchema = Schema.Struct({
  hash: Schema.String,
  bytesB64: Schema.String,
});

const BackupDocumentSchema = Schema.Struct({
  formatVersion: Schema.Literal(PROFILE_BACKUP_DOCUMENT_VERSION),
  exportedAtMs: Schema.Number,
  profileName: Schema.optionalKey(Schema.String),
  entries: Schema.Array(BackupEntrySchema),
  blobs: Schema.Array(BackupBlobSchema),
});

export type ProfileBackupDocument = typeof BackupDocumentSchema.Type;

const decodeBackupDocumentJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(BackupDocumentSchema),
);
const encodeBackupDocumentJson = Schema.encodeSync(Schema.fromJsonString(BackupDocumentSchema));

export class ProfileBackupError extends Schema.TaggedError<ProfileBackupError>()(
  "ProfileBackupError",
  {
    reason: Schema.Literals([
      "not_initialized",
      "empty_passphrase",
      "invalid_passphrase",
      "invalid_format",
      "integrity_error",
      "crypto_failed",
      "ledger_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Profile backup failed (${this.reason}): ${this.detail}`;
  }
}

export interface ExportProfileBackupOptions {
  readonly nowMs?: number;
  readonly profileName?: string;
  readonly kdf?: ProfileBackupKdfParams;
}

export interface ExportProfileBackupResult {
  readonly bytes: Uint8Array;
  readonly entryCount: number;
  readonly blobCount: number;
  readonly exportedAtMs: number;
}

export interface ImportProfileBackupOptions {
  readonly nowMs?: number;
  readonly alwaysOn?: boolean;
  readonly origins?: ReadonlyArray<string>;
  readonly profileId?: ProfileId;
  readonly memberId?: ProfileMemberId;
  readonly replicaId?: ProfileReplicaId;
}

export interface ImportProfileBackupResult {
  readonly profile: ProfileStateRow;
  readonly importedEntryCount: number;
  readonly importedBlobCount: number;
  readonly profileName?: string;
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function randomId(prefix: string): string {
  return `${prefix}-${NodeCrypto.randomBytes(16).toString("hex")}`;
}

function serializeBackupDocument(doc: ProfileBackupDocument): Uint8Array {
  return UTF8_ENCODER.encode(encodeBackupDocumentJson(doc));
}

function parseBackupDocument(bytes: Uint8Array): ProfileBackupDocument | null {
  try {
    const text = UTF8_DECODER.decode(bytes);
    return Option.getOrNull(decodeBackupDocumentJson(text));
  } catch {
    return null;
  }
}

function formatIsoFromMs(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function synthesizeMissingLegacyPoolBackupEntries(
  legacyValue: Uint8Array,
  allPerPoolKeys: ReadonlySet<string>,
): ReadonlyArray<ProfileBackupDocument["entries"][number]> {
  const entries: Array<ProfileBackupDocument["entries"][number]> = [];
  try {
    const decoded = JSON.parse(new TextDecoder().decode(legacyValue));
    if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)) {
      const encoder = new TextEncoder();
      for (const [poolId, rawPool] of Object.entries(decoded as Record<string, unknown>)) {
        if (allPerPoolKeys.has(poolId)) continue;
        entries.push({
          ns: "provider-pool",
          key: poolId,
          schemaVer: 1,
          valueB64: bytesToBase64(encoder.encode(JSON.stringify(rawPool))),
          blobHashes: [],
        });
      }
    }
  } catch {
    // Ignore corrupt legacy JSON payload.
  }
  return entries;
}

export const exportProfileBackup = Effect.fn("ProfileSync.exportProfileBackup")(function* (
  ledger: ProfileLedger["Service"],
  passphrase: string,
  options?: ExportProfileBackupOptions,
) {
  const normalizedPassphrase = passphrase.normalize("NFKC");
  if (normalizedPassphrase.length === 0) {
    return yield* new ProfileBackupError({
      reason: "empty_passphrase",
      detail: "Backup passphrase must not be empty.",
    });
  }

  const profile = yield* ledger.getProfile().pipe(
    Effect.mapError(
      (cause) =>
        new ProfileBackupError({
          reason: "ledger_failed",
          detail: "Failed to read profile metadata for backup.",
          cause,
        }),
    ),
  );
  if (profile === null) {
    return yield* new ProfileBackupError({
      reason: "not_initialized",
      detail: "Cannot export backup before profile sync is initialized.",
    });
  }

  const exportedAtMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
  const allEntries = yield* ledger.listEntries().pipe(
    Effect.mapError(
      (cause) =>
        new ProfileBackupError({
          reason: "ledger_failed",
          detail: "Failed to list ledger entries for backup.",
          cause,
        }),
    ),
  );

  const allPerPoolKeys = new Set(
    allEntries.filter((entry) => entry.ns === "provider-pool").map((entry) => entry.key),
  );
  const hasPerPoolEntries = allPerPoolKeys.size > 0;
  // Exclude system namespaces, ephemeral member digests, machine-local instructions, encrypted credentials, and tombstones; confirm each entry is not withdrawn via listManifest.
  const candidateNamespaces = new Set<string>();
  for (const entry of allEntries) {
    if (
      entry.deleted === 0 &&
      entry.ns !== MEMBER_NAMESPACE &&
      entry.ns !== PROFILE_NAMESPACE &&
      entry.ns !== "credential" &&
      entry.ns !== "member-digest" &&
      !(entry.ns === "instructions" && entry.key.startsWith("machine/"))
    ) {
      candidateNamespaces.add(entry.ns);
    }
  }

  const activeEntryIds = new Set<string>();
  for (const ns of [...candidateNamespaces].sort(compareLex)) {
    const manifest = yield* ledger.listManifest(ns).pipe(
      Effect.mapError(
        (cause) =>
          new ProfileBackupError({
            reason: "ledger_failed",
            detail: `Failed to list manifest for namespace ${ns}.`,
            cause,
          }),
      ),
    );
    for (const item of manifest) {
      activeEntryIds.add(item.entryId);
    }
  }

  const liveWinners = allEntries
    .filter(
      (entry) =>
        entry.deleted === 0 &&
        entry.ns !== MEMBER_NAMESPACE &&
        entry.ns !== PROFILE_NAMESPACE &&
        entry.ns !== "credential" &&
        entry.ns !== "member-digest" &&
        !(entry.ns === "instructions" && entry.key.startsWith("machine/")) &&
        !(
          hasPerPoolEntries &&
          entry.ns === "settings" &&
          entry.key === "providerPools" &&
          entry.schemaVer === 1
        ) &&
        activeEntryIds.has(entry.entryId),
    )
    .sort((left, right) => compareLex(left.ns, right.ns) || compareLex(left.key, right.key));

  const referencedHashes = new Set<string>();
  const exportedEntries: Array<ProfileBackupDocument["entries"][number]> = [];
  if (hasPerPoolEntries) {
    const legacyPoolsWinner = allEntries.find(
      (entry) =>
        entry.ns === "settings" &&
        entry.key === "providerPools" &&
        entry.deleted === 0 &&
        entry.schemaVer === 1 &&
        activeEntryIds.has(entry.entryId),
    );
    if (legacyPoolsWinner?.value != null) {
      exportedEntries.push(
        ...synthesizeMissingLegacyPoolBackupEntries(legacyPoolsWinner.value, allPerPoolKeys),
      );
    }
  }
  for (const entry of liveWinners) {
    const sortedBlobs = [...entry.blobHashes].sort(compareLex);
    for (const hash of sortedBlobs) {
      referencedHashes.add(hash);
    }
    exportedEntries.push({
      ns: entry.ns,
      key: entry.key,
      schemaVer: entry.schemaVer,
      valueB64: entry.value !== null ? bytesToBase64(entry.value) : null,
      blobHashes: sortedBlobs,
    });
  }
  exportedEntries.sort(
    (left, right) => compareLex(left.ns, right.ns) || compareLex(left.key, right.key),
  );

  const exportedBlobs: Array<ProfileBackupDocument["blobs"][number]> = [];
  for (const hash of [...referencedHashes].sort(compareLex)) {
    const blobBytes = yield* ledger.getBlob(hash).pipe(
      Effect.mapError(
        (cause) =>
          new ProfileBackupError({
            reason: "ledger_failed",
            detail: "Failed to read referenced blob for backup.",
            cause,
          }),
      ),
    );
    if (blobBytes === null) {
      return yield* new ProfileBackupError({
        reason: "integrity_error",
        detail: `Referenced blob ${hash} is missing from ledger during backup export.`,
      });
    }
    if (sha256Hex(blobBytes) !== hash) {
      return yield* new ProfileBackupError({
        reason: "integrity_error",
        detail: "Stored blob failed SHA-256 verification during export.",
      });
    }
    exportedBlobs.push({
      hash,
      bytesB64: bytesToBase64(blobBytes),
    });
  }

  const document: ProfileBackupDocument = {
    formatVersion: PROFILE_BACKUP_DOCUMENT_VERSION,
    exportedAtMs,
    ...(options?.profileName !== undefined ? { profileName: options.profileName } : {}),
    entries: exportedEntries,
    blobs: exportedBlobs,
  };

  const plaintext = serializeBackupDocument(document);
  const bytes = yield* encryptProfileBackup({
    plaintext,
    passphrase: normalizedPassphrase,
    createdAtMs: exportedAtMs,
    ...(options?.kdf !== undefined ? { kdf: options.kdf } : {}),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProfileBackupError({
          reason: "crypto_failed",
          detail: "Failed to encrypt profile backup archive.",
          cause,
        }),
    ),
  );

  return {
    bytes,
    entryCount: exportedEntries.length,
    blobCount: exportedBlobs.length,
    exportedAtMs,
  } satisfies ExportProfileBackupResult;
});

export const importProfileBackup = Effect.fn("ProfileSync.importProfileBackup")(function* (
  ledger: ProfileLedger["Service"],
  keys: MemberKeyPair,
  environmentId: EnvironmentId,
  label: string,
  platform: ExecutionEnvironmentPlatform,
  encryptedBytes: Uint8Array,
  passphrase: string,
  options?: ImportProfileBackupOptions,
) {
  const normalizedPassphrase = passphrase.normalize("NFKC");
  if (normalizedPassphrase.length === 0) {
    return yield* new ProfileBackupError({
      reason: "empty_passphrase",
      detail: "Backup passphrase must not be empty.",
    });
  }

  const decrypted = yield* decryptProfileBackup({
    data: encryptedBytes,
    passphrase: normalizedPassphrase,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProfileBackupError({
          reason:
            cause.reason === "authentication_failed" ? "invalid_passphrase" : "invalid_format",
          detail:
            cause.reason === "authentication_failed"
              ? "Backup passphrase is incorrect or the archive header/body was tampered with."
              : "Backup archive format is invalid or unsupported.",
          cause,
        }),
    ),
  );

  const document = parseBackupDocument(decrypted.plaintext);
  if (document === null) {
    return yield* new ProfileBackupError({
      reason: "invalid_format",
      detail: "Decrypted backup payload is not a valid profile backup document.",
    });
  }

  const decodedBlobs: Array<{ readonly hash: string; readonly bytes: Uint8Array }> = [];
  const blobHashesPresent = new Set<string>();
  for (const blob of document.blobs) {
    if (!HEX_64_PATTERN.test(blob.hash)) {
      return yield* new ProfileBackupError({
        reason: "invalid_format",
        detail: "Backup blob contains an invalid hash.",
      });
    }
    const bytes = tryBase64ToBytes(blob.bytesB64);
    if (bytes === null) {
      return yield* new ProfileBackupError({
        reason: "invalid_format",
        detail: "Backup blob payload is not valid base64.",
      });
    }
    if (sha256Hex(bytes) !== blob.hash) {
      return yield* new ProfileBackupError({
        reason: "integrity_error",
        detail: "Backup blob bytes do not match declared SHA-256 hash.",
      });
    }
    decodedBlobs.push({ hash: blob.hash, bytes });
    blobHashesPresent.add(blob.hash);
  }

  const decodedEntries: Array<{
    readonly ns: string;
    readonly key: string;
    readonly schemaVer: number;
    readonly value: Uint8Array | null;
    readonly blobHashes: ReadonlyArray<string>;
  }> = [];
  for (const entry of document.entries) {
    if (
      entry.ns === "member-digest" ||
      (entry.ns === "instructions" && entry.key.startsWith("machine/"))
    ) {
      continue;
    }
    if (
      entry.ns === MEMBER_NAMESPACE ||
      entry.ns === PROFILE_NAMESPACE ||
      entry.ns === "credential"
    ) {
      return yield* new ProfileBackupError({
        reason: "invalid_format",
        detail: `Backup archive must not contain restricted namespace ${entry.ns}.`,
      });
    }
    if (entry.schemaVer < 1) {
      return yield* new ProfileBackupError({
        reason: "invalid_format",
        detail: "Backup entry schema version must be a positive integer.",
      });
    }
    for (const hash of entry.blobHashes) {
      if (!HEX_64_PATTERN.test(hash)) {
        return yield* new ProfileBackupError({
          reason: "invalid_format",
          detail: "Backup entry contains an invalid blob hash.",
        });
      }
      if (!blobHashesPresent.has(hash)) {
        return yield* new ProfileBackupError({
          reason: "integrity_error",
          detail: `Backup entry references missing blob ${hash}.`,
        });
      }
    }
    const value = entry.valueB64 !== null ? tryBase64ToBytes(entry.valueB64) : null;
    if (entry.valueB64 !== null && value === null) {
      return yield* new ProfileBackupError({
        reason: "invalid_format",
        detail: "Backup entry value is not valid base64.",
      });
    }
    decodedEntries.push({
      ns: entry.ns,
      key: entry.key,
      schemaVer: entry.schemaVer,
      value,
      blobHashes: entry.blobHashes,
    });
  }

  const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
  const nowIso = formatIsoFromMs(nowMs);
  const newProfileId = options?.profileId ?? (randomId("prof") as ProfileId);
  const newMemberId = options?.memberId ?? (randomId("member") as ProfileMemberId);
  const newReplicaId = options?.replicaId ?? (randomId("replica") as ProfileReplicaId);

  const items: Array<AuthorBatchItem> = [
    {
      ns: MEMBER_NAMESPACE,
      key: memberAdmitKey(newMemberId, newMemberId),
      value: encodeMemberAdmitValue({
        memberId: newMemberId,
        environmentId,
        signPubKeyB64: keys.signPubB64,
        encPubKeyB64: keys.encPubB64,
        admittedBy: newMemberId,
        admittedAt: nowIso,
      }),
    },
    {
      ns: MEMBER_NAMESPACE,
      key: memberSelfKey(newMemberId),
      value: encodeMemberSelfValue({
        label,
        platform,
        alwaysOn: options?.alwaysOn ?? false,
        origins: [...(options?.origins ?? [])],
      }),
    },
    {
      ns: MEMBER_NAMESPACE,
      key: memberReplicaKey(newMemberId),
      value: encodeMemberReplicaValue(
        buildReplicaSuccessionPayload({
          newReplicaId,
          succeedsReplicaId: null,
          createdAt: nowIso,
        }),
      ),
    },
  ];

  for (const entry of decodedEntries) {
    items.push({
      ns: entry.ns,
      key: entry.key,
      value: entry.value,
      deleted: 0,
      schemaVer: entry.schemaVer,
      blobHashes: entry.blobHashes,
    });
  }

  // Execute clear, profile reset, blob load, and re-authoring in one SQLite transaction.
  const finalProfile = yield* ledger
    .importBackupAtomic({
      profileId: newProfileId,
      founderMemberId: newMemberId,
      memberId: newMemberId,
      replicaId: newReplicaId,
      wallNowMs: nowMs,
      blobs: decodedBlobs,
      items,
      signPrivDer: keys.signPrivDer,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProfileBackupError({
            reason: "ledger_failed",
            detail: "Failed to atomically import profile backup into ledger.",
            cause,
          }),
      ),
    );

  return {
    profile: finalProfile,
    importedEntryCount: decodedEntries.length,
    importedBlobCount: decodedBlobs.length,
    ...(document.profileName !== undefined ? { profileName: document.profileName } : {}),
  } satisfies ImportProfileBackupResult;
});
