import {
  OrchestratorMcpFailure,
  OrchestratorMcpEnvironmentTarget,
  ProjectId,
  ProviderDriverKind,
  SkillFileRead,
  SkillPreview,
  SkillSlug,
  SkillsList,
  SkillSearchResult,
  SkillUpdateCheck,
  ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import { SkillFetcher } from "../../../skills/SkillFetcher.ts";
import { SkillStore } from "../../../skills/SkillStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Settings.ServerSettingsService,
    Project.ProjectService,
    ProviderRegistry.ProviderRegistry,
    SkillStore,
    SkillFetcher,
    FileSystem.FileSystem,
    Path.Path,
  ],
};

const Target = {
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
};

const SkillsListTool = Tool.make("oni_skills_list", {
  ...shared,
  description:
    "List the skills agents here get: `onicode` (installed in Onicode's store), `native` (in a provider's folder) or `mcp`. `providers`: who lists each, `delivered` when Onicode hands it over; providers other than Claude, Codex and Antigravity get a skill only inline, when the user types `$name`. `enabled`: the thread's switch; `settingsEnabled`: environment or project.",
  parameters: Schema.Struct(Target),
  success: SkillsList,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SkillReadTool = Tool.make("oni_skill_read", {
  ...shared,
  description: "Read a listed skill's SKILL.md or another of its files, and list its files.",
  parameters: Schema.Struct({
    ...Target,
    name: TrimmedNonEmptyString,
    file: Schema.optional(TrimmedNonEmptyString),
  }),
  success: SkillFileRead,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SkillSearchTool = Tool.make("oni_skill_search", {
  ...shared,
  description: "Search the skills.sh registry. A hit's `source` goes to `oni_skill_install`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    query: TrimmedNonEmptyString,
    limit: Schema.optional(Schema.Number),
  }),
  success: SkillSearchResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SkillInstallTool = Tool.make("oni_skill_install", {
  ...shared,
  description:
    "Install skills into Onicode's store, which hands them to providers as `oni_skills_list` shows. First call with `source` (git URL, `owner/repo`, `owner/repo@skill` or an absolute folder) for a preview and `token`; show it to the user, then call with `confirm: <token>`, optionally `skills` to keep and `rename` (name → folder) for a taken name.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    source: Schema.optional(TrimmedNonEmptyString),
    ref: Schema.optional(TrimmedNonEmptyString),
    confirm: Schema.optional(TrimmedNonEmptyString),
    skills: Schema.optional(Schema.Array(Schema.String)),
    rename: Schema.optional(Schema.Record(Schema.String, SkillSlug)),
  }),
  success: Schema.Struct({
    preview: Schema.optionalKey(SkillPreview),
    installed: Schema.optionalKey(Schema.Array(SkillSlug)),
  }),
}).annotate(Tool.Destructive, false);

const SkillUpdateTool = Tool.make("oni_skill_update", {
  ...shared,
  description:
    "Check an installed skill against its source: a diff and `token` when newer. Show the diff to the user, then call with `apply: <token>`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    slug: SkillSlug,
    apply: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    check: Schema.optionalKey(SkillUpdateCheck),
    applied: Schema.optionalKey(Schema.Boolean),
  }),
});

const SkillDeleteTool = Tool.make("oni_skill_delete", {
  ...shared,
  description:
    "Delete an installed skill. A provider-folder skill can't be deleted; switch it off.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget, slug: SkillSlug }),
  success: Schema.Struct({ deleted: SkillSlug }),
}).annotate(Tool.Destructive, true);

const SkillImportTool = Tool.make("oni_skill_import", {
  ...shared,
  description:
    "Copy a provider-folder skill into Onicode's store, leaving the original. `path` and `driver` come from `oni_skills_list`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    path: TrimmedNonEmptyString,
    driver: ProviderDriverKind,
    slug: Schema.optional(SkillSlug),
  }),
  success: Schema.Struct({ installed: Schema.Array(SkillSlug) }),
}).annotate(Tool.Destructive, false);

const SkillSetEnabledTool = Tool.make("oni_skill_set_enabled", {
  ...shared,
  description:
    "Switch a skill on or off for this environment, or one project with `projectId`. A thread: `oni_thread_configure`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    name: TrimmedNonEmptyString,
    enabled: Schema.Boolean,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({ name: Schema.String, enabled: Schema.Boolean }),
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const SkillsToolkit = Toolkit.make(
  SkillsListTool,
  SkillReadTool,
  SkillSearchTool,
  SkillInstallTool,
  SkillUpdateTool,
  SkillDeleteTool,
  SkillImportTool,
  SkillSetEnabledTool,
);
