import {
  DEFAULT_SERVER_SETTINGS,
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  type ManagedPolicySummary,
  type MemoryScopeId,
  type ProfileId,
  type ProfileMemberId,
  ProfileSyncError,
  type ProjectId,
  type ProjectIconOverride,
  type ProjectSettingsOverrides,
  type ScheduledTaskId,
  type ServerSettings,
  isManagedSettingPath,
} from "@onicode/contracts";
import { findSecret, singleLine, stripInvisible } from "@onicode/shared/memoryText";
import { extractPromotableRepoOverrides } from "@onicode/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";

import * as MemoryStore from "../memory/MemoryStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { canonicalizeJson } from "./ProfileCrypto.ts";
import type { AuthorBatchItem, ProfileLedger } from "./ProfileLedger.ts";
import {
  computeExecHash,
  decodeEntryJsonPayload,
  encodeEntryJsonPayload,
  isClassBApprovalTarget,
  isEntryMachineOverridden,
  policyPathsForEntry,
  sanitizeMcpProjectOverrideForSync,
  splitServerSettingsForSync,
} from "./ProfileProjector.ts";

const DEFAULT_BACKFILL_CHUNK_SIZE = 50;

const UTF8_ENCODER = new TextEncoder();

export type BackfillCursorKind =
  | "memory"
  | "instructions"
  | "repo-settings"
  | "model-prefs"
  | "skill"
  | "plugin"
  | "workflow"
  | "issue-tracker-account"
  | "theme"
  | "keybinding"
  | "schedule"
  | "drift-reconcile";

export function backfillCursorKey(
  kind: BackfillCursorKind,
  profileId: ProfileId,
  scope: string,
): ProfileMemberId {
  return `backfill:v1:${kind}:${profileId}:${scope}` as ProfileMemberId;
}

export function upgradeGrandfatherCursorKey(profileId: ProfileId): ProfileMemberId {
  return `upgrade:repo-binding-grandfather:v1:${profileId}` as ProfileMemberId;
}

export type ScreenedBackfillNote =
  | {
      readonly ok: true;
      readonly title: string;
      readonly description: string;
      readonly body: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Re-screens notes read from disk before backfilling into the shared ledger: removes invisible/bidi
 * characters, checks size limits, and rejects secret patterns so disk edits never leak secrets.
 */
export function screenBackfillNote(
  note: Pick<MemoryStore.SyncedMemoryNote, "title" | "description" | "body">,
): ScreenedBackfillNote {
  const title = singleLine(stripInvisible(note.title));
  const description = singleLine(stripInvisible(note.description));
  const body = stripInvisible(note.body).trim();
  if (title.length === 0) return { ok: false, reason: "empty_title" };
  if (description.length === 0) return { ok: false, reason: "empty_description" };
  if (title.length > MEMORY_TITLE_MAX_LENGTH) return { ok: false, reason: "title_too_long" };
  if (description.length > MEMORY_DESCRIPTION_MAX_LENGTH) {
    return { ok: false, reason: "description_too_long" };
  }
  if (UTF8_ENCODER.encode(body).byteLength > MEMORY_BODY_MAX_BYTES) {
    return { ok: false, reason: "body_too_large" };
  }
  if (findSecret(`${title}\n${description}\n${body}`) !== undefined) {
    return { ok: false, reason: "secret_detected" };
  }
  return { ok: true, title, description, body };
}

export type ScreenedBackfillInstruction =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: "empty" | "secret_detected";
      readonly secretKind?: string;
    };

const normalizeInstructionText = (raw: string): string =>
  raw.trim() === "" ? "" : raw.replace(/\s+$/u, "");

/**
 * Strips invisible/bidi characters and screens instruction text for embedded secrets before
 * authoring to the shared sync ledger.
 */
export function screenBackfillInstruction(rawText: string): ScreenedBackfillInstruction {
  const cleaned = normalizeInstructionText(stripInvisible(rawText));
  if (cleaned.length === 0) {
    return { ok: false, reason: "empty" };
  }
  const secretKind = findSecret(cleaned);
  if (secretKind !== undefined) {
    return { ok: false, reason: "secret_detected", secretKind };
  }
  return { ok: true, text: cleaned };
}

export type UniformInstructionSelection =
  | { readonly action: "move"; readonly text: string }
  | { readonly action: "empty" }
  | { readonly action: "divergent"; readonly nonEmptyCount: number };

/**
 * Instructions are only moved to repo scope when every bound project shares the exact same
 * non-empty text; otherwise they remain project-local so prompts are never merged or doubled.
 */
function selectUniformProjectInstructions(
  texts: ReadonlyArray<string>,
): UniformInstructionSelection {
  if (texts.length === 0) return { action: "empty" };
  const normalized = texts.map((text) => normalizeInstructionText(stripInvisible(text)));
  const nonEmpty = normalized.filter((text) => text.length > 0);
  if (nonEmpty.length === 0) return { action: "empty" };
  const first = normalized[0]!;
  if (first.length > 0 && normalized.every((text) => text === first)) {
    return { action: "move", text: first };
  }
  return { action: "divergent", nonEmptyCount: nonEmpty.length };
}

function extractLedgerMemoryNote(payload: unknown): {
  readonly scopeLabel?: string;
  readonly note: MemoryStore.SyncedMemoryNote;
} | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const rawNote = record.note;
  if (rawNote === null || typeof rawNote !== "object" || Array.isArray(rawNote)) return null;
  const noteRec = rawNote as Record<string, unknown>;
  if (
    typeof noteRec.name !== "string" ||
    typeof noteRec.title !== "string" ||
    typeof noteRec.description !== "string" ||
    typeof noteRec.body !== "string"
  ) {
    return null;
  }
  return {
    ...(typeof record.scopeLabel === "string" ? { scopeLabel: record.scopeLabel } : {}),
    note: rawNote as unknown as MemoryStore.SyncedMemoryNote,
  };
}

function memoryNoteContentEqual(
  left: Pick<MemoryStore.SyncedMemoryNote, "type" | "title" | "description" | "body">,
  right: Pick<MemoryStore.SyncedMemoryNote, "type" | "title" | "description" | "body">,
): boolean {
  return (
    left.type === right.type &&
    left.title === right.title &&
    left.description === right.description &&
    left.body === right.body
  );
}

const isProfileSyncError = Schema.is(ProfileSyncError);

const toStorageError =
  (operation: string) =>
  (cause: unknown): ProfileSyncError =>
    isProfileSyncError(cause)
      ? cause
      : new ProfileSyncError({
          reason: "storage_error",
          detail: `Profile backfill ${operation} failed.`,
          cause,
        });

export interface BackfillMemoryScopeInput {
  readonly profileId: ProfileId;
  readonly scope: MemoryScopeId;
  readonly scopeLabel?: string;
  /** Bound projects' `repo:local:<root>` scopes to rekey into `scope` before export. */
  readonly localScopesToRekey?: ReadonlyArray<MemoryScopeId>;
  readonly chunkSize?: number;
  readonly force?: boolean;
  readonly ledger: ProfileLedger["Service"];
  readonly signPrivDer: Uint8Array;
  readonly memoryStore: MemoryStore.MemoryStore["Service"];
  /** Optional shared export cache across scopes in a single backfill pass (bypassed after rekey). */
  readonly exportSyncableNotes?: () => Effect.Effect<
    ReadonlyArray<MemoryStore.ExportedSyncableMemoryNote>,
    ProfileSyncError
  >;
  readonly publishSemaphore: Semaphore.Semaphore;
  readonly pullAndProjectFirst?: () => Effect.Effect<void, ProfileSyncError>;
  readonly onChunkAuthored?: (count: number) => Effect.Effect<void>;
  readonly onDisplacedConsolidationTask?: (taskId: ScheduledTaskId) => Effect.Effect<void>;
}

export interface BackfillMemoryScopeResult {
  readonly scope: MemoryScopeId;
  readonly skippedCompleted: boolean;
  readonly authored: number;
  readonly present: number;
  readonly tombstoned: number;
  readonly held: number;
  readonly clashes: number;
  readonly failed: number;
}

const emitBackfillCount = (
  ns: "memory" | "instructions" | "settings",
  outcome: "written" | "present" | "tombstoned" | "held" | "failed",
  value: number,
) =>
  value > 0
    ? FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, { ns, outcome }, value)
    : Effect.void;

/**
 * Idempotent per-(profileId, scope) memory backfill. Never acquires `MemoryStore` locks inside
 * `publishSemaphore` (preserving `MemoryStore -> publishSemaphore` lock order), never overwrites
 * existing peer entries or tombstones, and persists its cursor only after the final chunk commits.
 */
export const backfillMemoryScope = Effect.fn("ProfileBackfill.backfillMemoryScope")(function* (
  input: BackfillMemoryScopeInput,
) {
  if (input.scope.startsWith("repo:local:")) {
    return {
      scope: input.scope,
      skippedCompleted: true,
      authored: 0,
      present: 0,
      tombstoned: 0,
      held: 0,
      clashes: 0,
      failed: 0,
    } satisfies BackfillMemoryScopeResult;
  }

  const cursorKey = backfillCursorKey("memory", input.profileId, input.scope);
  const completedAt = yield* input.ledger
    .getCursor(cursorKey)
    .pipe(Effect.mapError(toStorageError("getMemoryBackfillCursor")));
  if (!input.force && completedAt > 0) {
    return {
      scope: input.scope,
      skippedCompleted: true,
      authored: 0,
      present: 0,
      tombstoned: 0,
      held: 0,
      clashes: 0,
      failed: 0,
    } satisfies BackfillMemoryScopeResult;
  }

  let authored = 0;
  let present = 0;
  let tombstoned = 0;
  let held = 0;
  let clashes = 0;

  // 1. Pull and project peer state first (outside publishSemaphore).
  if (input.pullAndProjectFirst !== undefined) {
    yield* input.pullAndProjectFirst();
  }

  // 2. Rekey local -> repo (target wins clashes; loser saved as revision).
  const targetLabel = input.scopeLabel ?? MemoryStore.repoKeyOf(input.scope) ?? input.scope;
  let rekeyedLocalNotes = false;
  for (const localScope of input.localScopesToRekey ?? []) {
    if (localScope === input.scope) continue;
    const localNotes = yield* input.memoryStore
      .notes(localScope)
      .pipe(Effect.orElseSucceed(() => []));
    if (localNotes.length > 0) {
      rekeyedLocalNotes = true;
      const targetKnown = yield* input.memoryStore
        .knownNames(input.scope)
        .pipe(Effect.orElseSucceed(() => new Set<string>()));
      for (const localNote of localNotes) {
        if (targetKnown.has(localNote.name)) {
          clashes += 1;
        }
      }
    }
    const displaced = yield* input.memoryStore
      .rekey(localScope, { scope: input.scope, label: targetLabel })
      .pipe(Effect.mapError(toStorageError("rekeyLocalMemory")));
    if (displaced !== undefined && input.onDisplacedConsolidationTask !== undefined) {
      yield* input.onDisplacedConsolidationTask(displaced);
    }
  }

  // 3. Export notes outside publishSemaphore and re-run screening/secret checks.
  // Check the target scope first so empty scopes avoid scanning every scope on disk.
  const currentScopeNotes = yield* input.memoryStore
    .notes(input.scope)
    .pipe(Effect.mapError(toStorageError("readScopeMemoryNotes")));
  const allExported =
    currentScopeNotes.length === 0
      ? ([] as ReadonlyArray<MemoryStore.ExportedSyncableMemoryNote>)
      : !rekeyedLocalNotes && input.exportSyncableNotes !== undefined
        ? yield* input.exportSyncableNotes()
        : yield* input.memoryStore
            .exportSyncableNotes()
            .pipe(Effect.mapError(toStorageError("exportSyncableNotes")));
  const scopeNotes = allExported.filter((item) => item.scope === input.scope);

  const screenedNotes: Array<MemoryStore.ExportedSyncableMemoryNote> = [];
  for (const item of scopeNotes) {
    const screened = screenBackfillNote(item.note);
    if (!screened.ok) {
      held += 1;
      continue;
    }
    screenedNotes.push({
      ...item,
      note: {
        ...item.note,
        title: screened.title,
        description: screened.description,
        body: screened.body,
      },
    });
  }

  // 4. Take publishSemaphore per chunk, re-read ledger, and authorBatch ONLY absent keys.
  const clashEntries: Array<{
    readonly scope: MemoryScopeId;
    readonly scopeLabel?: string;
    readonly name: string;
    readonly winnerNote: MemoryStore.SyncedMemoryNote;
    readonly localLoserNote: MemoryStore.SyncedMemoryNote;
  }> = [];
  const chunkSize = Math.max(1, input.chunkSize ?? DEFAULT_BACKFILL_CHUNK_SIZE);
  for (let offset = 0; offset < screenedNotes.length; offset += chunkSize) {
    const chunk = screenedNotes.slice(offset, offset + chunkSize);
    yield* input.publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const batch: Array<AuthorBatchItem> = [];
        for (const item of chunk) {
          const key = `${item.scope}/${item.note.name}`;
          const existing = yield* input.ledger
            .getEntry("memory", key)
            .pipe(Effect.mapError(toStorageError("readExistingMemoryEntry")));
          if (existing !== null) {
            if (existing.deleted > 0) {
              tombstoned += 1;
            } else {
              present += 1;
              const existingPayload = decodeEntryJsonPayload(existing.value);
              const extracted = extractLedgerMemoryNote(existingPayload);
              if (extracted !== null) {
                if (!memoryNoteContentEqual(extracted.note, item.note)) {
                  clashes += 1;
                  clashEntries.push({
                    scope: item.scope,
                    ...(extracted.scopeLabel !== undefined
                      ? { scopeLabel: extracted.scopeLabel }
                      : item.scopeLabel !== undefined
                        ? { scopeLabel: item.scopeLabel }
                        : {}),
                    name: item.note.name,
                    winnerNote: {
                      ...extracted.note,
                      originMemberId: existing.originMemberId,
                    },
                    localLoserNote: item.note,
                  });
                }
              } else {
                const candidatePayload = {
                  scope: item.scope,
                  ...(item.scopeLabel !== undefined ? { scopeLabel: item.scopeLabel } : {}),
                  name: item.note.name,
                  note: item.note,
                };
                if (canonicalizeJson(existingPayload) !== canonicalizeJson(candidatePayload)) {
                  clashes += 1;
                }
              }
            }
            continue;
          }
          batch.push({
            ns: "memory",
            key,
            value: encodeEntryJsonPayload({
              scope: item.scope,
              ...(item.scopeLabel !== undefined ? { scopeLabel: item.scopeLabel } : {}),
              name: item.note.name,
              note: item.note,
            }),
          });
        }
        if (batch.length > 0) {
          const wallNowMs = yield* Clock.currentTimeMillis;
          yield* input.ledger
            .authorBatch({
              items: batch,
              wallNowMs,
              signPrivDer: input.signPrivDer,
            })
            .pipe(Effect.mapError(toStorageError("authorMemoryBackfillChunk")));
          authored += batch.length;
          if (input.onChunkAuthored !== undefined) {
            yield* input.onChunkAuthored(batch.length);
          }
        }
      }),
    );
  }

  // Archive local clash losers as LWW revision snapshots outside publishSemaphore so lock order
  // (`MemoryStore -> publishSemaphore`) is preserved. Re-read the current ledger entry and guard
  // the disk write with `onlyOverwriteIfCurrentMatches` under MemoryStore's scope lock so a newer
  // concurrently projected peer winner is never overwritten by a stale captured value.
  if (clashEntries.length > 0) {
    const batchEntries: Array<MemoryStore.SyncedMemoryBatchEntry> = [];
    for (const clash of clashEntries) {
      const latest = yield* input.ledger
        .getEntry("memory", `${clash.scope}/${clash.name}`)
        .pipe(Effect.mapError(toStorageError("rereadClashMemoryEntry")));
      if (latest === null || latest.deleted > 0) {
        batchEntries.push({
          scope: clash.scope,
          ...(clash.scopeLabel !== undefined ? { scopeLabel: clash.scopeLabel } : {}),
          name: clash.name,
          deleted: 0,
          note: clash.winnerNote,
          loserNote: clash.localLoserNote,
          archiveLoserOnly: true,
        });
        continue;
      }
      const latestPayload = decodeEntryJsonPayload(latest.value);
      const latestExtracted = extractLedgerMemoryNote(latestPayload);
      const winnerNote: MemoryStore.SyncedMemoryNote =
        latestExtracted !== null
          ? { ...latestExtracted.note, originMemberId: latest.originMemberId }
          : clash.winnerNote;
      const scopeLabel = latestExtracted?.scopeLabel ?? clash.scopeLabel;
      if (memoryNoteContentEqual(winnerNote, clash.localLoserNote)) {
        // Ledger converged to the same content as our local copy; no loser to archive.
        continue;
      }
      batchEntries.push({
        scope: clash.scope,
        ...(scopeLabel !== undefined ? { scopeLabel } : {}),
        name: clash.name,
        deleted: 0,
        note: winnerNote,
        loserNote: clash.localLoserNote,
        onlyOverwriteIfCurrentMatches: clash.localLoserNote,
      });
    }
    if (batchEntries.length > 0) {
      yield* input.memoryStore
        .applySyncedBatch(batchEntries)
        .pipe(Effect.mapError(toStorageError("archiveMemoryBackfillClashes")));
    }
  }

  // 5. Persist completion cursor only after the final chunk commits and when no entry was tombstoned
  // (so a subsequent un-tombstone can still run backfill).
  if (tombstoned === 0) {
    const finishedAtMs = yield* Clock.currentTimeMillis;
    yield* input.ledger
      .setCursor(cursorKey, Math.max(1, finishedAtMs))
      .pipe(Effect.mapError(toStorageError("setMemoryBackfillCursor")));
  }

  yield* emitBackfillCount("memory", "written", authored);
  yield* emitBackfillCount("memory", "present", present);
  yield* emitBackfillCount("memory", "tombstoned", tombstoned);
  yield* emitBackfillCount("memory", "held", held);

  return {
    scope: input.scope,
    skippedCompleted: false,
    authored,
    present,
    tombstoned,
    held,
    clashes,
    failed: 0,
  } satisfies BackfillMemoryScopeResult;
});

export interface BackfillRepoInstructionsInput {
  readonly profileId: ProfileId;
  readonly repoScopeKey: string;
  readonly boundProjectIds: ReadonlyArray<ProjectId>;
  /** Move project instructions ONLY on explicit join/bind, never on background upgrade. */
  readonly explicitJoinOrBind: boolean;
  readonly force?: boolean;
  readonly ledger: ProfileLedger["Service"];
  readonly signPrivDer: Uint8Array;
  readonly publishSemaphore: Semaphore.Semaphore;
  readonly readProjectInstruction: (projectId: ProjectId) => Effect.Effect<string>;
  readonly clearProjectInstruction: (projectId: ProjectId) => Effect.Effect<void>;
  readonly readRepoInstruction: (repoScopeKey: string) => Effect.Effect<string>;
  readonly applyRepoInstruction: (
    repoScopeKey: string,
    text: string,
  ) => Effect.Effect<void, ProfileSyncError>;
}

export interface BackfillRepoInstructionsResult {
  readonly outcome: "skipped" | "empty" | "authored" | "present" | "tombstoned" | "held";
  readonly movedProjects: number;
  readonly leftLocalProjects: number;
}

/**
 * Moves uniform project instructions into synced repo scope on explicit join/bind when no synced
 * entry exists yet, clearing the moved project rows so `resolve()` never doubles the prompt.
 */
export const backfillRepoInstructions = Effect.fn("ProfileBackfill.backfillRepoInstructions")(
  function* (input: BackfillRepoInstructionsInput) {
    if (!input.explicitJoinOrBind || input.boundProjectIds.length === 0) {
      return {
        outcome: "skipped",
        movedProjects: 0,
        leftLocalProjects: 0,
      } satisfies BackfillRepoInstructionsResult;
    }

    const cursorKey = backfillCursorKey(
      "instructions",
      input.profileId,
      `repo:${input.repoScopeKey}`,
    );
    const completedAt = yield* input.ledger
      .getCursor(cursorKey)
      .pipe(Effect.mapError(toStorageError("getInstructionsBackfillCursor")));
    if (!input.force && completedAt > 0) {
      return {
        outcome: "skipped",
        movedProjects: 0,
        leftLocalProjects: 0,
      } satisfies BackfillRepoInstructionsResult;
    }

    const projectTexts = yield* Effect.forEach(input.boundProjectIds, (projectId) =>
      input.readProjectInstruction(projectId),
    );
    const selection = selectUniformProjectInstructions(projectTexts);
    if (selection.action === "empty") {
      const doneAtMs = yield* Clock.currentTimeMillis;
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
      return {
        outcome: "empty",
        movedProjects: 0,
        leftLocalProjects: 0,
      } satisfies BackfillRepoInstructionsResult;
    }

    if (selection.action === "divergent") {
      yield* emitBackfillCount("instructions", "held", selection.nonEmptyCount);
      const doneAtMs = yield* Clock.currentTimeMillis;
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
      return {
        outcome: "held",
        movedProjects: 0,
        leftLocalProjects: selection.nonEmptyCount,
      } satisfies BackfillRepoInstructionsResult;
    }

    const secretAttentionId = `instructions_secret_held:repo/${input.repoScopeKey}`;
    const screened = screenBackfillInstruction(selection.text);
    if (!screened.ok) {
      const doneAtMs = yield* Clock.currentTimeMillis;
      if (screened.reason === "empty") {
        yield* input.ledger
          .setCursor(cursorKey, Math.max(1, doneAtMs))
          .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
        return {
          outcome: "empty",
          movedProjects: 0,
          leftLocalProjects: 0,
        } satisfies BackfillRepoInstructionsResult;
      }
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(doneAtMs));
      yield* input.ledger
        .upsertAttention({
          id: secretAttentionId,
          ns: "instructions",
          key: `repo/${input.repoScopeKey}`,
          kind: "instructions_updated",
          detailJson: canonicalizeJson({
            title: `Repository instructions held (${input.repoScopeKey})`,
            detail: `Skipped syncing instructions for ${input.repoScopeKey} because they appear to contain ${screened.secretKind ?? "a secret"}. Remove the secret to sync.`,
            repoScopeKey: input.repoScopeKey,
            reason: "secret_detected",
          }),
          createdAt: nowIso,
        })
        .pipe(Effect.ignore);
      yield* emitBackfillCount("instructions", "held", 1);
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
      return {
        outcome: "held",
        movedProjects: 0,
        leftLocalProjects: input.boundProjectIds.length,
      } satisfies BackfillRepoInstructionsResult;
    }

    yield* input.ledger.deleteAttention(secretAttentionId).pipe(Effect.ignore);

    // Re-read each project row before clearing so concurrent local edits are never wiped.
    const clearUnchangedProjectInstructions = Effect.fnUntraced(function* () {
      let movedProjects = 0;
      let leftLocalProjects = 0;
      for (const projectId of input.boundProjectIds) {
        const currentText = normalizeInstructionText(
          stripInvisible(yield* input.readProjectInstruction(projectId)),
        );
        if (currentText !== screened.text) {
          if (currentText.length > 0) {
            leftLocalProjects += 1;
          }
          continue;
        }
        yield* input.clearProjectInstruction(projectId);
        movedProjects += 1;
      }
      return { movedProjects, leftLocalProjects };
    });

    const existingLocalRepo = normalizeInstructionText(
      stripInvisible(yield* input.readRepoInstruction(input.repoScopeKey)),
    );
    if (existingLocalRepo.length > 0) {
      yield* emitBackfillCount("instructions", "present", 1);
      if (existingLocalRepo === screened.text) {
        const { movedProjects, leftLocalProjects } = yield* clearUnchangedProjectInstructions();
        const doneAtMs = yield* Clock.currentTimeMillis;
        yield* input.ledger
          .setCursor(cursorKey, Math.max(1, doneAtMs))
          .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
        return {
          outcome: "present",
          movedProjects,
          leftLocalProjects,
        } satisfies BackfillRepoInstructionsResult;
      }
      // Existing repo instructions differ from local project text: preserve project rows and
      // do NOT mark the cursor complete so backfill can still run if repo instructions change.
      return {
        outcome: "present",
        movedProjects: 0,
        leftLocalProjects: input.boundProjectIds.length,
      } satisfies BackfillRepoInstructionsResult;
    }

    const ledgerKey = `repo/${input.repoScopeKey}`;
    const authoredOutcome = yield* input.publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* input.ledger
          .getEntry("instructions", ledgerKey)
          .pipe(Effect.mapError(toStorageError("getExistingRepoInstruction")));
        if (existing !== null) {
          if (existing.deleted > 0) {
            return { outcome: "tombstoned" as const };
          }
          const existingPayload = decodeEntryJsonPayload(existing.value);
          const existingText =
            existingPayload !== null &&
            typeof existingPayload === "object" &&
            !Array.isArray(existingPayload) &&
            typeof (existingPayload as Record<string, unknown>).text === "string"
              ? normalizeInstructionText(
                  stripInvisible((existingPayload as Record<string, unknown>).text as string),
                )
              : "";
          return {
            outcome: "present" as const,
            matchesExisting: existingText === screened.text,
          };
        }
        const wallNowMs = yield* Clock.currentTimeMillis;
        yield* input.ledger
          .authorBatch({
            items: [
              {
                ns: "instructions",
                key: ledgerKey,
                value: encodeEntryJsonPayload({ text: screened.text }),
              },
            ],
            wallNowMs,
            signPrivDer: input.signPrivDer,
          })
          .pipe(Effect.mapError(toStorageError("authorRepoInstructionBackfill")));
        return { outcome: "authored" as const };
      }),
    );

    if (authoredOutcome.outcome === "authored") {
      // Materialize to repo scope first; propagate failure before clearing any project rows.
      yield* input
        .applyRepoInstruction(input.repoScopeKey, screened.text)
        .pipe(Effect.tapError(() => emitBackfillCount("instructions", "failed", 1)));
      const { movedProjects, leftLocalProjects } = yield* clearUnchangedProjectInstructions();
      yield* emitBackfillCount("instructions", "written", 1);
      const doneAtMs = yield* Clock.currentTimeMillis;
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
      return {
        outcome: "authored",
        movedProjects,
        leftLocalProjects,
      } satisfies BackfillRepoInstructionsResult;
    }

    if (authoredOutcome.outcome === "present") {
      yield* emitBackfillCount("instructions", "present", 1);
      if (authoredOutcome.matchesExisting) {
        yield* input
          .applyRepoInstruction(input.repoScopeKey, screened.text)
          .pipe(Effect.tapError(() => emitBackfillCount("instructions", "failed", 1)));
        const { movedProjects, leftLocalProjects } = yield* clearUnchangedProjectInstructions();
        const doneAtMs = yield* Clock.currentTimeMillis;
        yield* input.ledger
          .setCursor(cursorKey, Math.max(1, doneAtMs))
          .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
        return {
          outcome: "present",
          movedProjects,
          leftLocalProjects,
        } satisfies BackfillRepoInstructionsResult;
      }
      return {
        outcome: "present",
        movedProjects: 0,
        leftLocalProjects: input.boundProjectIds.length,
      } satisfies BackfillRepoInstructionsResult;
    }

    // Tombstoned: do NOT persist a permanent completion cursor so a subsequent un-tombstone can run backfill.
    yield* emitBackfillCount("instructions", "tombstoned", 1);
    return {
      outcome: "tombstoned",
      movedProjects: 0,
      leftLocalProjects: input.boundProjectIds.length,
    } satisfies BackfillRepoInstructionsResult;
  },
);

export interface BackfillRepoSettingsInput {
  readonly profileId: ProfileId;
  readonly repoScopeKey: string;
  readonly boundProjectIds: ReadonlyArray<ProjectId>;
  readonly force?: boolean;
  /** When false (`keepLocalOverrides: false` clean join), skip promoting local `projectSettingsOverrides`. */
  readonly promoteLocalOverrides?: boolean;
  readonly ledger: ProfileLedger["Service"];
  readonly signPrivDer: Uint8Array;
  readonly publishSemaphore: Semaphore.Semaphore;
  readonly getServerSettings: () => Effect.Effect<ServerSettings, ProfileSyncError>;
  /** Optional portable project metadata (`projectIcon`, repo-relative `trackedFolders`) to include when authoring an absent `repo-settings` entry. */
  readonly getRepoMetadata?: () => Effect.Effect<
    {
      readonly projectIcon?: ProjectIconOverride | null;
      readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
    },
    ProfileSyncError
  >;
  readonly clearHashesAndReprojectFirst: () => Effect.Effect<void, ProfileSyncError>;
}

export interface BackfillRepoSettingsResult {
  readonly authored: number;
  readonly present: number;
  readonly tombstoned: number;
}

/**
 * Checks the completion cursor first, then clears applied hashes and reprojects so fleet values win
 * collisions before publishing ONLY absent `repo-settings` / `repo-exec` keys.
 */
export const backfillRepoSettings = Effect.fn("ProfileBackfill.backfillRepoSettings")(function* (
  input: BackfillRepoSettingsInput,
) {
  if (input.boundProjectIds.length === 0) {
    return { authored: 0, present: 0, tombstoned: 0 } satisfies BackfillRepoSettingsResult;
  }

  const cursorKey = backfillCursorKey("repo-settings", input.profileId, input.repoScopeKey);
  const completedAt = yield* input.ledger
    .getCursor(cursorKey)
    .pipe(Effect.mapError(toStorageError("getRepoSettingsBackfillCursor")));
  if (!input.force && completedAt > 0) {
    return { authored: 0, present: 0, tombstoned: 0 } satisfies BackfillRepoSettingsResult;
  }

  // Only clear applied hashes and reproject when backfill is actually running (explicit bind or
  // first uncompleted pass) so routine background reconciles never wipe applied hashes.
  yield* input.clearHashesAndReprojectFirst();

  if (input.promoteLocalOverrides === false) {
    const doneAtMs = yield* Clock.currentTimeMillis;
    yield* input.ledger
      .setCursor(cursorKey, Math.max(1, doneAtMs))
      .pipe(Effect.mapError(toStorageError("setRepoSettingsBackfillCursor")));
    return { authored: 0, present: 0, tombstoned: 0 } satisfies BackfillRepoSettingsResult;
  }

  const userSettings = yield* input.getServerSettings();
  const grouped: Record<string, ProjectSettingsOverrides> = {};
  for (const projectId of input.boundProjectIds) {
    const ov = userSettings.projectSettingsOverrides[projectId];
    if (ov !== undefined) {
      grouped[projectId] = ov;
    }
  }
  const promoted = extractPromotableRepoOverrides(grouped);
  const repoMetadata =
    input.getRepoMetadata !== undefined ? yield* input.getRepoMetadata() : undefined;
  const hasRepoMetadata =
    (repoMetadata?.projectIcon !== undefined && repoMetadata.projectIcon !== null) ||
    (repoMetadata?.trackedFolders !== undefined && repoMetadata.trackedFolders.length > 0);

  let authored = 0;
  let present = 0;
  let tombstoned = 0;

  yield* input.publishSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const batch: Array<AuthorBatchItem> = [];
      const selfApprovals: Array<{
        readonly ns: string;
        readonly key: string;
        readonly payload: unknown;
        readonly encoded: Uint8Array;
      }> = [];

      const hasPromotedSharedOverrides = Object.keys(promoted.promotedShared).length > 0;
      if (hasPromotedSharedOverrides || hasRepoMetadata) {
        const existing = yield* input.ledger
          .getEntry("repo-settings", input.repoScopeKey)
          .pipe(Effect.mapError(toStorageError("getExistingRepoSettings")));
        if (existing === null) {
          batch.push({
            ns: "repo-settings",
            key: input.repoScopeKey,
            value: encodeEntryJsonPayload({
              overrides: promoted.promotedShared,
              ...(!hasPromotedSharedOverrides ? { overridesAuthoritative: false } : {}),
              ...(repoMetadata?.projectIcon !== undefined && repoMetadata.projectIcon !== null
                ? { projectIcon: repoMetadata.projectIcon }
                : {}),
              ...(repoMetadata?.trackedFolders !== undefined &&
              repoMetadata.trackedFolders.length > 0
                ? { trackedFolders: repoMetadata.trackedFolders }
                : {}),
            }),
          });
        } else if (existing.deleted > 0) {
          tombstoned += 1;
        } else {
          present += 1;
        }
      }

      if (promoted.promotedExec.defaultProjectScripts !== undefined) {
        const execKey = `${input.repoScopeKey}/defaultProjectScripts`;
        const existing = yield* input.ledger
          .getEntry("repo-exec", execKey)
          .pipe(Effect.mapError(toStorageError("getExistingRepoExec")));
        if (existing === null) {
          const encoded = encodeEntryJsonPayload(promoted.promotedExec.defaultProjectScripts);
          batch.push({ ns: "repo-exec", key: execKey, value: encoded });
          selfApprovals.push({
            ns: "repo-exec",
            key: execKey,
            payload: promoted.promotedExec.defaultProjectScripts,
            encoded,
          });
        } else if (existing.deleted > 0) {
          tombstoned += 1;
        } else {
          present += 1;
        }
      }

      if (promoted.promotedExec.mcpServers !== undefined) {
        for (const [serverName, rawOverride] of Object.entries(promoted.promotedExec.mcpServers)) {
          const sanitized = sanitizeMcpProjectOverrideForSync(rawOverride);
          if (sanitized === null) continue;
          const execKey = `${input.repoScopeKey}/mcp/${serverName}`;
          const existing = yield* input.ledger
            .getEntry("repo-exec", execKey)
            .pipe(Effect.mapError(toStorageError("getExistingRepoMcpExec")));
          if (existing === null) {
            const encoded = encodeEntryJsonPayload(sanitized);
            batch.push({ ns: "repo-exec", key: execKey, value: encoded });
            selfApprovals.push({
              ns: "repo-exec",
              key: execKey,
              payload: sanitized,
              encoded,
            });
          } else if (existing.deleted > 0) {
            tombstoned += 1;
          } else {
            present += 1;
          }
        }
      }

      if (batch.length > 0) {
        const wallNowMs = yield* Clock.currentTimeMillis;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(wallNowMs));
        yield* input.ledger
          .authorBatch({
            items: batch,
            wallNowMs,
            signPrivDer: input.signPrivDer,
          })
          .pipe(Effect.mapError(toStorageError("authorRepoSettingsBackfill")));
        authored += batch.length;
        for (const item of selfApprovals) {
          yield* input.ledger
            .putApproval({
              ns: item.ns,
              key: item.key,
              execHash: computeExecHash(item.ns, item.key, item.payload, []),
              snapshot: item.encoded,
              approvedAt: nowIso,
            })
            .pipe(Effect.mapError(toStorageError("selfApproveBackfilledRepoExec")));
        }
      }
    }),
  );

  if (tombstoned === 0) {
    const doneAtMs = yield* Clock.currentTimeMillis;
    yield* input.ledger
      .setCursor(cursorKey, Math.max(1, doneAtMs))
      .pipe(Effect.mapError(toStorageError("setRepoSettingsBackfillCursor")));
  }

  yield* emitBackfillCount("settings", "written", authored);
  yield* emitBackfillCount("settings", "present", present);
  yield* emitBackfillCount("settings", "tombstoned", tombstoned);

  return { authored, present, tombstoned } satisfies BackfillRepoSettingsResult;
});

export interface ReconcileLocalDriftInput {
  readonly profileId: ProfileId;
  readonly localMemberId: ProfileMemberId;
  readonly ledger: ProfileLedger["Service"];
  readonly signPrivDer: Uint8Array;
  readonly publishSemaphore: Semaphore.Semaphore;
  readonly getServerSettings?: () => Effect.Effect<ServerSettings, ProfileSyncError>;
  readonly readRawUserSettings?: () => Effect.Effect<
    Readonly<Record<string, unknown>> | undefined,
    ProfileSyncError
  >;
  readonly managedDefaults?: ServerSettings | undefined;
  readonly preserveProviderPools?: (input: {
    readonly outgoingPools: unknown;
    readonly existingLedgerPools: unknown;
  }) => Effect.Effect<unknown, ProfileSyncError>;
  readonly listLocalScheduleIds?: () => Effect.Effect<ReadonlySet<string>, ProfileSyncError>;
  readonly managedPolicySummary?: ManagedPolicySummary | undefined;
  readonly force?: boolean;
}

export interface ReconcileLocalDriftResult {
  readonly publishedSettings: number;
  readonly tombstonedSettings: number;
  readonly tombstonedSchedules: number;
  readonly scheduleBreakerBlocked: boolean;
  readonly scheduleScanSucceeded: boolean;
}

const driftMetricNs = (
  ns: string,
): "settings" | "favorites" | "model_pref" | "provider" | "schedule" | "other" => {
  switch (ns) {
    case "settings":
      return "settings";
    case "model-favorite":
      return "favorites";
    case "model-pref":
      return "model_pref";
    case "provider":
    case "provider-pool":
      return "provider";
    case "schedule":
      return "schedule";
    default:
      return "other";
  }
};

/**
 * Three-way anti-entropy reconciler: publishes genuine unpublished local Class A edits when the
 * ledger matches the last applied/authored hash, and tombstones orphaned self-owned schedules
 * behind an empty-store mass-delete circuit breaker.
 */
export const reconcileLocalDrift = Effect.fn("ProfileBackfill.reconcileLocalDrift")(function* (
  input: ReconcileLocalDriftInput,
) {
  const settingsCursorKey = backfillCursorKey("drift-reconcile", input.profileId, "v1");
  const scheduleCursorKey = backfillCursorKey("drift-reconcile", input.profileId, "schedules-v1");
  const runSettingsDrift =
    input.force === true ||
    (yield* input.ledger
      .getCursor(settingsCursorKey)
      .pipe(Effect.mapError(toStorageError("getDriftReconcileCursor")))) === 0;
  const runScheduleDrift =
    input.force === true ||
    (yield* input.ledger
      .getCursor(scheduleCursorKey)
      .pipe(Effect.mapError(toStorageError("getScheduleDriftReconcileCursor")))) === 0;
  if (!runSettingsDrift && !runScheduleDrift) {
    return {
      publishedSettings: 0,
      tombstonedSettings: 0,
      tombstonedSchedules: 0,
      scheduleBreakerBlocked: false,
      scheduleScanSucceeded: false,
    } satisfies ReconcileLocalDriftResult;
  }

  let publishedSettings = 0;
  let tombstonedSettings = 0;
  let tombstonedSchedules = 0;
  let scheduleBreakerBlocked = false;
  let settingsScanSucceeded = false;
  let scheduleScanSucceeded = false;

  const isLocked = (ns: string, key: string): boolean => {
    if (input.managedPolicySummary === undefined) return false;
    return policyPathsForEntry(ns, key).some((path) =>
      isManagedSettingPath(input.managedPolicySummary!, path),
    );
  };

  yield* input.publishSemaphore.withPermits(1)(
    Effect.gen(function* () {
      // Read ledger state INSIDE publishSemaphore so concurrent peer syncs cannot slip between
      // snapshot inspection and batch authoring.
      const overridesList = yield* input.ledger
        .listMachineOverrideKeys()
        .pipe(Effect.mapError(toStorageError("listOverridesForDriftReconcile")));
      const machineOverrideKeys = new Set(overridesList.map((row) => `${row.ns}/${row.key}`));
      const appliedHashesList = yield* input.ledger
        .listAppliedProjectionHashes()
        .pipe(Effect.mapError(toStorageError("listAppliedHashesForDriftReconcile")));
      const appliedByKey = new Map(appliedHashesList.map((row) => [`${row.ns}/${row.key}`, row]));
      const allEntries = yield* input.ledger
        .listEntries()
        .pipe(Effect.mapError(toStorageError("listEntriesForDriftReconcile")));
      const entriesByNsKey = new Map(
        allEntries.map((entry) => [`${entry.ns}/${entry.key}`, entry]),
      );

      const batch: Array<AuthorBatchItem> = [];
      const metricEvents: Array<{
        readonly ns: ReturnType<typeof driftMetricNs>;
        readonly action: "published" | "tombstoned";
      }> = [];

      if (runSettingsDrift && input.getServerSettings !== undefined) {
        const localSettingsRes = yield* Effect.result(input.getServerSettings());
        if (localSettingsRes._tag === "Success") {
          settingsScanSucceeded = true;
          const localSettings = localSettingsRes.success;
          const rawStoredSettings =
            input.readRawUserSettings !== undefined
              ? yield* input.readRawUserSettings().pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          const managedDefaults = input.managedDefaults ?? DEFAULT_SERVER_SETTINGS;
          const defaultItems = new Map(
            splitServerSettingsForSync(DEFAULT_SERVER_SETTINGS).map((item) => [
              `${item.ns}/${item.key}`,
              canonicalizeJson(item.payload),
            ]),
          );
          // Skip any key whose value came solely from an unlocked ManagedPolicy default (absent from
          // raw user settings.json), so drift reconcile never leaks policy defaults into the ledger.
          const policyDefaultOmittedKeys = new Set<string>();
          if (input.managedDefaults !== undefined) {
            for (const key of Object.keys(DEFAULT_SERVER_SETTINGS)) {
              const typedKey = key as keyof ServerSettings;
              const presentInRaw =
                rawStoredSettings !== undefined &&
                Object.hasOwn(rawStoredSettings, key) &&
                rawStoredSettings[key] !== undefined;
              if (
                !presentInRaw &&
                !Equal.equals(managedDefaults[typedKey], DEFAULT_SERVER_SETTINGS[typedKey])
              ) {
                policyDefaultOmittedKeys.add(key);
              }
            }
          }
          const allLocalItems = splitServerSettingsForSync(localSettings);
          const localPresentKeys = new Set<string>(
            allLocalItems.map((item) => `${item.ns}/${item.key}`),
          );
          const localItems = allLocalItems.filter((item) => {
            if (item.ns === "settings" && policyDefaultOmittedKeys.has(item.key)) return false;
            if (
              item.ns === "settings" &&
              item.key.startsWith("sourceControlHost.") &&
              policyDefaultOmittedKeys.has("sourceControlHosts")
            ) {
              return false;
            }
            if (item.ns === "model-favorite" && policyDefaultOmittedKeys.has("favorites")) {
              return false;
            }
            if (
              item.ns === "model-pref" &&
              policyDefaultOmittedKeys.has("providerModelPreferences")
            ) {
              return false;
            }
            if (item.ns === "provider" && policyDefaultOmittedKeys.has("providerInstances")) {
              return false;
            }
            if (item.ns === "provider-pool" && policyDefaultOmittedKeys.has("providerPools")) {
              return false;
            }
            return true;
          });

          for (const item of localItems) {
            if (isClassBApprovalTarget(item.ns, item.key)) continue;
            if (
              item.ns !== "settings" &&
              item.ns !== "model-favorite" &&
              item.ns !== "model-pref" &&
              item.ns !== "provider" &&
              item.ns !== "provider-pool"
            ) {
              continue;
            }
            const composite = `${item.ns}/${item.key}`;
            localPresentKeys.add(composite);
            if (isEntryMachineOverridden(machineOverrideKeys, item.ns, item.key)) continue;
            if (isLocked(item.ns, item.key)) continue;

            const existing = entriesByNsKey.get(composite);
            let outgoingPayload = item.payload;
            if (
              item.ns === "settings" &&
              item.key === "providerPools" &&
              existing !== undefined &&
              existing.deleted === 0 &&
              input.preserveProviderPools !== undefined
            ) {
              outgoingPayload = yield* input
                .preserveProviderPools({
                  outgoingPools: item.payload,
                  existingLedgerPools: decodeEntryJsonPayload(existing.value),
                })
                .pipe(Effect.orElseSucceed(() => item.payload));
            } else if (item.ns === "provider-pool" && input.preserveProviderPools !== undefined) {
              let sourceLedgerPool: unknown = undefined;
              if (existing !== undefined && existing.deleted === 0) {
                sourceLedgerPool = decodeEntryJsonPayload(existing.value);
              } else if (existing === undefined) {
                const legacyAggregate = entriesByNsKey.get("settings/providerPools");
                if (legacyAggregate !== undefined && legacyAggregate.deleted === 0) {
                  const decodedLegacy = decodeEntryJsonPayload(legacyAggregate.value);
                  if (
                    typeof decodedLegacy === "object" &&
                    decodedLegacy !== null &&
                    Object.hasOwn(decodedLegacy, item.key)
                  ) {
                    sourceLedgerPool = (decodedLegacy as Record<string, unknown>)[item.key];
                  }
                }
              }
              if (sourceLedgerPool !== undefined) {
                const merged = yield* input
                  .preserveProviderPools({
                    outgoingPools: { [item.key]: item.payload },
                    existingLedgerPools: { [item.key]: sourceLedgerPool },
                  })
                  .pipe(Effect.orElseSucceed(() => ({ [item.key]: item.payload })));
                if (typeof merged === "object" && merged !== null && item.key in merged) {
                  outgoingPayload = (merged as Record<string, unknown>)[item.key];
                }
              }
            }
            const canonicalLocal = canonicalizeJson(outgoingPayload);

            if (existing === undefined || existing.deleted > 0) {
              // When a pool currently lives in a pre-existing legacy `settings/providerPools` row
              // and has no per-pool entry yet, apply the same echo & applied-head guard before
              // publishing `provider-pool/<id>` so unprojected legacy fleet pools aren't overwritten.
              if (existing === undefined && item.ns === "provider-pool") {
                const legacyAggregate = entriesByNsKey.get("settings/providerPools");
                if (legacyAggregate !== undefined && legacyAggregate.deleted === 0) {
                  const decodedLegacy = decodeEntryJsonPayload(legacyAggregate.value);
                  if (
                    typeof decodedLegacy === "object" &&
                    decodedLegacy !== null &&
                    Object.hasOwn(decodedLegacy, item.key)
                  ) {
                    const legacyPool = (decodedLegacy as Record<string, unknown>)[item.key];
                    if (canonicalizeJson(legacyPool) === canonicalLocal) {
                      continue;
                    }
                    const ownedOrAppliedLegacy =
                      legacyAggregate.originMemberId === input.localMemberId ||
                      appliedByKey.get("settings/providerPools")?.entryId ===
                        legacyAggregate.entryId;
                    if (!ownedOrAppliedLegacy) {
                      continue;
                    }
                  }
                }
              }
              // Publish absent non-default settings, favorites, model-prefs, or provider entries.
              const defaultCanonical = defaultItems.get(composite);
              const isNonDefault =
                defaultCanonical === undefined || canonicalLocal !== defaultCanonical;
              if (existing === undefined && isNonDefault) {
                batch.push({
                  ns: item.ns,
                  key: item.key,
                  value: encodeEntryJsonPayload(outgoingPayload),
                });
                publishedSettings += 1;
                metricEvents.push({ ns: driftMetricNs(item.ns), action: "published" });
              }
              continue;
            }

            const existingPayload = decodeEntryJsonPayload(existing.value);
            const existingCanonical = canonicalizeJson(existingPayload);
            if (existingCanonical === canonicalLocal) continue;

            // Legacy 0.40.0 `provider` entries omit `desiredEnabled`: only the originating member
            // may backfill `desiredEnabled` so a passive receiver where the driver defaulted off
            // never publishes `desiredEnabled: false` over the creator's active provider.
            const isLegacyProviderUpgrade =
              item.ns === "provider" &&
              (existingPayload === null ||
                typeof existingPayload !== "object" ||
                !("desiredEnabled" in existingPayload));
            if (isLegacyProviderUpgrade && existing.originMemberId !== input.localMemberId) {
              continue;
            }

            // Only publish when this machine authored the current head OR already applied it,
            // so a stale peer never clobbers another member's newer unapplied remote edit.
            const applied = appliedByKey.get(composite);
            const ownedOrAppliedHead =
              existing.originMemberId === input.localMemberId ||
              (applied !== undefined && applied.entryId === existing.entryId);
            if (!ownedOrAppliedHead) continue;

            batch.push({
              ns: item.ns,
              key: item.key,
              value: encodeEntryJsonPayload(outgoingPayload),
            });
            publishedSettings += 1;
            metricEvents.push({ ns: driftMetricNs(item.ns), action: "published" });
          }

          // Reconcile local removals of self-authored favorites / model-prefs / provider-pools made before settings choke point.
          for (const entry of allEntries) {
            if (entry.deleted > 0) continue;
            if (
              entry.ns !== "model-favorite" &&
              entry.ns !== "model-pref" &&
              entry.ns !== "provider-pool"
            ) {
              continue;
            }
            const composite = `${entry.ns}/${entry.key}`;
            if (localPresentKeys.has(composite)) continue;
            if (isEntryMachineOverridden(machineOverrideKeys, entry.ns, entry.key)) continue;
            if (isLocked(entry.ns, entry.key)) continue;
            if (entry.originMemberId !== input.localMemberId) continue;
            // Only tombstone if the local collection is explicitly populated (never wipe on empty default
            // or when values came from an unlocked ManagedPolicy default absent from raw settings.json).
            if (
              entry.ns === "model-favorite" &&
              (policyDefaultOmittedKeys.has("favorites") ||
                Equal.equals(localSettings.favorites, DEFAULT_SERVER_SETTINGS.favorites))
            ) {
              continue;
            }
            if (
              entry.ns === "model-pref" &&
              (policyDefaultOmittedKeys.has("providerModelPreferences") ||
                Equal.equals(
                  localSettings.providerModelPreferences,
                  DEFAULT_SERVER_SETTINGS.providerModelPreferences,
                ))
            ) {
              continue;
            }
            if (
              entry.ns === "provider-pool" &&
              (policyDefaultOmittedKeys.has("providerPools") ||
                Equal.equals(localSettings.providerPools, DEFAULT_SERVER_SETTINGS.providerPools))
            ) {
              continue;
            }
            batch.push({ ns: entry.ns, key: entry.key, value: null, deleted: 1 });
            tombstonedSettings += 1;
            metricEvents.push({ ns: driftMetricNs(entry.ns), action: "tombstoned" });
          }
        }
      }

      if (runScheduleDrift && input.listLocalScheduleIds !== undefined) {
        const liveIdsRes = yield* Effect.result(input.listLocalScheduleIds());
        if (liveIdsRes._tag === "Success") {
          scheduleScanSucceeded = true;
          const liveIds = liveIdsRes.success;
          const prefix = `${input.localMemberId}/`;
          const selfLiveSchedules = allEntries.filter(
            (entry) =>
              entry.ns === "schedule" &&
              entry.deleted === 0 &&
              entry.originMemberId === input.localMemberId &&
              entry.key.startsWith(prefix),
          );
          const orphaned = selfLiveSchedules.filter(
            (entry) => !liveIds.has(entry.key.slice(prefix.length)),
          );
          if (orphaned.length > 0) {
            // Protect against an empty/unloaded schedule DB wiping any fleet schedule replicas.
            const looksLikeEmptyStoreWipe = liveIds.size === 0 && selfLiveSchedules.length >= 1;
            if (looksLikeEmptyStoreWipe) {
              scheduleBreakerBlocked = true;
              yield* FeatureMetrics.count(FeatureMetrics.profileSyncDriftRepaired, {
                ns: "schedule",
                action: "breaker_blocked",
              });
            } else {
              for (const entry of orphaned) {
                batch.push({ ns: "schedule", key: entry.key, value: null, deleted: 1 });
                tombstonedSchedules += 1;
                metricEvents.push({ ns: "schedule", action: "tombstoned" });
              }
            }
          }
        }
      }

      if (batch.length > 0) {
        const wallNowMs = yield* Clock.currentTimeMillis;
        yield* input.ledger
          .authorBatch({
            items: batch,
            wallNowMs,
            signPrivDer: input.signPrivDer,
          })
          .pipe(Effect.mapError(toStorageError("authorDriftReconcileBatch")));
        for (const ev of metricEvents) {
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncDriftRepaired, {
            ns: ev.ns,
            action: ev.action,
          });
        }
      }
    }),
  );

  const doneAtMs = Math.max(1, yield* Clock.currentTimeMillis);
  if (runSettingsDrift && settingsScanSucceeded) {
    yield* input.ledger
      .setCursor(settingsCursorKey, doneAtMs)
      .pipe(Effect.mapError(toStorageError("setDriftReconcileCursor")));
  }
  if (runScheduleDrift && scheduleScanSucceeded && !scheduleBreakerBlocked) {
    yield* input.ledger
      .setCursor(scheduleCursorKey, doneAtMs)
      .pipe(Effect.mapError(toStorageError("setScheduleDriftReconcileCursor")));
  }

  return {
    publishedSettings,
    tombstonedSettings,
    tombstonedSchedules,
    scheduleBreakerBlocked,
    scheduleScanSucceeded,
  } satisfies ReconcileLocalDriftResult;
});
