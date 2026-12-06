import { type ProjectId, SkillsError } from "@onicode/contracts";
import { isSkillDisabled } from "@onicode/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettingsService from "../serverSettings.ts";
import { recordSkillAction } from "./skillTelemetry.ts";

// Each switch rewrites the whole list; two at once must not drop one.
const switchLock = Semaphore.makeUnsafe(1);

const writeSkillSwitch = Effect.fnUntraced(
  function* (input: {
    readonly name: string;
    readonly enabled: boolean;
    readonly projectId?: ProjectId | undefined;
  }) {
    const settings = yield* ServerSettingsService.ServerSettingsService;
    const current = yield* settings.getSettings;
    if (input.projectId !== undefined) {
      const own = current.projectSettingsOverrides[input.projectId]?.disabledSkills ?? {};
      const rest = Object.fromEntries(
        Object.entries(own).filter(([name]) => name.toLowerCase() !== input.name.toLowerCase()),
      );
      // Matching the environment is inheriting it, so the project keeps no switch of its own.
      const next =
        isSkillDisabled(current.disabledSkills, input.name) === !input.enabled
          ? rest
          : { ...rest, [input.name]: !input.enabled };
      return yield* settings.updateProjectSettingsOverride(input.projectId, {
        disabledSkills: Object.keys(next).length === 0 ? null : next,
      });
    }
    const others = current.disabledSkills.filter(
      (name) => name.toLowerCase() !== input.name.toLowerCase(),
    );
    return yield* settings.updateSettings({
      disabledSkills: input.enabled ? others : [...others, input.name].toSorted(),
    });
  },
  Effect.mapError(
    (cause) => new SkillsError({ reason: "io", message: "Couldn't save the skill switch.", cause }),
  ),
);

/**
 * Switches a skill on or off for the environment, or for one project. The same settings keys a
 * client's settings patch writes; a thread's own switches stay on the thread.
 */
export const setSkillEnabled = Effect.fn("Skills.setEnabled")(function* (input: {
  readonly name: string;
  readonly enabled: boolean;
  readonly projectId?: ProjectId | undefined;
}) {
  return yield* switchLock
    .withPermit(writeSkillSwitch(input))
    .pipe(recordSkillAction(input.enabled ? "enable" : "disable"));
});
