import {
  type ExecId,
  type MemoryConfirmInput,
  MemoryError,
  type MemoryListResult,
  type MemoryMutationResult,
  type MemoryNote,
  type MemoryNoteRef,
  type MemoryNoteType,
  type MemoryPromoteInput,
  type MemoryReadInput,
  type MemoryReadResult,
  type MemoryRestoreInput,
  type MemoryScopeId,
  type MemorySetConsolidationInput,
  type MemorySetConsolidationResult,
  type MemoryTidyInput,
  type MemoryTidyResult,
  type MemoryUndoInput,
  type MemoryWriteInput,
  type ProjectId,
  type ProviderInteractionMode,
  type ScheduledTaskId,
  type ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";

/** Who asks an agent memory tool to act, as the MCP layer resolved it. */
export interface MemoryAgent {
  /** Absent for an outside client: an OAuth agent, the CLI, a webhook. */
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  /** The thread or client carries a linked environment's origin. */
  readonly linked: boolean;
  /** The scheduled task whose prompt started the running turn. */
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  /** A direct local user message steered this run, lifting the unattended-scheduled-run write gate. */
  readonly humanSteered?: boolean | undefined;
  readonly workflowRun: boolean;
  /** One running turn, for the per-turn write cap. */
  readonly turnKey?: string | undefined;
  /** The `run_code` exec making the call. */
  readonly execId?: ExecId | undefined;
}

export type AgentScopeChoice = "project" | "global";

export interface AgentSaveInput {
  readonly scope?: AgentScopeChoice | undefined;
  readonly name?: string | undefined;
  readonly type: MemoryNoteType;
  readonly title?: string | undefined;
  readonly description: string;
  readonly body: string;
}

export interface AgentUpdateInput {
  readonly scope?: AgentScopeChoice | undefined;
  readonly name: string;
  readonly type?: MemoryNoteType | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly body?: string | undefined;
}

export interface MemoryWriteRef {
  readonly scope: MemoryScopeId;
  readonly name: string;
  readonly revisionId?: string;
  readonly created: boolean;
  /** The note's `updatedAt` after a save or update, which Undo checks it still has. */
  readonly updatedAt?: string;
}

export interface AgentNote extends MemoryNote {
  readonly scope: MemoryScopeId;
}

export type AgentNoteHit = Omit<AgentNote, "body">;

/** A provider conversation: its app thread, and when the provider thread holding it began. */
export interface MemoryConversation {
  readonly threadId: ThreadId;
  readonly startedAt: DateTime.Utc;
}

export class MemoryService extends Context.Service<
  MemoryService,
  {
    /**
     * The `onicode_memory` note every turn in `projectId` carries. `driver`: the provider whose
     * turn the index goes to, for its size metric. `conversation`: the provider conversation it
     * goes to, whose notes another writer changed since it began are marked.
     */
    readonly indexFor: (
      projectId: ProjectId,
      driver?: string,
      conversation?: MemoryConversation,
    ) => Effect.Effect<string>;
    readonly agentSave: (
      agent: MemoryAgent,
      input: AgentSaveInput,
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentUpdate: (
      agent: MemoryAgent,
      input: AgentUpdateInput,
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentDelete: (
      agent: MemoryAgent,
      input: { readonly scope?: AgentScopeChoice | undefined; readonly name: string },
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentRead: (
      agent: MemoryAgent,
      input: {
        readonly names: ReadonlyArray<string>;
        readonly scope?: AgentScopeChoice | undefined;
      },
    ) => Effect.Effect<
      {
        readonly notes: ReadonlyArray<AgentNote>;
        readonly missing: ReadonlyArray<string>;
        readonly foundInOtherScope?: ReadonlyArray<{
          readonly name: string;
          readonly scope: MemoryScopeId;
        }>;
      },
      MemoryError
    >;
    readonly agentSearch: (
      agent: MemoryAgent,
      input: {
        readonly query: string;
        readonly limit?: number | undefined;
        readonly includeProjectIds?: boolean | undefined;
      },
    ) => Effect.Effect<
      {
        readonly notes: ReadonlyArray<AgentNoteHit>;
        readonly projectIds: ReadonlyArray<ProjectId>;
      },
      MemoryError
    >;
    /** Project ids sharing the calling agent's memory scope, for concurrent thread recall. */
    readonly agentRecallProjectIds: (
      agent: MemoryAgent,
    ) => Effect.Effect<ReadonlyArray<ProjectId>, MemoryError>;
    /** The writes a `run_code` exec made, once, for its reply. */
    readonly takeExecWrites: (execId: ExecId) => Effect.Effect<ReadonlyArray<MemoryWriteRef>>;
    readonly list: Effect.Effect<MemoryListResult, MemoryError>;
    readonly read: (input: MemoryReadInput) => Effect.Effect<MemoryReadResult, MemoryError>;
    readonly write: (input: MemoryWriteInput) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly remove: (input: MemoryNoteRef) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly restore: (
      input: MemoryRestoreInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly undo: (input: MemoryUndoInput) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly purge: (input: MemoryNoteRef) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly confirm: (
      input: MemoryConfirmInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly promote: (
      input: MemoryPromoteInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly setConsolidation: (
      input: MemorySetConsolidationInput,
    ) => Effect.Effect<MemorySetConsolidationResult, MemoryError>;
    readonly tidy: (input: MemoryTidyInput) => Effect.Effect<MemoryTidyResult, MemoryError>;
  }
>()("onicode/memory/MemoryService") {}
