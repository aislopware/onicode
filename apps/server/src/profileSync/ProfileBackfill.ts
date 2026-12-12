import {
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  type MemoryScopeId,
  type ProfileId,
  type ProfileMemberId,
  ProfileSyncError,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ScheduledTaskId,
  type ServerSettings,
} from "@onicode/contracts";
import { findSecret, singleLine, stripInvisible } from "@onicode/shared/memoryText";
import { extractPromotableRepoOverrides } from "@onicode/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
} from "./ProfileProjector.ts";

const DEFAULT_BACKFILL_CHUNK_SIZE = 50;

const UTF8_ENCODER = new TextEncoder();

export function backfillCursorKey(profileId: ProfileId, scope: string): ProfileMemberId {
  return `backfill:v1:${profileId}:${scope}` as ProfileMemberId;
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

export type UniformInstructionSelection =
  | { readonly action: "move"; readonly text: string }
  | { readonly action: "empty" }
  | { readonly action: "divergent"; readonly nonEmptyCount: number };

const normalizeInstructionText = (raw: string): string =>
  raw.trim() === "" ? "" : raw.replace(/\s+$/u, "");

/**
 * Instructions are only moved to repo scope when every bound project shares the exact same
 * non-empty text; otherwise they remain project-local so prompts are never merged or doubled.
 */
function selectUniformProjectInstructions(
  texts: ReadonlyArray<string>,
): UniformInstructionSelection {
  if (texts.length === 0) return { action: "empty" };
  const normalized = texts.map(normalizeInstructionText);
  const nonEmpty = normalized.filter((text) => text.length > 0);
  if (nonEmpty.length === 0) return { action: "empty" };
  const first = normalized[0]!;
  if (first.length > 0 && normalized.every((text) => text === first)) {
    return { action: "move", text: first };
  }
  return { action: "divergent", nonEmptyCount: nonEmpty.length };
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
  outcome: "authored" | "present" | "tombstoned" | "held" | "failed",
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

  const cursorKey = backfillCursorKey(input.profileId, input.scope);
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
  for (const localScope of input.localScopesToRekey ?? []) {
    if (localScope === input.scope) continue;
    const localNotes = yield* input.memoryStore
      .notes(localScope)
      .pipe(Effect.orElseSucceed(() => []));
    if (localNotes.length > 0) {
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
  const allExported = yield* input.memoryStore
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

  // 5. Persist completion cursor only after the final chunk commits.
  const finishedAtMs = yield* Clock.currentTimeMillis;
  yield* input.ledger
    .setCursor(cursorKey, Math.max(1, finishedAtMs))
    .pipe(Effect.mapError(toStorageError("setMemoryBackfillCursor")));

  yield* emitBackfillCount("memory", "authored", authored);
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
  readonly applyRepoInstruction: (repoScopeKey: string, text: string) => Effect.Effect<void>;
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

    const cursorKey = backfillCursorKey(input.profileId, `instructions:repo:${input.repoScopeKey}`);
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

    const existingLocalRepo = normalizeInstructionText(
      yield* input.readRepoInstruction(input.repoScopeKey),
    );
    if (existingLocalRepo.length > 0) {
      yield* emitBackfillCount("instructions", "present", 1);
      const doneAtMs = yield* Clock.currentTimeMillis;
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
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
          return existing.deleted > 0 ? ("tombstoned" as const) : ("present" as const);
        }
        const wallNowMs = yield* Clock.currentTimeMillis;
        yield* input.ledger
          .authorBatch({
            items: [
              {
                ns: "instructions",
                key: ledgerKey,
                value: encodeEntryJsonPayload({ text: selection.text }),
              },
            ],
            wallNowMs,
            signPrivDer: input.signPrivDer,
          })
          .pipe(Effect.mapError(toStorageError("authorRepoInstructionBackfill")));
        return "authored" as const;
      }),
    );

    if (authoredOutcome === "authored") {
      // Materialize to repo scope and MOVE (clear) the project-local rows so prompts never double.
      yield* input.applyRepoInstruction(input.repoScopeKey, selection.text);
      for (const projectId of input.boundProjectIds) {
        yield* input.clearProjectInstruction(projectId);
      }
      yield* emitBackfillCount("instructions", "authored", 1);
      const doneAtMs = yield* Clock.currentTimeMillis;
      yield* input.ledger
        .setCursor(cursorKey, Math.max(1, doneAtMs))
        .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
      return {
        outcome: "authored",
        movedProjects: input.boundProjectIds.length,
        leftLocalProjects: 0,
      } satisfies BackfillRepoInstructionsResult;
    }

    yield* emitBackfillCount("instructions", authoredOutcome, 1);
    const doneAtMs = yield* Clock.currentTimeMillis;
    yield* input.ledger
      .setCursor(cursorKey, Math.max(1, doneAtMs))
      .pipe(Effect.mapError(toStorageError("setInstructionsBackfillCursor")));
    return {
      outcome: authoredOutcome,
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
  readonly ledger: ProfileLedger["Service"];
  readonly signPrivDer: Uint8Array;
  readonly publishSemaphore: Semaphore.Semaphore;
  readonly getServerSettings: () => Effect.Effect<ServerSettings, ProfileSyncError>;
  readonly clearHashesAndReprojectFirst: () => Effect.Effect<void, ProfileSyncError>;
}

export interface BackfillRepoSettingsResult {
  readonly authored: number;
  readonly present: number;
  readonly tombstoned: number;
}

/**
 * On bind: clears applied projection hashes for `repoScopeKey`, reprojects so fleet values win
 * collisions, then publishes ONLY absent `repo-settings` / `repo-exec` keys.
 */
export const backfillRepoSettings = Effect.fn("ProfileBackfill.backfillRepoSettings")(function* (
  input: BackfillRepoSettingsInput,
) {
  // Always clear applied hashes and reproject FIRST so newly bound checkouts get fleet settings.
  yield* input.clearHashesAndReprojectFirst();

  if (input.boundProjectIds.length === 0) {
    return { authored: 0, present: 0, tombstoned: 0 } satisfies BackfillRepoSettingsResult;
  }

  const cursorKey = backfillCursorKey(input.profileId, `repo-settings:${input.repoScopeKey}`);
  const completedAt = yield* input.ledger
    .getCursor(cursorKey)
    .pipe(Effect.mapError(toStorageError("getRepoSettingsBackfillCursor")));
  if (!input.force && completedAt > 0) {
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

      if (Object.keys(promoted.promotedShared).length > 0) {
        const existing = yield* input.ledger
          .getEntry("repo-settings", input.repoScopeKey)
          .pipe(Effect.mapError(toStorageError("getExistingRepoSettings")));
        if (existing === null) {
          batch.push({
            ns: "repo-settings",
            key: input.repoScopeKey,
            value: encodeEntryJsonPayload({ overrides: promoted.promotedShared }),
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

  const doneAtMs = yield* Clock.currentTimeMillis;
  yield* input.ledger
    .setCursor(cursorKey, Math.max(1, doneAtMs))
    .pipe(Effect.mapError(toStorageError("setRepoSettingsBackfillCursor")));

  yield* emitBackfillCount("settings", "authored", authored);
  yield* emitBackfillCount("settings", "present", present);
  yield* emitBackfillCount("settings", "tombstoned", tombstoned);

  return { authored, present, tombstoned } satisfies BackfillRepoSettingsResult;
});
