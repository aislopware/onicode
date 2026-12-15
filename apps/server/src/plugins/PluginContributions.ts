import type { ProjectId, ResolvedMcpServer } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * The part of the skill store plugins use: it lists a plugin's skills and delivers them where a
 * provider has no native plugins, leaving the files to the plugin. The key is the skill store's
 * own, so the store provides it; its failures carry a message.
 */
export class PluginSkillTarget extends Context.Service<
  PluginSkillTarget,
  {
    readonly registerPluginSkills: (
      plugin: { readonly id: string; readonly name: string },
      skills: ReadonlyArray<{
        readonly name: string;
        readonly directory: string;
        readonly isRootSkill?: boolean;
        readonly pluginContentHash?: string;
      }>,
    ) => Effect.Effect<void, { readonly message: string; readonly reason?: string }>;
    readonly unregisterPluginSkills: (pluginId: string) => Effect.Effect<void>;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- the skill store's own key.
>()("onicode/skills/SkillStore") {}

/**
 * Signs out a plugin's HTTP MCP servers when the plugin is uninstalled or its servers change, so
 * stored OAuth grants don't outlive the plugin. The key is `McpClientOAuth`'s own.
 */
export class PluginMcpOAuthTarget extends Context.Service<
  PluginMcpOAuthTarget,
  {
    readonly signOut: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<void, { readonly detail: string }>;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- McpClientOAuth's own key.
>()("onicode/mcp/McpClientOAuth") {}

/**
 * Rules the instructions block adds below everything the user typed, after stripping invisible
 * Unicode. Plugins provide it; the instructions service reads it when present. The key is the
 * instructions service's own, so both name one service.
 */
export class InstructionRuleSource extends Context.Service<
  InstructionRuleSource,
  {
    readonly rules: (input: {
      readonly projectId: ProjectId | null;
    }) => Effect.Effect<ReadonlyArray<{ readonly origin: string; readonly text: string }>>;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- the instructions service's own key.
>()("onicode/instructions/InstructionsService/InstructionRuleSource") {}
