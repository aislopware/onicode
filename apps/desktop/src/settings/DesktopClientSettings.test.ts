import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderInstanceId,
  type ClientSettings,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "./DesktopClientSettings.ts";

const clientSettings: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  notificationMode: "notifications-and-sound",
  inAppNotificationsEnabled: true,
  appearanceContrast: 100,
  browserDefaultViewport: { _tag: "preset", width: 1024, height: 600, presetId: "nest-hub" },
  browserDefaultZoomFactor: 1.25,
  browserDefaultAppearance: "dark",
  browserRecordingFrameRate: 60,
  browserLinkTarget: "app",
  sideThreadOpenTarget: "main",
  browserAutoShowFloatingPreview: false,
  browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
  browserDefaultProfileId: "work",
  confirmQuit: "double-click",
  confirmThreadArchive: true,
  confirmThreadDelete: false,
  confirmThreadUnpin: false,
  diffFilesCollapsed: true,
  diffIgnoreWhitespace: true,
  diffLayout: "stacked",
  environmentIdentificationMode: "artwork",
  fontFamilyCode: "",
  fontFamilyComposer: "",
  fontFamilySans: "",
  fontFamilyTerminal: "",
  fontSizeCode: 13,
  fontSizeInterface: 16,
  fontSizePrompt: 14,
  fontSizeTerminal: 12,
  fontSmoothing: true,
  glassOpacity: 80,
  onboardingCompletedAt: null,
  panelAnimationDurationMs: 0,
  proactivePanelsEnabled: true,
  showSkillsInSlashMenu: false,
  persistComposerContextStrip: true,
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {
    "environment-1:/tmp/project-a": "separate",
  },
  sidebarProjectSortOrder: "manual",
  sidebarThreadSortOrder: "created_at",
  boringSidebarEnabled: false,
  boringSidebarMultilineRows: false,
  threadDetailsUsageEnabled: false,
  threadDetailsItems: {},
  threadDetailsOrder: [],
  sidebarRowLayout: {},
  sidebarWorkingShelfEnabled: false,
  loadBalancingEnabled: false,
  loadBalancingWeights: { "environment-1": 75, "environment-2": 0 },
  pullRequestMergeMethodOverrides: {},
  timestampFormat: "24-hour",
  wordWrap: true,
};
function layer(baseDir: string) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ ONICODE_HOME: baseDir }),
      ),
    ),
  );

  return DesktopClientSettings.layer.pipe(
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const withClientSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopClientSettings.DesktopClientSettings>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "oni-desktop-client-settings-test-",
    });
    return yield* effect.pipe(Effect.provide(layer(baseDir)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("DesktopClientSettings", () => {
  it.effect.each([{ label: "permission", reason: "PermissionDenied" }] as const)(
    "preserves saved preferences across $label read failures and retries",
    (failure) =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          const savedSettings = {
            ...clientSettings,
            onboardingCompletedAt: "2026-09-05T12:00:00.000Z",
          };
          yield* settings.set(savedSettings);
          const savedContents = yield* fileSystem.readFileString(environment.clientSettingsPath);
          const cause = PlatformError.systemError({
            _tag: failure.reason,
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: environment.clientSettingsPath,
          });
          let failRead = true;
          const retryableSettings = yield* DesktopClientSettings.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fileSystem,
                readFileString: (path) =>
                  Effect.suspend(() =>
                    failRead ? Effect.fail(cause) : fileSystem.readFileString(path),
                  ),
              }),
            ),
          );

          const error = yield* retryableSettings.get.pipe(Effect.flip);
          assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
          assert.equal(error.operation, "read-file");
          assert.equal(error.path, environment.clientSettingsPath);
          assert.strictEqual(error.cause, cause);
          assert.equal(
            yield* fileSystem.readFileString(environment.clientSettingsPath),
            savedContents,
          );

          failRead = false;
          assert.deepEqual(yield* retryableSettings.get, Option.some(savedSettings));
        }),
      ),
  );

  it.effect("loads legacy wrapped client settings documents", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `{
            "settings": {
              "timestampFormat": "12-hour"
            }
          }\n`,
        );

        const persisted = yield* settings.get;
        assert.isTrue(Option.isSome(persisted));
        if (Option.isSome(persisted)) {
          assert.equal(persisted.value.timestampFormat, "12-hour");
        }
      }),
    ),
  );

  it.effect.each([{ label: "malformed JSON", contents: "{not-json" }])(
    "reports $label without treating the settings file as absent",
    (document) =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(environment.clientSettingsPath, document.contents);

          const error = yield* settings.get.pipe(Effect.flip);
          assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
          assert.equal(error.operation, "decode-document");
          assert.equal(error.path, environment.clientSettingsPath);
          assert.instanceOf(error.cause, Schema.SchemaError);
          assert.equal(
            yield* fileSystem.readFileString(environment.clientSettingsPath),
            document.contents,
          );
        }),
      ),
  );

  it.effect(
    "preserves unmigrated legacy server-owned keys across reads and saves until cleared",
    () =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          const provider = ProviderInstanceId.make("codex_work");
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            environment.clientSettingsPath,
            `${JSON.stringify({
              timestampFormat: "12-hour",
              favorites: [{ provider, model: "gpt-5.6" }],
              providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: [] } },
              githubStarPromptDismissed: true,
            })}\n`,
          );

          const loaded = yield* settings.get;
          assert.isTrue(Option.isSome(loaded));
          if (Option.isSome(loaded)) {
            assert.equal(loaded.value.timestampFormat, "12-hour");
            assert.deepEqual(loaded.value.favorites, [{ provider, model: "gpt-5.6" }]);
            assert.deepEqual(loaded.value.providerModelPreferences, {
              [provider]: { hiddenModels: ["old"], modelOrder: [] },
            });
            assert.equal(loaded.value.githubStarPromptDismissed, true);

            // Re-saving before migration must keep legacy keys intact on disk.
            yield* settings.set({ ...loaded.value, wordWrap: false });
            const reloaded = yield* settings.get;
            assert.isTrue(Option.isSome(reloaded));
            if (Option.isSome(reloaded)) {
              assert.equal(reloaded.value.wordWrap, false);
              assert.deepEqual(reloaded.value.favorites, [{ provider, model: "gpt-5.6" }]);
              assert.deepEqual(reloaded.value.providerModelPreferences, {
                [provider]: { hiddenModels: ["old"], modelOrder: [] },
              });
              assert.equal(reloaded.value.githubStarPromptDismissed, true);
            }
          }

          // Once migration strips legacy keys, saving pure ClientSettings omits them from disk.
          yield* settings.set({ ...clientSettings, wordWrap: false });
          const rawAfterMigration = yield* fileSystem.readFileString(
            environment.clientSettingsPath,
          );
          const parsedAfterMigration = JSON.parse(rawAfterMigration) as Record<string, unknown>;
          assert.equal(Object.hasOwn(parsedAfterMigration, "favorites"), false);
          assert.equal(Object.hasOwn(parsedAfterMigration, "providerModelPreferences"), false);
          assert.equal(Object.hasOwn(parsedAfterMigration, "githubStarPromptDismissed"), false);
        }),
      ),
  );

  it.effect("preserves unknown top-level keys across decode, update, and save", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `${JSON.stringify({
            timestampFormat: "12-hour",
            futureClientFeature: { enabled: true, mode: "compact" },
          })}\n`,
        );

        const loaded = yield* settings.get;
        assert.isTrue(Option.isSome(loaded));
        if (Option.isSome(loaded)) {
          assert.equal(loaded.value.timestampFormat, "12-hour");
          assert.deepEqual(
            (loaded.value as unknown as Record<string, unknown>).futureClientFeature,
            { enabled: true, mode: "compact" },
          );

          yield* settings.set({ ...loaded.value, wordWrap: false });
          const rawSaved = yield* fileSystem.readFileString(environment.clientSettingsPath);
          const parsedSaved = JSON.parse(rawSaved) as Record<string, unknown>;
          assert.equal(parsedSaved.wordWrap, false);
          assert.deepEqual(parsedSaved.futureClientFeature, { enabled: true, mode: "compact" });

          const reloaded = yield* settings.get;
          assert.isTrue(Option.isSome(reloaded));
          if (Option.isSome(reloaded)) {
            assert.equal(reloaded.value.wordWrap, false);
            assert.deepEqual(
              (reloaded.value as unknown as Record<string, unknown>).futureClientFeature,
              { enabled: true, mode: "compact" },
            );
          }
        }
      }),
    ),
  );

  it.effect("merges sibling top-level legacy keys when a wrapped settings document is loaded", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        const provider = ProviderInstanceId.make("codex_work");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `${JSON.stringify({
            settings: {
              timestampFormat: "12-hour",
              favorites: [{ provider, model: "inner-wins" }],
            },
            favorites: [{ provider, model: "outer-ignored" }],
            providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: [] } },
            githubStarPromptDismissed: true,
          })}\n`,
        );

        const loaded = yield* settings.get;
        assert.isTrue(Option.isSome(loaded));
        if (Option.isSome(loaded)) {
          assert.equal(loaded.value.timestampFormat, "12-hour");
          assert.deepEqual(loaded.value.favorites, [{ provider, model: "inner-wins" }]);
          assert.deepEqual(loaded.value.providerModelPreferences, {
            [provider]: { hiddenModels: ["old"], modelOrder: [] },
          });
          assert.equal(loaded.value.githubStarPromptDismissed, true);
        }

        // Invalid non-object wrapped settings must still fail decode instead of becoming defaults.
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `${JSON.stringify({ settings: null, githubStarPromptDismissed: true })}\n`,
        );
        const error = yield* settings.get.pipe(Effect.flip);
        assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
        assert.equal(error.operation, "decode-document");
      }),
    ),
  );
});
