import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SkillFileRead,
  SkillOrigin,
  SkillRow,
  ThreadId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  listAgentTools,
  resolveAgentTools,
  withOnicodeSkills,
  withThreadToolSwitches,
} from "../mcp/resolveAgentTools.ts";
import { EMPTY_PLUGIN_TOOLS, type PluginToolsSnapshot } from "../plugins/PluginMcpServers.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { buildSkillsList, readAnySkill } from "./listSkills.ts";
import { linkedNativeSkills, withStoreSkills } from "./providerSkills.ts";
import { isSkillOff } from "./resolveSkills.ts";
import { readSkillFile } from "./skillTree.ts";
import * as SkillStore from "./SkillStore.ts";

const decodeSkillOrigin = Schema.decodeUnknownSync(SkillOrigin);
const decodeSkillRow = Schema.decodeUnknownSync(SkillRow);
const decodeSkillFileRead = Schema.decodeUnknownSync(SkillFileRead);

const projectId = ProjectId.make("project-matrix");
const claudeId = ProviderInstanceId.make("claudeAgent");
const codexId = ProviderInstanceId.make("codex");

const providerSkill = (
  name: string,
  path: string,
  extra: Partial<ServerProviderSkill> = {},
): ServerProviderSkill => ({
  name,
  path,
  enabled: true,
  scope: "user",
  ...extra,
});

const makeProvider = (
  driver: string,
  enabled: boolean,
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled,
    skills,
  }) as unknown as ServerProvider;

describe("isSkillOff", () => {
  it("matches bare names and plugin:skill entries case-insensitively", () => {
    assert.isTrue(isSkillOff(["Review"], { name: "review" }));
    assert.isTrue(isSkillOff(["Acme:off"], { name: "off", pluginName: "acme" }));
    assert.isFalse(isSkillOff(["Other:off"], { name: "off", pluginName: "Acme" }));
    assert.isTrue(
      isSkillOff(["Acme:native-plugin"], {
        name: "native-plugin",
        qualifiedNames: ["acme:native-plugin"],
      }),
    );
  });
});

describe("unified skill resolution across all four consumers", () => {
  it.effect(
    "agrees on enabled/disabled providers, plugin:skill switches, thread overrides, and read lookup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-resolve-skills-" });

        const writeSkill = Effect.fn("writeFixtureSkill")(function* (dir: string, body: string) {
          yield* fs.makeDirectory(dir, { recursive: true });
          const filePath = path.join(dir, "SKILL.md");
          yield* fs.writeFileString(filePath, body);
          return filePath;
        });

        const deployDir = path.join(root, "store", "deploy");
        const lintDir = path.join(root, "plugins", "acme", "lint");
        const offDir = path.join(root, "plugins", "acme", "off");
        const reviewDir = path.join(root, "claude", "review");
        const providerOffDir = path.join(root, "claude", "provider-off");
        const disabledProviderDir = path.join(root, "codex", "triage");

        yield* writeSkill(deployDir, "# Deploy\nShip the release.\n");
        yield* writeSkill(lintDir, "# Lint\nCheck style.\n");
        yield* writeSkill(offDir, "# Off\nDisabled plugin skill.\n");
        const reviewPath = yield* writeSkill(reviewDir, "# Review\nCode review.\n");
        const providerOffPath = yield* writeSkill(providerOffDir, "# Provider Off\n");
        const disabledProviderPath = yield* writeSkill(disabledProviderDir, "# Triage\n");

        const stored: ReadonlyArray<SkillStore.StoredSkill> = [
          {
            slug: "deploy",
            name: "deploy",
            description: "Ship it.",
            directory: deployDir,
            source: { _tag: "git", url: "https://example.com/acme/skills.git" },
            installedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            contentHash: "hash-deploy",
          },
          {
            slug: "acme-lint",
            name: "lint",
            description: "Plugin lint.",
            directory: lintDir,
            source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
            installedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            contentHash: "hash-lint",
            nativeTo: SkillStore.PLUGIN_SKILL_NATIVE_DRIVERS,
          },
          {
            slug: "acme-off",
            name: "off",
            description: "Disabled plugin skill.",
            directory: offDir,
            source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
            installedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            contentHash: "hash-off",
            nativeTo: SkillStore.PLUGIN_SKILL_NATIVE_DRIVERS,
          },
        ];

        const plugins: PluginToolsSnapshot = {
          ...EMPTY_PLUGIN_TOOLS,
          plugins: [
            {
              id: "acme",
              name: "Acme",
              format: "claude",
              root: path.join(root, "plugins", "acme"),
              viewsRoot: path.join(root, "plugins", "views"),
              dataDir: path.join(root, "plugins", "data", "acme"),
              contentHash: "0".repeat(64),
              files: [],
              mcpFiles: [],
              ruleFiles: [],
              mcpServerNames: [],
              manifestHasMcp: false,
              skills: [
                { name: "lint", dir: "lint" },
                { name: "off", dir: "off" },
              ],
              commands: [],
              hookFormat: null,
              claudeHooks: {},
            },
          ],
        };

        // claude is enabled; codex is disabled so its native `triage` must be excluded everywhere.
        const rawProviders = [
          makeProvider("claudeAgent", true, [
            providerSkill("review", reviewPath),
            providerSkill("provider-off", providerOffPath, { enabled: false }),
          ]),
          makeProvider("codex", false, [providerSkill("triage", disabledProviderPath)]),
        ];
        const decoratedProviders = withStoreSkills(rawProviders, stored);

        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          disabledSkills: ["Acme:off"],
        };

        const storedBySlug = new Map(stored.map((entry) => [entry.slug, entry]));
        const readLayer = Layer.mergeAll(
          ServerSettingsService.layerTest(settings),
          Layer.succeed(ProjectService.ProjectService, {
            create: () => Effect.die("unused"),
            bootstrap: () => Effect.die("unused"),
            update: () => Effect.die("unused"),
            finishClone: () => Effect.die("unused"),
            delete: () => Effect.die("unused"),
            getById: () => Effect.succeedNone,
            getByWorkspaceRoot: () => Effect.succeedNone,
            workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            snapshot: Effect.die("unused"),
            listPage: () => Effect.die("unused"),
            getShell: () => Effect.succeedNone,
            listShells: () => Effect.succeed([]),
            topologyRevision: Effect.succeed(0),
          }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed(decoratedProviders),
            refresh: () => Effect.succeed(decoratedProviders),
            refreshInstance: () => Effect.succeed(decoratedProviders),
            reloadSecretsAndRefresh: () => Effect.succeed(decoratedProviders),
            applySecretAndRefresh: () => Effect.succeed(decoratedProviders),
            prepareUpdate: () => Effect.void,
            refreshAfterUpdate: () => Effect.succeed(decoratedProviders),
            refreshWorkspaceSnapshot: () => Effect.succeed(decoratedProviders),
            pruneMissingSkills: () => Effect.succeed(decoratedProviders),
            runtimeModeLimits: () => Effect.succeed([]),
            invalidateModelCaches: () => Effect.void,
            refreshModelCatalog: Effect.void,
            refreshUsageLimits: () => Effect.void,
            getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
            setProviderMaintenanceActionState: () => Effect.succeed(decoratedProviders),
            streamChanges: Stream.empty,
          }),
          Layer.succeed(SkillStore.SkillStore, {
            list: Effect.succeed(stored),
            get: () => Effect.die("unused"),
            read: (slug, file) =>
              readSkillFile(storedBySlug.get(slug)!.directory, file).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            preview: () => Effect.die("unused"),
            install: () => Effect.die("unused"),
            checkUpdate: () => Effect.die("unused"),
            applyUpdate: () => Effect.die("unused"),
            remove: () => Effect.die("unused"),
            importNative: () => Effect.die("unused"),
            registerPluginSkills: () => Effect.die("unused"),
            unregisterPluginSkills: () => Effect.die("unused"),
            linkNative: () => Effect.die("unused"),
            reloadFromDisk: () => Effect.die("unused"),
            applySyncedSkill: () => Effect.die("unused"),
            removeSyncedSkill: () => Effect.die("unused"),
            exportSyncableSkills: () => Effect.die("unused"),
            subscribeSyncChanges: Effect.die("unused"),
            revision: Effect.succeed(0),
            changes: Stream.empty,
          }),
        );

        const readResult = (name: string, overrides?: ThreadToolOverrides) =>
          readAnySkill({
            projectId,
            ...(overrides === undefined
              ? {}
              : {
                  thread: {
                    id: ThreadId.make("thread-1"),
                    worktreePath: null,
                    toolOverrides: overrides,
                  },
                }),
            name,
          }).pipe(Effect.provide(readLayer), Effect.result);

        // Matrix case 1: default thread (no overrides) — all four consumers agree.
        const list1 = buildSkillsList({
          revision: 1,
          stored,
          providers: decoratedProviders,
          settings,
          projectId,
          overrides: undefined,
          cwd: undefined,
        });
        const agent1 = listAgentTools({
          settings,
          projectId,
          overrides: undefined,
          providers: decoratedProviders,
          plugins,
          stored,
        });
        const sessionTools1 = withOnicodeSkills(
          resolveAgentTools(settings, projectId, undefined, plugins),
          stored,
          linkedNativeSkills(decoratedProviders),
        );

        // Disabled provider `codex` (`triage`) and provider-off skill are excluded across all consumers.
        assert.deepStrictEqual(
          list1.skills.map((row) => [row.name, row.settingsEnabled, row.enabled]),
          [
            ["deploy", true, true],
            ["lint", true, true],
            ["off", false, false],
            ["review", true, true],
          ],
        );
        assert.deepStrictEqual(
          agent1.skills.map((row) => [row.name, row.providers, row.settingsEnabled, row.enabled]),
          [
            ["deploy", [claudeId], true, true],
            ["lint", [claudeId], true, true],
            ["off", [claudeId], false, false],
            ["review", [claudeId], true, true],
          ],
        );
        assert.deepStrictEqual(
          sessionTools1.onicodeSkills?.map((entry) => entry.name),
          ["deploy", "lint", "review"],
        );

        // Verify strict SkillOrigin wire compat alongside optional originLabel/originDetail.
        for (const row of list1.skills) {
          decodeSkillRow(row);
          decodeSkillOrigin(row.origin);
        }
        const offRow = list1.skills.find((row) => row.name === "off")!;
        assert.strictEqual(offRow.origin, "onicode");
        assert.strictEqual(offRow.originLabel, "Acme");
        assert.strictEqual(offRow.originDetail, "acme");

        // Consumer 4 (`readAnySkill`) agrees: readable for active origins, not-found for disabled provider / provider-off.
        const deployRead = yield* readResult("deploy");
        assert.isTrue(Result.isSuccess(deployRead));
        if (Result.isSuccess(deployRead)) {
          decodeSkillFileRead(deployRead.success.file);
          assert.strictEqual(deployRead.success.file.origin, "onicode");
          assert.strictEqual(deployRead.success.file.originLabel, "git");
        }
        const offRead = yield* readResult("Acme:off");
        assert.isTrue(Result.isSuccess(offRead));
        if (Result.isSuccess(offRead)) {
          decodeSkillFileRead(offRead.success.file);
          assert.strictEqual(offRead.success.file.origin, "onicode");
          assert.strictEqual(offRead.success.file.originLabel, "Acme");
          assert.strictEqual(offRead.success.file.originDetail, "acme");
        }
        const offBareRead = yield* readResult("off");
        assert.isTrue(Result.isSuccess(offBareRead));
        if (Result.isSuccess(offBareRead)) {
          assert.strictEqual(offBareRead.success.file.originLabel, "Acme");
        }
        const reviewRead = yield* readResult("review");
        assert.isTrue(Result.isSuccess(reviewRead));
        if (Result.isSuccess(reviewRead)) {
          decodeSkillFileRead(reviewRead.success.file);
          assert.strictEqual(reviewRead.success.file.origin, "native");
          assert.strictEqual(reviewRead.success.file.originLabel, "claudeAgent");
        }
        const disabledProviderRead = yield* readResult("triage");
        assert.isTrue(Result.isFailure(disabledProviderRead));
        if (Result.isFailure(disabledProviderRead)) {
          assert.strictEqual(disabledProviderRead.failure._tag, "SkillsError");
          if (disabledProviderRead.failure._tag === "SkillsError") {
            assert.strictEqual(disabledProviderRead.failure.reason, "not-found");
          }
        }
        const providerOffRead = yield* readResult("provider-off");
        assert.isTrue(Result.isFailure(providerOffRead));
        if (Result.isFailure(providerOffRead)) {
          assert.strictEqual(providerOffRead.failure._tag, "SkillsError");
          if (providerOffRead.failure._tag === "SkillsError") {
            assert.strictEqual(providerOffRead.failure.reason, "not-found");
          }
        }

        // Matrix case 2: existing thread overrides stay listed & toggleable even for disabled providers / qualified keys.
        const overrides: ThreadToolOverrides = {
          skills: { triage: false, "Acme:off": true },
        };
        const list2 = buildSkillsList({
          revision: 2,
          stored,
          providers: decoratedProviders,
          settings,
          projectId,
          overrides,
          cwd: undefined,
        });
        const agent2 = listAgentTools({
          settings,
          projectId,
          overrides,
          providers: decoratedProviders,
          plugins,
          stored,
        });
        const sessionTools2 = withOnicodeSkills(
          resolveAgentTools(settings, projectId, overrides, plugins),
          stored,
          linkedNativeSkills(decoratedProviders),
        );

        // `Acme:off` override re-enables `off` across buildSkillsList, listAgentTools, and withOnicodeSkills.
        assert.strictEqual(list2.skills.find((row) => row.name === "off")?.enabled, true);
        assert.strictEqual(agent2.skills.find((row) => row.name === "off")?.enabled, true);
        assert.deepStrictEqual(
          sessionTools2.onicodeSkills?.map((entry) => entry.name),
          ["deploy", "lint", "off", "review"],
        );

        // Both `triage` (disabled provider) and `Acme:off` stay listed in `listAgentTools` so `withThreadToolSwitches` can clear them.
        assert.deepStrictEqual(
          agent2.skills.find((row) => row.name === "triage"),
          { name: "triage", providers: [], settingsEnabled: true, enabled: false },
        );
        assert.deepStrictEqual(
          agent2.skills.find((row) => row.name === "Acme:off"),
          { name: "Acme:off", providers: [], settingsEnabled: false, enabled: true },
        );
        const cleared = withThreadToolSwitches(agent2, overrides, {
          skills: { triage: true, "Acme:off": false },
        });
        assert.deepStrictEqual(cleared, { overrides: {} });

        // Matrix case 3: re-enabling a plugin skill by bare name (`off: true`) clears `Acme:off` across all consumers.
        const bareOverride: ThreadToolOverrides = { skills: { off: true } };
        const list3 = buildSkillsList({
          revision: 3,
          stored,
          providers: decoratedProviders,
          settings,
          projectId,
          overrides: bareOverride,
          cwd: undefined,
        });
        const agent3 = listAgentTools({
          settings,
          projectId,
          overrides: bareOverride,
          providers: decoratedProviders,
          plugins,
          stored,
        });
        const sessionTools3 = withOnicodeSkills(
          resolveAgentTools(settings, projectId, bareOverride, plugins),
          stored,
          linkedNativeSkills(decoratedProviders),
        );
        assert.strictEqual(list3.skills.find((row) => row.name === "off")?.enabled, true);
        assert.strictEqual(agent3.skills.find((row) => row.name === "off")?.enabled, true);
        assert.deepStrictEqual(
          sessionTools3.onicodeSkills?.map((entry) => entry.name),
          ["deploy", "lint", "off", "review"],
        );
        // `codex` was disabled, so `codexId` never appears in any provider list.
        assert.isFalse(agent1.skills.some((row) => row.providers.includes(codexId)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
