import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettingsService from "../serverSettings.ts";
import { setSkillEnabled } from "./skillSwitches.ts";
import * as SkillStore from "./SkillStore.ts";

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

    // Providers match names exactly, so a switch keeps the name as the skill spells it.
    yield* setSkillEnabled({ name: "my-skill", enabled: false });
    assert.deepStrictEqual((yield* settings.getSettings).disabledSkills, ["My-Skill", "triage"]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        ServerSettingsService.layerTest({ disabledSkills: ["triage"] }),
        Layer.mock(SkillStore.SkillStore)({
          list: Effect.succeed([
            {
              slug: "my-skill",
              name: "My-Skill",
              directory: "/home/user/.claude/skills/My-Skill",
              source: { _tag: "native", driver: ProviderDriverKind.make("claudeAgent"), path: "" },
              installedAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
              contentHash: "native:",
            },
          ]),
        }),
      ),
    ),
  ),
);

// Reads that yield let two switches interleave, as two clients' requests do.
const interleavingSettings = Layer.effect(
  ServerSettingsService.ServerSettingsService,
  Effect.gen(function* () {
    const base = yield* ServerSettingsService.ServerSettingsService;
    return ServerSettingsService.ServerSettingsService.of({
      ...base,
      getSettings: base.getSettings.pipe(Effect.tap(() => Effect.yieldNow)),
    });
  }),
).pipe(Layer.provide(ServerSettingsService.layerTest()));

it.effect("keeps both of two switches flipped at once", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService.ServerSettingsService;
    yield* Effect.all(
      [
        setSkillEnabled({ name: "lint", enabled: false }),
        setSkillEnabled({ name: "review", enabled: false }),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual((yield* settings.getSettings).disabledSkills, ["lint", "review"]);
  }).pipe(Effect.provide(interleavingSettings)),
);
