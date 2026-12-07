import type { ProjectId } from "@onicode/contracts";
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
      skills: ReadonlyArray<{ readonly name: string; readonly directory: string }>,
    ) => Effect.Effect<void, { readonly message: string }>;
    readonly unregisterPluginSkills: (pluginId: string) => Effect.Effect<void>;
  }
  // @effect-diagnostics-next-line deterministicKeys:off - the skill store's own key.
>()("onicode/skills/SkillStore") {}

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
