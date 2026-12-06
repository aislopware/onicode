import type { ProjectId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Where a plugin's skills go for providers without native plugins: the skill store, which
 * records them by path and leaves the files to the plugin. The skill store provides it.
 */
export class PluginSkillTarget extends Context.Service<
  PluginSkillTarget,
  {
    readonly registerPluginSkills: (
      plugin: { readonly id: string; readonly name: string },
      skills: ReadonlyArray<{ readonly name: string; readonly directory: string }>,
    ) => Effect.Effect<void>;
    readonly unregisterPluginSkills: (pluginId: string) => Effect.Effect<void>;
  }
>()("onicode/plugins/PluginContributions/PluginSkillTarget") {}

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
  // @effect-diagnostics-next-line deterministicKeys:off - the instructions service's own key.
>()("onicode/instructions/InstructionsService/InstructionRuleSource") {}
