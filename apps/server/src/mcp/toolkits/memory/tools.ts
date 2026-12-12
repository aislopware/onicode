import {
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  MemoryNoteName,
  MemoryNoteType,
  OrchestrationThreadSearchMatch,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
} from "@onicode/contracts";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { bareNoteName } from "../../../memory/MemoryFiles.ts";
import * as MemoryService from "../../../memory/MemoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    MemoryService.MemoryService,
    ThreadManagementService.ThreadManagementService,
    ProjectionStore.ProjectionStoreV2,
  ],
};

const ScopeChoice = Schema.Literals(["project", "global"]).annotate({
  description:
    "`project` (default): this repo. `global`: every repo and synced device (personal/machine preferences or explicit cross-repo requests only).",
});

const NoteType = MemoryNoteType.annotate({
  description:
    "`user`: who the user is and how they like to work. `feedback`: a correction or confirmed approach, with why. `project`: a decision, constraint or state of work the code does not show. `reference`: where something lives outside the repository.",
});

/**
 * A note name as the index links it (`name.md`) or bare; the service sees it bare. The pattern sits
 * on the input side, which the JSON Schema, `oni.memory.d.ts` and code mode's checks all read.
 */
const NoteNameInput = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}(\.md)?$/),
).pipe(
  Schema.decodeTo(
    MemoryNoteName,
    SchemaTransformation.transform({ decode: bareNoteName, encode: (name) => name }),
  ),
);

const Title = Schema.String.check(Schema.isMaxLength(MEMORY_TITLE_MAX_LENGTH));
const Description = Schema.String.check(Schema.isMaxLength(MEMORY_DESCRIPTION_MAX_LENGTH)).annotate(
  {
    description:
      "One line that tells a later agent whether to read the note; it is all the index shows.",
  },
);

/** A note's scope as the inputs take it, so a result's `scope` can be passed back. */
const ResultScope = Schema.Literals(["project", "global"]);

const WriteResult = Schema.Struct({
  scope: ResultScope,
  name: MemoryNoteName,
  created: Schema.Boolean,
  revisionId: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
});

const NoteFields = {
  scope: ResultScope,
  name: MemoryNoteName,
  type: MemoryNoteType,
  title: Schema.String,
  description: Schema.String,
  writer: Schema.String,
  originThreadId: Schema.optionalKey(ThreadId),
  updatedAt: Schema.optionalKey(Schema.String),
};

/** Names the propose call as the reader has it: a flat tool, or code mode's op. */
export const memorySaveDescription = (propose: string) =>
  `Save a note for later threads: anything the user asks to remember, reusable workflow preferences or corrections, or repo/tool facts not in code or docs. Default to \`project\`; use \`scope: "global"\` only for personal/machine preferences or when explicitly asked for every repo; never default repo, PR, merge, review, or CI workflows to \`global\`. Never save secrets or one-off task state. Use ${propose} only when asked to edit saved instructions.`;

const MemorySaveTool = Tool.make("oni_memory_save", {
  ...shared,
  description: memorySaveDescription("oni_instructions_propose"),
  parameters: Schema.Struct({
    type: NoteType,
    title: Title,
    description: Description,
    body: Schema.String.annotate({
      description:
        "The note. For `feedback` and `project`, add **Why:** and **How to apply:** lines.",
    }),
    name: Schema.optionalKey(
      NoteNameInput.pipe(
        Schema.annotateEncoded({
          description: "kebab-case file name; derived from the title when omitted.",
        }),
      ),
    ),
    scope: Schema.optionalKey(ScopeChoice),
  }),
  success: WriteResult,
})
  .annotate(Tool.Title, "Save to memory")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryUpdateTool = Tool.make("oni_memory_update", {
  ...shared,
  description:
    'Change a memory note that is wrong, stale or incomplete. Give only changed fields, and update `description` if it becomes stale. In a project, pass `scope: "global"` explicitly to change a global note. History is kept.',
  parameters: Schema.Struct({
    name: NoteNameInput,
    scope: Schema.optionalKey(ScopeChoice),
    type: Schema.optionalKey(NoteType),
    title: Schema.optionalKey(Title),
    description: Schema.optionalKey(Description),
    body: Schema.optionalKey(Schema.String),
  }),
  success: WriteResult,
})
  .annotate(Tool.Title, "Update a memory note")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryDeleteTool = Tool.make("oni_memory_delete", {
  ...shared,
  description:
    'Delete a memory note that is wrong or no longer applies. In a project, pass `scope: "global"` explicitly to delete a global note.',
  parameters: Schema.Struct({
    name: NoteNameInput,
    scope: Schema.optionalKey(ScopeChoice),
  }),
  success: WriteResult,
})
  .annotate(Tool.Title, "Delete a memory note")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryReadTool = Tool.make("oni_memory_read", {
  ...shared,
  description:
    "Read memory notes in full by index name. Omit `scope` to check project then global; pass `scope` only to disambiguate.",
  parameters: Schema.Struct({
    names: Schema.Array(NoteNameInput).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    scope: Schema.optionalKey(ScopeChoice),
  }),
  success: Schema.Struct({
    notes: Schema.Array(Schema.Struct({ ...NoteFields, body: Schema.String })),
    missing: Schema.Array(Schema.String),
    foundInOtherScope: Schema.optionalKey(
      Schema.Array(Schema.Struct({ name: Schema.String, scope: ResultScope })),
    ),
  }),
})
  .annotate(Tool.Title, "Read memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const MemorySearchTool = Tool.make("oni_memory_search", {
  ...shared,
  dependencies: [...shared.dependencies, ThreadSearch.ThreadSearch],
  description:
    "Search memory notes, including ones the index had no room for, and this repository's past threads: archived ones and subagent threads too.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
        description: "Most results of each kind; default 10.",
      }),
    ),
    threads: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Also search past threads; default true." }),
    ),
  }),
  success: Schema.Struct({
    notes: Schema.Array(Schema.Struct(NoteFields)),
    threads: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        projectId: ProjectId,
        title: Schema.String,
        link: Schema.String,
        source: OrchestrationThreadSearchMatch.fields.source,
        snippet: Schema.String,
        messageCreatedAt: Schema.NullOr(Schema.String),
        /** Archived, or a subagent, delegated or workflow-step thread. */
        hidden: Schema.Boolean,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Search memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const MemoryToolkit = Toolkit.make(
  MemorySaveTool,
  MemoryUpdateTool,
  MemoryDeleteTool,
  MemoryReadTool,
  MemorySearchTool,
);
