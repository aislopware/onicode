import {
  WS_METHODS,
  type EnvironmentId,
  type InstructionsReadInput,
  type MemoryNoteType,
  type MemoryNoteWriter,
  type MemoryScopeId,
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
  const command = <const Tag extends MemoryMutationTag>(tag: Tag, label: string) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:memory:${label}`,
      tag,
      scheduler,
      concurrency: serialPerNote,
      onSettled: refreshed,
    });
  return {
    list,
    note,
    write: command(WS_METHODS.memoryWrite, "write"),
    remove: command(WS_METHODS.memoryDelete, "delete"),
    restore: command(WS_METHODS.memoryRestore, "restore"),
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
