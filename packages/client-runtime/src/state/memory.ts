import {
  WS_METHODS,
  type EnvironmentId,
  type InstructionsReadInput,
  type MemoryNoteSummary,
  type MemoryNoteType,
  type MemoryNoteWriter,
  type MemoryScopeId,
  type MemoryScopeSummary,
  MemoryUndoInput,
  type ProjectId,
} from "@onicode/contracts";
import type { MemorySaved } from "@onicode/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

/** Whether an environment keeps Onicode memory; older servers have none. */
export const offersMemory = (
  config:
    | { readonly environment: { readonly capabilities: { readonly memory?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.memory === true;

/** Whether an environment supports on-demand `memory.tidy`. */
export const offersMemoryTidy = (
  config:
    | { readonly environment: { readonly capabilities: { readonly memoryTidy?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.memoryTidy === true;

/**
 * Onicode's memory per environment: one query lists every scope's notes, one reads a note with its
 * revisions, and each change refreshes both, so Settings and the transcript's Undo agree.
 */
export function createMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  /** The instructions query a promote changes, so an open instructions editor shows the note. */
  instructionsRead?: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: InstructionsReadInput;
  }) => Atom.Atom<unknown>,
) {
  const scheduler = createAtomCommandScheduler();
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:memory:list",
    tag: WS_METHODS.memoryList,
  });
  const note = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:memory:note",
    tag: WS_METHODS.memoryRead,
  });
  const refreshed = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly scope: MemoryScopeId; readonly name?: string | undefined };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId: target.environmentId, input: {} }));
      const { scope, name } = target.input;
      if (name !== undefined) {
        registry.refresh(note({ environmentId: target.environmentId, input: { scope, name } }));
      }
    });
  const refreshNoteOnly = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly scope: MemoryScopeId; readonly name?: string | undefined };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const { scope, name } = target.input;
      if (name !== undefined) {
        registry.refresh(note({ environmentId: target.environmentId, input: { scope, name } }));
      }
    });
  // One note's edits land in order, so an Undo cannot overtake the save it undoes.
  const serialPerNote = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: string;
      readonly input: { readonly scope: string; readonly name?: string | undefined };
    }) => `${environmentId}\u0000${input.scope}\u0000${input.name ?? ""}`,
  };
  const command = <const Tag extends MemoryMutationTag>(
    tag: Tag,
    label: string,
    refreshListOnSettled = true,
  ) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:memory:${label}`,
      tag,
      scheduler,
      concurrency: serialPerNote,
      onSettled: refreshListOnSettled ? refreshed : refreshNoteOnly,
    });
  return {
    list,
    note,
    write: command(WS_METHODS.memoryWrite, "write"),
    remove: command(WS_METHODS.memoryDelete, "delete"),
    removeQuiet: command(WS_METHODS.memoryDelete, "delete-batch", false),
    restore: command(WS_METHODS.memoryRestore, "restore"),
    restoreQuiet: command(WS_METHODS.memoryRestore, "restore-batch", false),
    undo: command(WS_METHODS.memoryUndo, "undo"),
    purge: command(WS_METHODS.memoryPurge, "purge"),
    confirm: command(WS_METHODS.memoryConfirm, "confirm"),
    promote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:promote",
      tag: WS_METHODS.memoryPromote,
      scheduler,
      concurrency: serialPerNote,
      onSettled: (target, registry) =>
        Effect.andThen(
          refreshed(target, registry),
          Effect.sync(() => {
            if (instructionsRead === undefined) return;
            const { environmentId, input } = target;
            registry.refresh(instructionsRead({ environmentId, input: {} }));
            if (input.projectId !== undefined) {
              registry.refresh(
                instructionsRead({ environmentId, input: { projectId: input.projectId } }),
              );
            }
          }),
        ),
    }),
    setConsolidation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:set-consolidation",
      tag: WS_METHODS.memorySetConsolidation,
      scheduler,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(list({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    tidy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:tidy",
      tag: WS_METHODS.memoryTidy,
      scheduler,
    }),
  };
}

type MemoryMutationTag =
  | typeof WS_METHODS.memoryWrite
  | typeof WS_METHODS.memoryDelete
  | typeof WS_METHODS.memoryRestore
  | typeof WS_METHODS.memoryUndo
  | typeof WS_METHODS.memoryPurge
  | typeof WS_METHODS.memoryConfirm;

export function memoryNoteTypeLabel(type: MemoryNoteType, resolve: M = mFallback): string {
  switch (type) {
    case "user":
      return resolve(msg("About you"));
    case "feedback":
      return resolve(msg("Feedback"));
    case "project":
      return resolve(msg("Project"));
    case "reference":
      return resolve(msg("Reference"));
  }
}

/** Who wrote a note: an agent, you, or an import from a provider's own memory. */
export function memoryWriterLabel(writer: MemoryNoteWriter, resolve: M = mFallback): string {
  switch (writer) {
    case "agent":
      return resolve(msg("Saved by an agent"));
    case "user":
      return resolve(msg("Written by you"));
    case "import:claude":
      return resolve(msg("Imported from Claude Code"));
    case "import:codex":
      return resolve(msg("Imported from Codex"));
  }
}

/** A scope's heading: the repository's name, or the notes every project shares. */
export function memoryScopeLabel(
  scope: { readonly scope: string; readonly label: string },
  resolve: M = mFallback,
): string {
  return scope.scope === "global" ? resolve(msg("All projects")) : scope.label;
}

/** Whether a note holds a user preference or correction (`user` or `feedback`). */
export function isPreferenceMemoryType(type: MemoryNoteType): boolean {
  return type === "user" || type === "feedback";
}

/** Whether a repository scope points to a local folder without a Git remote. */
export function isLocalMemoryScope(scopeId: MemoryScopeId): boolean {
  return scopeId.startsWith("repo:local:");
}

/** Sum of `sizeBytes` across `notes`, or null when the server predates byte sizes. */
export function memoryNotesTotalBytes(notes: ReadonlyArray<MemoryNoteSummary>): number | null {
  if (notes.length === 0) return 0;
  let total = 0;
  let known = false;
  for (const note of notes) {
    if (typeof note.sizeBytes === "number" && Number.isFinite(note.sizeBytes)) {
      total += note.sizeBytes;
      known = true;
    }
  }
  return known ? total : null;
}

export interface MemoryScopeStats {
  readonly scope: MemoryScopeSummary;
  readonly isGlobal: boolean;
  readonly isActive: boolean;
  readonly isLocal: boolean;
  readonly totalNotes: number;
  readonly preferenceCount: number;
  readonly factCount: number;
  readonly confirmedCount: number;
  readonly deletedCount: number;
  readonly bytes: number | null;
  readonly latestUpdatedAt: string | null;
  readonly indexBytes: number | null;
  readonly indexOmitted: number;
  readonly hasNightlyTidy: boolean;
}

function noteTimestamp(note: Pick<MemoryNoteSummary, "updatedAt" | "createdAt">): string {
  return note.updatedAt ?? note.createdAt ?? "";
}

export function memoryScopeStats(scope: MemoryScopeSummary): MemoryScopeStats {
  const isGlobal = scope.scope === "global";
  const isActive = !isGlobal && (scope.projectIds?.length ?? 0) > 0;
  const isLocal = isLocalMemoryScope(scope.scope);
  let preferenceCount = 0;
  let factCount = 0;
  let confirmedCount = 0;
  let latest = "";
  for (const note of scope.notes) {
    if (isPreferenceMemoryType(note.type)) preferenceCount += 1;
    else factCount += 1;
    if (note.confirmed === true) confirmedCount += 1;
    const at = noteTimestamp(note);
    if (at > latest) latest = at;
  }
  return {
    scope,
    isGlobal,
    isActive,
    isLocal,
    totalNotes: scope.notes.length,
    preferenceCount,
    factCount,
    confirmedCount,
    deletedCount: scope.deleted.length,
    bytes: memoryNotesTotalBytes(scope.notes),
    latestUpdatedAt: latest.length > 0 ? latest : null,
    indexBytes: typeof scope.indexBytes === "number" ? scope.indexBytes : null,
    indexOmitted: typeof scope.indexOmitted === "number" ? scope.indexOmitted : 0,
    hasNightlyTidy: scope.consolidationTaskId !== undefined,
  };
}

function compareScopeStats(left: MemoryScopeStats, right: MemoryScopeStats): number {
  const byTime = (right.latestUpdatedAt ?? "").localeCompare(left.latestUpdatedAt ?? "");
  if (byTime !== 0) return byTime;
  const byCount = right.totalNotes - left.totalNotes;
  if (byCount !== 0) return byCount;
  return left.scope.label.localeCompare(right.scope.label);
}

export interface MemoryOverviewPartition {
  readonly global: MemoryScopeStats | null;
  readonly active: ReadonlyArray<MemoryScopeStats>;
  readonly other: ReadonlyArray<MemoryScopeStats>;
  readonly totalNotes: number;
  readonly totalPreferences: number;
  readonly totalFacts: number;
  readonly totalDeleted: number;
  readonly totalBytes: number | null;
  readonly activeBytes: number | null;
  readonly otherNotes: number;
  readonly otherBytes: number | null;
  readonly nightlyTidyCount: number;
}

/**
 * Splits scopes into Everywhere (global), Active projects (attached to an Onicode project), and
 * Other folders (stored scopes with no current project). Empty scopes without deleted notes or
 * nightly tidying stay hidden from the overview.
 */
export function partitionMemoryScopes(
  scopes: ReadonlyArray<MemoryScopeSummary>,
): MemoryOverviewPartition {
  let global: MemoryScopeStats | null = null;
  const active: Array<MemoryScopeStats> = [];
  const other: Array<MemoryScopeStats> = [];
  let totalNotes = 0;
  let totalPreferences = 0;
  let totalFacts = 0;
  let totalDeleted = 0;
  let totalBytes = 0;
  let allTotalBytesKnown = true;
  let activeNotes = 0;
  let activeBytes = 0;
  let allActiveBytesKnown = true;
  let otherNotes = 0;
  let otherBytes = 0;
  let allOtherBytesKnown = true;
  let nightlyTidyCount = 0;

  for (const scope of scopes) {
    const stats = memoryScopeStats(scope);
    if (stats.isGlobal) {
      global = stats;
    } else if (stats.isActive) {
      if (stats.totalNotes > 0 || stats.deletedCount > 0 || stats.hasNightlyTidy) {
        active.push(stats);
        activeNotes += stats.totalNotes;
        if (stats.totalNotes > 0) {
          if (stats.bytes === null) allActiveBytesKnown = false;
          else activeBytes += stats.bytes;
        }
      } else {
        continue;
      }
    } else if (stats.totalNotes > 0 || stats.deletedCount > 0 || stats.hasNightlyTidy) {
      other.push(stats);
      otherNotes += stats.totalNotes;
      if (stats.totalNotes > 0) {
        if (stats.bytes === null) allOtherBytesKnown = false;
        else otherBytes += stats.bytes;
      }
    } else {
      continue;
    }
    totalNotes += stats.totalNotes;
    totalPreferences += stats.preferenceCount;
    totalFacts += stats.factCount;
    totalDeleted += stats.deletedCount;
    if (stats.totalNotes > 0) {
      if (stats.bytes === null) allTotalBytesKnown = false;
      else totalBytes += stats.bytes;
    }
    if (stats.hasNightlyTidy) nightlyTidyCount += 1;
  }

  active.sort(compareScopeStats);
  other.sort(compareScopeStats);
  return {
    global,
    active,
    other,
    totalNotes,
    totalPreferences,
    totalFacts,
    totalDeleted,
    totalBytes: totalNotes === 0 ? 0 : allTotalBytesKnown ? totalBytes : null,
    activeBytes: activeNotes === 0 ? 0 : allActiveBytesKnown ? activeBytes : null,
    otherNotes,
    otherBytes: otherNotes === 0 ? 0 : allOtherBytesKnown ? otherBytes : null,
    nightlyTidyCount,
  };
}

/** Splits a scope's live notes into Preferences and Facts, newest first within each. */
export function splitScopeNotes(notes: ReadonlyArray<MemoryNoteSummary>): {
  readonly preferences: ReadonlyArray<MemoryNoteSummary>;
  readonly facts: ReadonlyArray<MemoryNoteSummary>;
} {
  const byNewest = (left: MemoryNoteSummary, right: MemoryNoteSummary) =>
    noteTimestamp(right).localeCompare(noteTimestamp(left)) || left.name.localeCompare(right.name);
  const preferences: Array<MemoryNoteSummary> = [];
  const facts: Array<MemoryNoteSummary> = [];
  for (const note of notes) {
    if (isPreferenceMemoryType(note.type)) preferences.push(note);
    else facts.push(note);
  }
  preferences.sort(byNewest);
  facts.sort(byNewest);
  return { preferences, facts };
}

function foldSearchText(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

export interface MemorySearchNoteHit {
  readonly scope: MemoryScopeSummary;
  readonly note: MemoryNoteSummary;
}

/** Instant client-side search across scope labels, note titles, descriptions, and names. */
export function searchMemoryScopes(
  scopes: ReadonlyArray<MemoryScopeSummary>,
  rawQuery: string,
  resolve: M = mFallback,
): {
  readonly scopes: ReadonlyArray<MemoryScopeStats>;
  readonly notes: ReadonlyArray<MemorySearchNoteHit>;
} {
  const tokens = foldSearchText(rawQuery)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return { scopes: [], notes: [] };
  const matchesAll = (haystack: string) => tokens.every((token) => haystack.includes(token));
  const matchedScopes: Array<MemoryScopeStats> = [];
  const matchedNotes: Array<MemorySearchNoteHit> = [];
  for (const scope of scopes) {
    const label = memoryScopeLabel(scope, resolve);
    const scopeHaystack = foldSearchText(
      scope.scope === "global" ? `${label} Everywhere ${scope.scope}` : `${label} ${scope.scope}`,
    );
    const stats = memoryScopeStats(scope);
    if (
      (stats.isGlobal || stats.totalNotes > 0 || stats.deletedCount > 0 || stats.hasNightlyTidy) &&
      matchesAll(scopeHaystack)
    ) {
      matchedScopes.push(stats);
    }
    for (const note of scope.notes) {
      const noteHaystack = foldSearchText(
        scope.scope === "global"
          ? `${note.title} ${note.description} ${note.name} ${label} Everywhere`
          : `${note.title} ${note.description} ${note.name} ${label}`,
      );
      if (matchesAll(noteHaystack)) {
        matchedNotes.push({ scope, note });
      }
    }
  }
  matchedScopes.sort(compareScopeStats);
  matchedNotes.sort(
    (left, right) =>
      Number(isPreferenceMemoryType(right.note.type)) -
        Number(isPreferenceMemoryType(left.note.type)) ||
      noteTimestamp(right.note).localeCompare(noteTimestamp(left.note)) ||
      left.note.title.localeCompare(right.note.title),
  );
  return { scopes: matchedScopes, notes: matchedNotes };
}

/** Builds a targeted prompt for an agent thread to inspect and update a specific memory note. */
export function buildAskOnicodeMemoryPrompt(input: {
  readonly scope: MemoryScopeSummary;
  readonly note: Pick<MemoryNoteSummary, "name" | "title">;
  readonly instruction: string;
}): string {
  const scopeChoice = input.scope.scope === "global" ? "global" : "project";
  const scopeText =
    input.scope.scope === "global" ? "global memory (All projects)" : input.scope.label;
  const trimmed = input.instruction.trim();
  return [
    `Update the Onicode memory note \`${input.note.name}\` ("${input.note.title}") in ${scopeText} (\`scope: "${scopeChoice}"\`).`,
    trimmed.length > 0
      ? `User request: ${trimmed}`
      : "Review whether this note is still accurate and update or delete it if needed.",
    "Read the note with `oni.memory.read`, verify any factual claims against the workspace if needed, and apply the change with `oni.memory.update` or `oni.memory.delete`.",
  ].join("\n\n");
}

/**
 * The project a repository's nightly tidying runs in: the first one Settings has selected, or the
 * repository's first when none is; undefined for the global scope.
 */
export function memoryConsolidationProjectId(
  scope: { readonly projectIds?: ReadonlyArray<ProjectId> | undefined },
  selected: ReadonlySet<ProjectId> | ReadonlyArray<ProjectId> | null,
): ProjectId | undefined {
  const projectIds = scope.projectIds ?? [];
  if (selected === null) return projectIds[0];
  const chosen = new Set(selected);
  return projectIds.find((id) => chosen.has(id)) ?? projectIds[0];
}

/** The transcript chip for a row that saved notes. */
export function memorySavedLabel(count: number, resolve: M = mFallback): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`Memory saved`,
        other: part`${{ count }} memory notes saved`,
      },
    )}`,
  );
}

const isUndoInput = Schema.is(MemoryUndoInput);

/** The saves a transcript row can undo, newest first. */
export function memoryUndoInputs(
  saved: ReadonlyArray<MemorySaved>,
): ReadonlyArray<MemoryUndoInput> {
  return saved.filter(isUndoInput).reverse();
}

/**
 * How many of a row's saves were undone this session, keyed by the row's turn item; a row that
 * scrolls away and back still says Undone.
 */
export const memoryUndoneCountAtom = Atom.family((itemId: string) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`memory:undone:${itemId}`)),
);
