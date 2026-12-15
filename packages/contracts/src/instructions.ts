import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Above this many UTF-8 bytes Onicode warns that long instructions crowd the agent's context. */
export const INSTRUCTIONS_WARN_BYTES = 32_768;
/** Only for wire and database safety; real instruction files stay far below it. */
export const INSTRUCTIONS_MAX_BYTES = 262_144;

const encoder = new TextEncoder();

export const instructionsByteLength = (text: string): number => encoder.encode(text).length;

export const AgentInstructionsScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("environment") }),
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
]);
export type AgentInstructionsScope = typeof AgentInstructionsScope.Type;

/** Synced instruction scopes accepted only by dedicated shared-instructions RPCs (keeps legacy streams wire-compat). */
export const SyncedInstructionsScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("shared") }),
  Schema.Struct({ type: Schema.Literal("repo"), projectId: ProjectId }),
]);
export type SyncedInstructionsScope = typeof SyncedInstructionsScope.Type;

export const AgentInstructionsText = Schema.String.check(
  Schema.makeFilter((text: string) =>
    instructionsByteLength(text) <= INSTRUCTIONS_MAX_BYTES
      ? true
      : `Instructions are limited to ${INSTRUCTIONS_MAX_BYTES} bytes.`,
  ),
);

export const AgentInstructionsEntry = Schema.Struct({
  scope: AgentInstructionsScope,
  text: Schema.String,
  /** ISO time of the last save; null when this scope has none. */
  updatedAt: Schema.NullOr(Schema.String),
  bytes: NonNegativeInt,
});
export type AgentInstructionsEntry = typeof AgentInstructionsEntry.Type;

export const SyncedInstructionsEntry = Schema.Struct({
  scope: SyncedInstructionsScope,
  text: Schema.String,
  updatedAt: Schema.NullOr(Schema.String),
  bytes: NonNegativeInt,
});
export type SyncedInstructionsEntry = typeof SyncedInstructionsEntry.Type;

export const InstructionsReadInput = Schema.Struct({
  /** Also read this project's instructions. */
  projectId: Schema.optional(ProjectId),
});
export type InstructionsReadInput = typeof InstructionsReadInput.Type;

export const InstructionsReadResult = Schema.Struct({
  environment: AgentInstructionsEntry,
  project: Schema.optional(AgentInstructionsEntry),
  /** Synced profile-wide instructions; absent when not in a Sync Profile. */
  shared: Schema.optionalKey(SyncedInstructionsEntry),
  /** Synced repo-wide instructions for a bound checkout; absent when unbound or not in a profile. */
  repo: Schema.optionalKey(SyncedInstructionsEntry),
  repoScopeKey: Schema.optionalKey(TrimmedNonEmptyString),
  warnBytes: NonNegativeInt,
});
export type InstructionsReadResult = typeof InstructionsReadResult.Type;

export const SyncedInstructionsWriteInput = Schema.Struct({
  scope: SyncedInstructionsScope,
  text: AgentInstructionsText,
  expectedUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SyncedInstructionsWriteInput = typeof SyncedInstructionsWriteInput.Type;

export const SyncedInstructionsWriteResult = Schema.Struct({
  entry: SyncedInstructionsEntry,
  oversized: Schema.Boolean,
});
export type SyncedInstructionsWriteResult = typeof SyncedInstructionsWriteResult.Type;

export const InstructionsWriteInput = Schema.Struct({
  scope: AgentInstructionsScope,
  /** Empty text removes the scope's instructions. */
  text: AgentInstructionsText,
  /**
   * The `updatedAt` the editor started from. A save made since then fails as `conflict` instead of
   * overwriting it. Absent: last write wins.
   */
  expectedUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type InstructionsWriteInput = typeof InstructionsWriteInput.Type;

export const InstructionsWriteResult = Schema.Struct({
  entry: AgentInstructionsEntry,
  /** Over `INSTRUCTIONS_WARN_BYTES`: saved, but worth trimming. */
  oversized: Schema.Boolean,
});
export type InstructionsWriteResult = typeof InstructionsWriteResult.Type;

/** A save of one scope's instructions; readers of that scope read again. */
export const InstructionsChange = Schema.Struct({ scope: AgentInstructionsScope });
export type InstructionsChange = typeof InstructionsChange.Type;

export const InstructionsErrorReason = Schema.Literals([
  "project_not_found",
  "not_bound",
  "no_profile",
  "conflict",
  "store_failed",
  /** Over `INSTRUCTIONS_MAX_BYTES`, such as an approved change on top of long instructions. */
  "too_large",
]);
export type InstructionsErrorReason = typeof InstructionsErrorReason.Type;

export class InstructionsError extends Schema.TaggedError<InstructionsError>()(
  "InstructionsError",
  {
    reason: InstructionsErrorReason,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * An agent's proposed change to the user's instructions, shown on its approval card. The card's
 * `prompt` carries a shorter plain-text copy for clients that do not know this field.
 */
export const InstructionsProposalCard = Schema.Struct({
  scope: Schema.Literals(["environment", "project"]),
  /** Present when the proposal edits a synced layer (`shared` across machines or `repo` across checkouts). */
  syncedScope: Schema.optional(Schema.Literals(["shared", "repo"])),
  projectTitle: Schema.optional(Schema.String),
  /** The linked environment whose instructions will change; absent for this environment. */
  environmentLabel: Schema.optional(Schema.String),
  /** Unified diff of the scope's text, old to proposed. */
  patch: Schema.String,
  patchTruncated: Schema.optional(Schema.Literal(true)),
  addedLines: NonNegativeInt,
  removedLines: NonNegativeInt,
  reason: Schema.optional(Schema.String),
});
export type InstructionsProposalCard = typeof InstructionsProposalCard.Type;
