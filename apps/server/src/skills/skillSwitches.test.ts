import { assert, it } from "@effect/vitest";
import { ProjectId } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as ServerSettingsService from "../serverSettings.ts";
import { setSkillEnabled } from "./skillSwitches.ts";

const projectId = ProjectId.make("project-a");

it.effect("keeps a project switch only while it differs from the environment's", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService.ServerSettingsService;
    const projectSkills = Effect.map(
      settings.getSettings,
      (current) => current.projectSettingsOverrides[projectId]?.disabledSkills,
    );

    yield* setSkillEnabled({ name: "Review", enabled: false });
    assert.deepStrictEqual((yield* settings.getSettings).disabledSkills, ["Review", "triage"]);

    yield* setSkillEnabled({ name: "review", enabled: true, projectId });
    assert.deepStrictEqual(yield* projectSkills, { review: false });
    yield* setSkillEnabled({ name: "deploy", enabled: false, projectId });
    assert.deepStrictEqual(yield* projectSkills, { review: false, deploy: true });

    // Back in line with the environment: the project inherits again.
    yield* setSkillEnabled({ name: "REVIEW", enabled: false, projectId });
    yield* setSkillEnabled({ name: "deploy", enabled: true, projectId });
    assert.isUndefined(yield* projectSkills);

    yield* setSkillEnabled({ name: "review", enabled: true });
    assert.deepStrictEqual((yield* settings.getSettings).disabledSkills, ["triage"]);
  }).pipe(Effect.provide(ServerSettingsService.layerTest({ disabledSkills: ["triage"] }))),
);
