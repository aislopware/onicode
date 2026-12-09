import { type ProjectId, SkillsError } from "@onicode/contracts";
import { isSkillDisabled } from "@onicode/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { SkillStore } from "./SkillStore.ts";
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
    const updated = yield* settings.updateSettings({
      disabledSkills: input.enabled ? others : [...others, input.name].toSorted(),
    });
    const profileSyncOpt = yield* Effect.serviceOption(ProfileSyncService.ProfileSyncService);
    if (Option.isSome(profileSyncOpt)) {
      yield* profileSyncOpt.value
        .publishLocalSettingsChange({
          userSettings: updated,
          explicitlyChangedKeys: new Set(["disabledSkills"]),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to publish disabledSkills switch to profile sync", { error }),
          ),
        );
    }
    return updated;
  },
  Effect.mapError(
    (cause) => new SkillsError({ reason: "io", message: "Couldn't save the skill switch.", cause }),
  ),
);

/**
 * The name as the store or a provider spells it. Onicode matches switches in any case, but the
 * providers it hands them to (skill overrides, `skills.config`, `exclude`, deny rules) don't.
 */
const canonicalSkillName = Effect.fnUntraced(function* (name: string) {
  const store = yield* Effect.serviceOption(SkillStore);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const known = [
    ...(Option.isSome(store) ? (yield* store.value.list).map((skill) => skill.name) : []),
    ...(Option.isSome(registry)
      ? (yield* registry.value.getProviders).flatMap((provider) =>
          [
            ...provider.skills,
            ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
          ].map((skill) => skill.name),
        )
      : []),
  ];
  if (known.includes(name)) return name;
  const lowered = name.toLowerCase();
  return known.find((entry) => entry.toLowerCase() === lowered) ?? name;
});

/**
 * Switches a skill on or off for the environment, or for one project. The same settings keys a
 * client's settings patch writes; a thread's own switches stay on the thread.
 */
export const setSkillEnabled = Effect.fn("Skills.setEnabled")(function* (input: {
  readonly name: string;
  readonly enabled: boolean;
  readonly projectId?: ProjectId | undefined;
}) {
  const name = yield* canonicalSkillName(input.name);
  return yield* switchLock
    .withPermit(writeSkillSwitch({ ...input, name }))
    .pipe(recordSkillAction(input.enabled ? "enable" : "disable"));
});
