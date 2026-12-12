import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const MEMORY_TITLE_MAX_LENGTH = 120;
export const MEMORY_DESCRIPTION_MAX_LENGTH = 300;
export const MEMORY_BODY_MAX_BYTES = 16 * 1024;
export const MEMORY_NOTES_PER_SCOPE_MAX = 2_000;
/** Claude's own `MEMORY.md` limits, kept for the index one turn sees. */
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
export const MEMORY_INDEX_MAX_LINES = 200;

/**
 * Claude's four memory types. `user` and `feedback` notes are the user's preferences and
 * corrections; `project` and `reference` notes are facts as of when they were written.
 */
export const MemoryNoteType = Schema.Literals(["user", "feedback", "project", "reference"]);
export type MemoryNoteType = typeof MemoryNoteType.Type;

/** `global`, or `repo:<repository grouping key>` for one repository and its worktrees. */
export const MemoryScopeId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(?:global|repo:.+)$/),
).pipe(Schema.brand("MemoryScopeId"));
export type MemoryScopeId = typeof MemoryScopeId.Type;

export const MemoryNoteName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/),
);
export type MemoryNoteName = typeof MemoryNoteName.Type;

export const MemoryNoteWriter = Schema.Literals(["agent", "user", "import:claude", "import:codex"]);
export type MemoryNoteWriter = typeof MemoryNoteWriter.Type;

export const MemoryNoteSummary = Schema.Struct({
  name: MemoryNoteName,
  type: MemoryNoteType,
  title: Schema.String,
  description: Schema.String,
  writer: MemoryNoteWriter,
  originThreadId: Schema.optional(ThreadId),
  /** The writer's provider instance, for an agent's note. */
  provider: Schema.optional(Schema.String),
  createdAt: Schema.optional(IsoDateTime),
  updatedAt: Schema.optional(IsoDateTime),
  /** The user confirmed the note, which lets it be promoted into instructions. */
  confirmed: Schema.optional(Schema.Boolean),
  /** UTF-8 byte size of the note's text content (title, description and body). */
  sizeBytes: Schema.optional(NonNegativeInt),
  /** Latest restorable revision id for a deleted note summary. */
  latestRevisionId: Schema.optional(TrimmedNonEmptyString),
});
export type MemoryNoteSummary = typeof MemoryNoteSummary.Type;

export const MemoryNote = Schema.Struct({
  ...MemoryNoteSummary.fields,
  body: Schema.String,
});
export type MemoryNote = typeof MemoryNote.Type;

export const MemoryRevisionOp = Schema.Literals([
  "save",
  "update",
  "delete",
  "restore",
  "import",
  "confirm",
]);
export type MemoryRevisionOp = typeof MemoryRevisionOp.Type;

/** A note's state before one change: restoring it brings that state back. */
export const MemoryRevision = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The change that replaced this state. */
  op: MemoryRevisionOp,
  at: IsoDateTime,
  title: Schema.String,
  description: Schema.String,
});
export type MemoryRevision = typeof MemoryRevision.Type;

export const MemoryTidySuggestionReason = Schema.Literals(["note_count", "index_compacted"]);
export type MemoryTidySuggestionReason = typeof MemoryTidySuggestionReason.Type;

export const MemoryTidySuggestion = Schema.Struct({
  reason: MemoryTidySuggestionReason,
  noteCount: NonNegativeInt,
});
export type MemoryTidySuggestion = typeof MemoryTidySuggestion.Type;

export const MemoryScopeSummary = Schema.Struct({
  scope: MemoryScopeId,
  label: Schema.String,
  notes: ForwardCompatibleArray(MemoryNoteSummary),
  /** Deleted notes that still have revisions to restore. */
  deleted: ForwardCompatibleArray(MemoryNoteSummary),
  /** Projects here in this repository; absent for the global scope. */
  projectIds: Schema.optional(Schema.Array(ProjectId)),
  consolidationTaskId: Schema.optional(ScheduledTaskId),
  /** UTF-8 bytes the scope's turn index uses, against `MEMORY_INDEX_MAX_BYTES`. */
  indexBytes: Schema.optional(NonNegativeInt),
  /** Notes left out of the turn index because it reached its byte or line cap. */
  indexOmitted: Schema.optional(NonNegativeInt),
  /** Non-intrusive nudge to tidy when a repository grows large or compacts its turn index. */
  tidySuggestion: Schema.optionalKey(MemoryTidySuggestion),
});
export type MemoryScopeSummary = typeof MemoryScopeSummary.Type;

export const MemoryListInput = Schema.Struct({});
export type MemoryListInput = typeof MemoryListInput.Type;

export const MemoryListResult = Schema.Struct({
  directory: Schema.String,
  scopes: ForwardCompatibleArray(MemoryScopeSummary),
  /** Whether this server can move a note into instructions. */
  promoteAvailable: Schema.Boolean,
});
export type MemoryListResult = typeof MemoryListResult.Type;

export const MemoryReadInput = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  /** A revision to read instead of the current note. */
  revisionId: Schema.optional(TrimmedNonEmptyString),
});
export type MemoryReadInput = typeof MemoryReadInput.Type;

export const MemoryReadResult = Schema.Struct({
  note: MemoryNote,
  /** Absent for a deleted note. */
  live: Schema.Boolean,
  revisions: ForwardCompatibleArray(MemoryRevision),
});
export type MemoryReadResult = typeof MemoryReadResult.Type;

export const MemoryWriteInput = Schema.Struct({
  scope: MemoryScopeId,
  /** The note to edit; omitted creates one named from the title. */
  name: Schema.optional(MemoryNoteName),
  type: MemoryNoteType,
  title: Schema.String,
  description: Schema.String,
  body: Schema.String,
});
export type MemoryWriteInput = typeof MemoryWriteInput.Type;

export const MemoryMutationResult = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  /** The revision holding the state before this change, which Undo restores. */
  revisionId: Schema.optional(TrimmedNonEmptyString),
  created: Schema.optional(Schema.Boolean),
});
export type MemoryMutationResult = typeof MemoryMutationResult.Type;

/** A note an agent saved, as its transcript row offers Undo for it (see `MemoryUndoInput`). */
export const MemorySavedRef = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  /** Absent when the save created the note: Undo then deletes it. */
  revisionId: Schema.optional(TrimmedNonEmptyString),
  /** The note's `updatedAt` after the save; absent from older servers. */
  updatedAt: Schema.optional(IsoDateTime),
});
export type MemorySavedRef = typeof MemorySavedRef.Type;

export const MemoryNoteRef = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
});
export type MemoryNoteRef = typeof MemoryNoteRef.Type;

export const MemoryRestoreInput = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  revisionId: TrimmedNonEmptyString,
  /** When true, refuse with `conflict` if a live note with this name already exists. */
  onlyIfDeleted: Schema.optional(Schema.Boolean),
});
export type MemoryRestoreInput = typeof MemoryRestoreInput.Type;

/** Undo of an agent's save: the revision it returned, or none when the save created the note. */
export const MemoryUndoInput = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  revisionId: Schema.optional(TrimmedNonEmptyString),
  /** What the save left; the undo fails with `conflict` once the note changed since. */
  updatedAt: Schema.optional(IsoDateTime),
});
export type MemoryUndoInput = typeof MemoryUndoInput.Type;

export const MemoryConfirmInput = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  confirmed: Schema.Boolean,
});
export type MemoryConfirmInput = typeof MemoryConfirmInput.Type;

export const MemoryPromoteInput = Schema.Struct({
  scope: MemoryScopeId,
  name: MemoryNoteName,
  /** The project whose instructions take it; omitted: this environment's instructions. */
  projectId: Schema.optional(ProjectId),
});
export type MemoryPromoteInput = typeof MemoryPromoteInput.Type;

export const MemorySetConsolidationInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  /** The model the task runs on; omitted: the project's default model. */
  modelSelection: Schema.optional(ModelSelection),
});
export type MemorySetConsolidationInput = typeof MemorySetConsolidationInput.Type;

export const MemoryConsolidationWarning = Schema.Struct({
  ownerMemberId: TrimmedNonEmptyString,
  ownerLabel: Schema.optionalKey(Schema.String),
  taskId: ScheduledTaskId,
  title: Schema.String,
  repoScopeKey: Schema.String,
  warning: Schema.String,
});
export type MemoryConsolidationWarning = typeof MemoryConsolidationWarning.Type;

export const MemorySetConsolidationResult = Schema.Struct({
  scope: MemoryScopeId,
  scheduledTaskId: Schema.NullOr(ScheduledTaskId),
  duplicateWarnings: Schema.optionalKey(Schema.Array(MemoryConsolidationWarning)),
});
export type MemorySetConsolidationResult = typeof MemorySetConsolidationResult.Type;

export const MemoryTidyInput = Schema.Struct({
  projectId: ProjectId,
  /** The model the run uses; omitted: the project's default model. */
  modelSelection: Schema.optional(ModelSelection),
  /** Dismiss the tidy nudge for this repository instead of running consolidation. */
  dismiss: Schema.optionalKey(Schema.Boolean),
});
export type MemoryTidyInput = typeof MemoryTidyInput.Type;

export const MemoryTidyResult = Schema.Struct({
  scope: MemoryScopeId,
  threadId: Schema.NullOr(ThreadId),
});
export type MemoryTidyResult = typeof MemoryTidyResult.Type;

export const MemoryErrorCode = Schema.Literals([
  "not_found",
  "conflict",
  "invalid",
  "limit",
  "refused",
  "unavailable",
]);
export type MemoryErrorCode = typeof MemoryErrorCode.Type;

export class MemoryError extends Schema.TaggedError<MemoryError>()("MemoryError", {
  code: MemoryErrorCode,
  message: Schema.String,
}) {}
