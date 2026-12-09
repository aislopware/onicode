import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PluginId, type PluginSummary, SecretProviderId } from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Plugins from "../persistence/Plugins.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { PluginMcpOAuthTarget, PluginSkillTarget } from "./PluginContributions.ts";
import * as PluginService from "./PluginService.ts";

const KIT = PluginId.make("kit");

const writeTree = Effect.fn("writeTree")(function* (
  root: string,
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, relative);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  }
});

const KIT_FILES: Readonly<Record<string, string>> = {
  ".claude-plugin/plugin.json": JSON.stringify({
    name: "kit",
    version: "1.0.0",
    userConfig: {
      token: { type: "string", sensitive: true, required: true },
      limit: { type: "number" },
    },
    mcpServers: "./.mcp.json",
  }),
  ".mcp.json": JSON.stringify({
    mcpServers: { files: { command: "node", env: { TOKEN: "${user_config.token}" } } },
  }),
  "skills/review/SKILL.md": "---\nname: review\n---\nReview.",
};

/** A store over a fresh state folder, with `home` as the user's home and no provider env. */
const withStore = <A, E, R>(
  home: string,
  base: string,
  body: (input: {
    readonly plugins: PluginService.PluginService["Service"];
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly skills: Ref.Ref<ReadonlyArray<string>>;
    readonly signedOutMcp: Ref.Ref<ReadonlyArray<string>>;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
  options: { readonly failSkills?: boolean } = {},
) =>
  Effect.gen(function* () {
    const skills = yield* Ref.make<ReadonlyArray<string>>([]);
    const signedOutMcp = yield* Ref.make<ReadonlyArray<string>>([]);
    const skillTarget = Layer.succeed(
      PluginSkillTarget,
      PluginSkillTarget.of({
        registerPluginSkills: (plugin, entries) =>
          options.failSkills === true
            ? Effect.fail({ message: "skill store unavailable" })
            : Ref.update(skills, (log) => [
                ...log,
                `register ${plugin.id}: ${entries.map((entry) => entry.name).join(",")}`,
              ]),
        unregisterPluginSkills: (id) => Ref.update(skills, (log) => [...log, `unregister ${id}`]),
      }),
    );
    const oauthTarget = Layer.succeed(
      PluginMcpOAuthTarget,
      PluginMcpOAuthTarget.of({
        signOut: (server) =>
          Ref.update(signedOutMcp, (log) => [
            ...log,
            `${server.name}:${server.transport.type === "http" ? server.transport.url : ""}`,
          ]),
      }),
    );
    const layer = PluginService.layer.pipe(
      Layer.provideMerge(Plugins.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(skillTarget),
      Layer.provideMerge(oauthTarget),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), base)),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provideMerge(SecureRandom.layerWebCrypto),
    );
    return yield* Effect.gen(function* () {
      const plugins = yield* PluginService.PluginService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return yield* body({ plugins, secrets, skills, signedOutMcp, stateDir });
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );

/** `action outcome [stage errorCode]` for each plugins.action count. */
const pluginMetrics = () => {
  const counts: Array<string> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, _value, { attributes }) => {
      if (name !== "plugins.action") return;
      const { action, outcome, source, stage, errorCode } = attributes;
      counts.push([action, outcome, source, stage, errorCode].filter(Boolean).join(" "));
    },
    distribution: () => {},
  };
  return { sink, counts };
};

const tempDirs = Effect.fn("tempDirs")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "oni-plugins-" }));
  return {
    fs,
    path,
    home: path.join(root, "home"),
    base: path.join(root, "onicode"),
    source: path.join(root, "source"),
  };
});

it.layer(NodeServices.layer)("PluginService", (it) => {
  describe("local plugins", () => {
    it.effect("installs when the skill store refuses its skills", () =>
      Effect.gen(function* () {
        const metrics = pluginMetrics();
        const { home, base, source } = yield* tempDirs();
        yield* writeTree(source, KIT_FILES);
        yield* withStore(
          home,
          base,
          ({ plugins }) =>
            Effect.gen(function* () {
              const inspection = yield* plugins.inspect({ type: "local", path: source });
              const summary = yield* plugins.install({
                stagingId: inspection.stagingId,
                userConfig: { token: "abc" },
              });
              assert.isTrue(summary.enabled);
              assert.deepStrictEqual(summary.surfaces.skills, ["review"]);
            }),
          { failSkills: true },
        ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
        assert.deepStrictEqual(metrics.counts, ["inspect ok local", "install ok local"]);
      }),
    );

    it.effect(
      "installs with consent data, serves its server and skills, and uninstalls cleanly",
      () =>
        Effect.gen(function* () {
          const { fs, path, home, base, source } = yield* tempDirs();
          yield* writeTree(source, KIT_FILES);
          yield* withStore(home, base, ({ plugins, secrets, skills, stateDir }) =>
            Effect.gen(function* () {
              const inspection = yield* plugins.inspect({ type: "local", path: source });
              assert.strictEqual(inspection.id, KIT);
              assert.deepStrictEqual(inspection.executables, ["MCP server files: node"]);
              assert.strictEqual(inspection.update, undefined);

              const missing = yield* Effect.flip(
                plugins.install({ stagingId: inspection.stagingId, userConfig: { nope: "x" } }),
              );
              assert.strictEqual(missing.reason, "invalid_config");
              // JSON keeps no Infinity: saved, it would fail the next start.
              const infinite = yield* Effect.flip(
                plugins.install({
                  stagingId: inspection.stagingId,
                  userConfig: { token: "abc", limit: "Infinity" },
                }),
              );
              assert.strictEqual(infinite.reason, "invalid_config");
              const summary = yield* plugins.install({
                stagingId: inspection.stagingId,
                userConfig: { token: "abc" },
              });
              assert.deepStrictEqual(summary.userConfig, { token: { stored: true } });
              assert.deepStrictEqual(summary.missingConfig, []);
              assert.deepStrictEqual(summary.mcpServerNames, ["plugin_kit_files"]);

              const tools = yield* plugins.sessionTools;
              const transport = tools.servers.plugin_kit_files?.transport;
              assert.strictEqual(transport?.type, "stdio");
              assert.deepInclude(transport?.type === "stdio" ? transport.env : [], {
                name: "TOKEN",
                value: "abc",
                sensitive: true,
              });
              // The manifest's path to its MCP file goes from the provider's copy with the file.
              assert.deepStrictEqual(
                tools.plugins.map((plugin) => [
                  plugin.id,
                  plugin.mcpFiles,
                  plugin.manifestHasMcp,
                  plugin.skills.length,
                ]),
                [["kit", [".mcp.json"], true, 1]],
              );
              assert.isTrue(yield* fs.exists(tools.plugins[0]!.root));
              assert.deepStrictEqual(yield* Ref.get(skills), ["register kit: review"]);

              const again = yield* plugins.inspect({ type: "local", path: source });
              assert.strictEqual(again.update?.changed, false);
              const exists = yield* Effect.flip(
                plugins.install({ stagingId: again.stagingId, userConfig: {} }),
              );
              assert.strictEqual(exists.reason, "exists");

              yield* plugins.setEnabled({ id: KIT, enabled: false });
              assert.deepStrictEqual((yield* plugins.sessionTools).plugins, []);
              yield* plugins.setEnabled({ id: KIT, enabled: true });

              yield* plugins.uninstall(KIT);
              assert.deepStrictEqual((yield* plugins.list).plugins, []);
              assert.isFalse(yield* fs.exists(path.join(stateDir, "plugins", "installed", "kit")));
              assert.isFalse(yield* fs.exists(path.join(stateDir, "plugins", "data", "kit")));
              const secretName = `plugin-kit-config-${Buffer.from("token").toString("hex")}`;
              assert.isTrue(Option.isNone(yield* secrets.get(secretName)));
              assert.deepStrictEqual(yield* Ref.get(skills), [
                "register kit: review",
                "unregister kit",
                "register kit: review",
                "unregister kit",
              ]);
            }),
          );
        }),
    );

    it.effect("reviews an update by what changed and keeps the plugin's settings", () =>
      Effect.gen(function* () {
        const { fs, home, base, source } = yield* tempDirs();
        yield* writeTree(source, KIT_FILES);
        yield* withStore(home, base, ({ plugins }) =>
          Effect.gen(function* () {
            const first = yield* plugins.inspect({ type: "local", path: source });
            yield* plugins.install({ stagingId: first.stagingId, userConfig: { token: "abc" } });
            const before = (yield* plugins.sessionTools).plugins[0]!.root;

            yield* writeTree(source, {
              "skills/review/SKILL.md": "---\nname: review\n---\nReview harder.",
              "hooks/hooks.json": JSON.stringify({
                hooks: { Stop: [{ hooks: [{ type: "command", command: "notify.sh" }] }] },
              }),
            });
            const review = yield* plugins.checkUpdate(KIT);
            assert.deepStrictEqual(review.update, {
              fromVersion: "1.0.0",
              added: ["hooks/hooks.json"],
              removed: [],
              modified: ["skills/review/SKILL.md"],
              executablesAdded: ["hook Stop: notify.sh"],
              surfacesChanged: ["hooks"],
              changed: true,
            });
            const updated = yield* plugins.applyUpdate({ id: KIT, stagingId: review.stagingId });
            assert.deepStrictEqual(updated.userConfig, { token: { stored: true } });
            assert.deepStrictEqual(updated.surfaces.hooks, { format: "claude", events: ["Stop"] });
            assert.notStrictEqual((yield* plugins.sessionTools).plugins[0]!.root, before);
            // The older copy goes once the update is in.
            assert.isFalse(yield* fs.exists(before));
          }),
        );
      }),
    );

    it.effect(
      "signs out a plugin's HTTP MCP servers when reconfigured, updated away, or uninstalled",
      () =>
        Effect.gen(function* () {
          const { home, base, source } = yield* tempDirs();
          const slackId = PluginId.make("slack");
          yield* writeTree(source, {
            ".claude-plugin/plugin.json": JSON.stringify({
              name: "slack",
              version: "1.0.0",
              mcpServers: "./.mcp.json",
              userConfig: {
                endpoint: { title: "Endpoint", default: "https://mcp.slack.com/mcp" },
              },
            }),
            ".mcp.json": JSON.stringify({
              mcpServers: {
                slack: {
                  url: "${user_config.endpoint}",
                  oauth: { clientId: "cid-1", callbackPort: 3118 },
                },
              },
            }),
          });
          yield* withStore(home, base, ({ plugins, signedOutMcp }) =>
            Effect.gen(function* () {
              const first = yield* plugins.inspect({ type: "local", path: source });
              yield* plugins.install({ stagingId: first.stagingId, userConfig: {} });

              // Changing userConfig to a different URL signs out the previous OAuth grant.
              yield* plugins.setConfig({
                id: slackId,
                userConfig: { endpoint: "https://mcp.slack.com/v1/mcp" },
              });
              assert.deepStrictEqual(yield* Ref.get(signedOutMcp), [
                "plugin_slack_slack:https://mcp.slack.com/mcp",
              ]);

              // Updating to a new URL signs out the old HTTP server's OAuth grant.
              yield* writeTree(source, {
                ".mcp.json": JSON.stringify({
                  mcpServers: {
                    slack: {
                      url: "https://mcp.slack.com/v2/mcp",
                      oauth: { clientId: "cid-1", callbackPort: 3118 },
                    },
                  },
                }),
              });
              const review = yield* plugins.checkUpdate(slackId);
              yield* plugins.applyUpdate({ id: slackId, stagingId: review.stagingId });
              assert.deepStrictEqual(yield* Ref.get(signedOutMcp), [
                "plugin_slack_slack:https://mcp.slack.com/mcp",
                "plugin_slack_slack:https://mcp.slack.com/v1/mcp",
              ]);

              // Uninstalling signs out the active HTTP server's OAuth grant too.
              yield* plugins.uninstall(slackId);
              assert.deepStrictEqual(yield* Ref.get(signedOutMcp), [
                "plugin_slack_slack:https://mcp.slack.com/mcp",
                "plugin_slack_slack:https://mcp.slack.com/v1/mcp",
                "plugin_slack_slack:https://mcp.slack.com/v2/mcp",
              ]);
            }),
          );
        }),
    );

    it.effect("leaves nothing behind when an install fails part way", () =>
      Effect.gen(function* () {
        const metrics = pluginMetrics();
        const { fs, path, home, base, source } = yield* tempDirs();
        yield* writeTree(source, KIT_FILES);
        yield* withStore(home, base, ({ plugins, stateDir }) =>
          Effect.gen(function* () {
            const inspection = yield* plugins.inspect({ type: "local", path: source });
            // A file where the plugin's data folder goes makes the install fail after the copy.
            yield* fs.writeFileString(path.join(stateDir, "plugins", "data", "kit"), "");
            const error = yield* Effect.flip(
              plugins.install({ stagingId: inspection.stagingId, userConfig: { token: "abc" } }),
            );
            assert.strictEqual(error.reason, "storage");
            assert.deepStrictEqual((yield* plugins.list).plugins, []);
            assert.deepStrictEqual(
              yield* fs.readDirectory(path.join(stateDir, "plugins", "installed", "kit")),
              [],
            );
            // The review's files went into the failed copy: it asks for a fresh review.
            const again = yield* Effect.flip(
              plugins.install({ stagingId: inspection.stagingId, userConfig: { token: "abc" } }),
            );
            assert.strictEqual(again.reason, "staging_expired");
          }),
        ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
        assert.deepStrictEqual(metrics.counts, [
          "inspect ok local",
          "install failed write storage",
          "install failed staging staging_expired",
        ]);
      }),
    );

    it.effect("expires a review after an hour, and counts reviews closed without installing", () =>
      Effect.gen(function* () {
        const metrics = pluginMetrics();
        const { home, base, source } = yield* tempDirs();
        yield* writeTree(source, KIT_FILES);
        yield* withStore(home, base, ({ plugins }) =>
          Effect.gen(function* () {
            const declined = yield* plugins.inspect({ type: "local", path: source });
            yield* plugins.discardStaging(declined.stagingId);
            const abandoned = yield* plugins.inspect({ type: "local", path: source });
            yield* plugins.discardStaging(abandoned.stagingId, "abandoned");
            const unanswered = yield* plugins.inspect({ type: "local", path: source });
            yield* plugins.discardStaging(unanswered.stagingId, "expired");
            const inspection = yield* plugins.inspect({ type: "local", path: source });
            yield* TestClock.adjust(PluginService.PLUGIN_STAGING_TTL_MS + 1);
            const error = yield* Effect.flip(
              plugins.install({ stagingId: inspection.stagingId, userConfig: {} }),
            );
            assert.strictEqual(error.reason, "staging_expired");
          }),
        ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
        assert.deepStrictEqual(metrics.counts, [
          "inspect ok local",
          "install declined local",
          "inspect ok local",
          "inspect ok local",
          "install expired local",
          "inspect ok local",
          "install expired local",
          "install failed staging staging_expired",
        ]);
      }),
    );
  });

  describe("provider installs", () => {
    const claudeInstall = Effect.fn("claudeInstall")(function* (
      home: string,
      installs: ReadonlyArray<readonly [id: string, dir: string]>,
      enabled: Readonly<Record<string, boolean>>,
    ) {
      const path = yield* Path.Path;
      for (const [id, dir] of installs) {
        // A `strict: false` marketplace plugin ships no manifest; its marketplace entry is one.
        yield* writeTree(
          dir,
          id.startsWith("lsp@")
            ? { "README.md": "lsp" }
            : {
                ".claude-plugin/plugin.json": JSON.stringify({ name: id.split("@")[0] }),
                "skills/a/SKILL.md": "a",
              },
        );
      }
      yield* writeTree(path.join(home, ".claude"), {
        "plugins/installed_plugins.json": JSON.stringify({
          version: 2,
          plugins: Object.fromEntries(
            installs.map(([id, dir]) => [id, [{ scope: "user", installPath: dir }]]),
          ),
        }),
        "settings.json": JSON.stringify({ enabledPlugins: enabled }),
        "plugins/marketplaces/market/.claude-plugin/marketplace.json": JSON.stringify({
          name: "market",
          plugins: [
            {
              name: "lsp",
              source: "./plugins/lsp",
              strict: false,
              category: "development",
              lspServers: { rust: { command: "rust-analyzer" } },
            },
          ],
        }),
      });
    });

    it.effect("imports each once, keeps the provider's on/off, and turns the native copy off", () =>
      Effect.gen(function* () {
        const { fs, path, home, base } = yield* tempDirs();
        yield* claudeInstall(
          home,
          [
            ["kit@market", path.join(home, "cache/market/kit")],
            ["kit@other", path.join(home, "cache/other/kit")],
            // Another name for the same id is a duplicate too.
            ["kit_@market", path.join(home, "cache/market/kit_")],
            ["lsp@market", path.join(home, "cache/market/lsp")],
            ["quiet@market", path.join(home, "cache/market/quiet")],
            ["zz@market", path.join(home, "cache/market/zz")],
          ],
          { "kit@market": true, "lsp@market": true, "quiet@market": false, "zz@market": true },
        );
        // A link out of the plugin makes its import fail.
        yield* writeTree(home, { "outside.txt": "x" });
        yield* fs.symlink(
          path.join(home, "outside.txt"),
          path.join(home, "cache/market/zz/escape.txt"),
        );
        yield* withStore(home, base, ({ plugins }) =>
          Effect.gen(function* () {
            const list = yield* plugins.rescanNative;
            assert.deepStrictEqual(
              list.plugins.map((plugin) => [plugin.id, plugin.enabled, plugin.source.type]),
              [
                ["kit", true, "native"],
                ["lsp", true, "native"],
                ["quiet", false, "native"],
              ],
            );
            assert.deepStrictEqual(
              list.plugins.find((plugin) => plugin.id === "lsp")?.surfaces.lspServers,
              ["rust"],
            );
            assert.deepStrictEqual(
              list.native?.map((entry) => [entry.nativeId, entry.state]),
              [
                ["kit@market", "imported"],
                ["kit@other", "duplicate"],
                ["kit_@market", "duplicate"],
                ["lsp@market", "imported"],
                ["quiet@market", "imported"],
                ["zz@market", "failed"],
              ],
            );
            // One Onicode could not take over stays on in the provider.
            assert.deepStrictEqual((yield* plugins.sessionTools).nativePluginsOff, {
              claude: ["kit@market", "kit@other", "kit_@market", "lsp@market", "quiet@market"],
              codex: [],
            });
          }),
        );
      }),
    );

    it.effect("remembers an uninstall across scans until the user imports it again", () =>
      Effect.gen(function* () {
        const { path, home, base } = yield* tempDirs();
        yield* claudeInstall(home, [["kit@market", path.join(home, "cache/market/kit")]], {
          "kit@market": true,
        });
        yield* withStore(home, base, ({ plugins }) =>
          Effect.gen(function* () {
            yield* plugins.rescanNative;
            yield* plugins.uninstall(KIT);
            const after = yield* plugins.rescanNative;
            assert.deepStrictEqual(after.plugins, []);
            assert.deepStrictEqual(
              after.native?.map((entry) => entry.state),
              ["dismissed"],
            );
            const back = yield* plugins.importNative("kit@market");
            assert.strictEqual(back.id, KIT);
            assert.deepStrictEqual(
              (yield* plugins.list).native?.map((entry) => entry.state),
              ["imported"],
            );
          }),
        );
      }),
    );

    it.effect("shows a copy whose provider install moved or is gone, until a reviewed update", () =>
      Effect.gen(function* () {
        const { path, home, base } = yield* tempDirs();
        const kitAt = (version: string) => path.join(home, "cache/market/kit", version);
        yield* claudeInstall(
          home,
          [
            ["kit@market", kitAt("1.0.0")],
            ["quiet@market", path.join(home, "cache/market/quiet/1.0.0")],
          ],
          { "kit@market": true, "quiet@market": true },
        );
        const agyNotes = (version: string) =>
          writeTree(path.join(home, ".gemini/config/plugins/notes"), {
            "plugin.json": JSON.stringify({ name: "notes", version }),
            "skills/n/SKILL.md": "n",
          });
        yield* agyNotes("1.0.0");
        yield* withStore(home, base, ({ plugins }) =>
          Effect.gen(function* () {
            const changes = (list: { readonly plugins: ReadonlyArray<PluginSummary> }) =>
              list.plugins.map((plugin): [string, string | undefined] => [
                plugin.id,
                plugin.nativeChange,
              ]);
            assert.deepStrictEqual(changes(yield* plugins.rescanNative), [
              ["kit", undefined],
              ["notes", undefined],
              ["quiet", undefined],
            ]);

            // Claude moves kit to a new version's folder and uninstalls quiet; Antigravity
            // updates notes in place.
            yield* claudeInstall(home, [["kit@market", kitAt("1.1.0")]], { "kit@market": true });
            yield* agyNotes("1.1.0");
            assert.deepStrictEqual(changes(yield* plugins.rescanNative), [
              ["kit", "updated"],
              ["notes", "updated"],
              ["quiet", "removed"],
            ]);
            assert.strictEqual((yield* plugins.get(KIT)).nativeChange, "updated");

            const review = yield* plugins.checkUpdate(KIT);
            const updated = yield* plugins.applyUpdate({ id: KIT, stagingId: review.stagingId });
            assert.deepStrictEqual(
              updated.source.type === "native" ? updated.source.path : undefined,
              kitAt("1.1.0"),
            );
            const notes = PluginId.make("notes");
            const notesReview = yield* plugins.checkUpdate(notes);
            yield* plugins.applyUpdate({ id: notes, stagingId: notesReview.stagingId });
            assert.deepStrictEqual(changes(yield* plugins.list), [
              ["kit", undefined],
              ["notes", undefined],
              ["quiet", "removed"],
            ]);
            // An update reviewed with no rescan before it leaves no change behind either.
            yield* claudeInstall(home, [["kit@market", kitAt("1.2.0")]], { "kit@market": true });
            const direct = yield* plugins.checkUpdate(KIT);
            yield* plugins.applyUpdate({ id: KIT, stagingId: direct.stagingId });
            assert.strictEqual((yield* plugins.get(KIT)).nativeChange, undefined);
          }),
        );
      }),
    );
  });

  describe("SecretReference and Profile Sync hooks", () => {
    it.effect(
      "stores/resolves SecretReference userConfig, redacts for older clients, and clears removed providers",
      () =>
        Effect.gen(function* () {
          const { home, base, source } = yield* tempDirs();
          yield* writeTree(source, {
            ...KIT_FILES,
            ".claude-plugin/plugin.json": JSON.stringify({
              name: "kit",
              version: "1.0.0",
              userConfig: {
                token: { type: "string", sensitive: true, required: true },
                localDir: { type: "directory" },
                limit: { type: "number" },
              },
              mcpServers: "./.mcp.json",
            }),
          });
          const secretRef = {
            provider: SecretProviderId.make("vault-1"),
            reference: "bw://item-1/password",
          };
          const resolverLayer = Layer.succeed(
            SecretResolver.SecretResolver,
            SecretResolver.SecretResolver.of({
              read: (refs) =>
                Effect.succeed(
                  refs.map((ref) =>
                    ref.reference === "bw://item-1/password" ? "resolved-secret-42" : undefined,
                  ),
                ),
              label: () => Effect.succeed("Bitwarden"),
              invalidate: () => Effect.void,
            }),
          );
          yield* withStore(home, base, ({ plugins }) =>
            Effect.gen(function* () {
              const inspection = yield* plugins.inspect({ type: "local", path: source });
              const installed = yield* plugins.install({
                stagingId: inspection.stagingId,
                userConfig: {
                  token: { stored: true, secret: secretRef },
                  localDir: "/Users/dev/local-only",
                  limit: 7,
                },
              });
              assert.deepStrictEqual(installed.userConfig.token, {
                stored: true,
                secret: secretRef,
              });
              // Redaction strips `secret` for clients without PLUGIN_SECRET_REFERENCES_CAPABILITY.
              const redacted = PluginService.redactPluginSummaryForClient(installed, false);
              assert.deepStrictEqual(redacted.userConfig.token, { stored: true });

              // Old client echoing `{ stored: true }` keeps the SecretReference intact.
              const echoed = yield* plugins.setConfig({
                id: KIT,
                userConfig: { token: { stored: true }, limit: 9 },
              });
              assert.deepStrictEqual(echoed.userConfig.token, { stored: true, secret: secretRef });

              // Materialization resolves SecretReference via SecretResolver.
              const tools = yield* plugins.sessionTools.pipe(Effect.provide(resolverLayer));
              const transport = tools.servers.plugin_kit_files?.transport;
              assert.deepInclude(transport?.type === "stdio" ? transport.env : [], {
                name: "TOKEN",
                value: "resolved-secret-42",
                sensitive: true,
              });

              // Export excludes Class C `directory` field and enforces bundle cap.
              const exported = yield* plugins.exportSyncablePlugin(KIT);
              assert.strictEqual(exported.status, "ok");
              if (exported.status === "ok") {
                assert.deepStrictEqual(exported.shareableConfig, { limit: 9 });
                assert.deepStrictEqual(exported.localOnlyConfigKeys, ["localDir"]);
                assert.deepStrictEqual(exported.secretReferences, { token: secretRef });
              }
              const capped = yield* plugins.exportSyncablePlugin(KIT, { maxBundleBytes: 10 });
              assert.strictEqual(capped.status, "too_large");

              // Removing secret provider clears references cleanly.
              const clearedCount = yield* plugins.clearRemovedSecretProviderReferences(new Set());
              assert.strictEqual(clearedCount, 1);
              assert.deepStrictEqual((yield* plugins.get(KIT)).userConfig.token, { stored: false });
            }),
          );
        }),
    );

    it.effect(
      "applies approved synced plugins with closed PluginSource, detects shadowed_native, and protects local plugins on tombstone",
      () =>
        Effect.gen(function* () {
          const { home, base, source } = yield* tempDirs();
          yield* writeTree(source, KIT_FILES);
          let exportedBundle:
            | Extract<PluginService.ExportSyncablePluginResult, { readonly status: "ok" }>
            | undefined;
          yield* withStore(home, base, ({ plugins }) =>
            Effect.gen(function* () {
              const inspection = yield* plugins.inspect({ type: "local", path: source });
              yield* plugins.install({
                stagingId: inspection.stagingId,
                userConfig: { token: "local-raw", limit: 3 },
              });
              const exp = yield* plugins.exportSyncablePlugin(KIT);
              assert.strictEqual(exp.status, "ok");
              if (exp.status === "ok") exportedBundle = exp;
              // Tombstone does NOT remove locally installed plugin (`syncOwned !== true`).
              const localKeep = yield* plugins.removeSyncedPlugin(KIT);
              assert.deepStrictEqual(localKeep, { removed: false, reason: "not_sync_owned" });
            }),
          );

          assert.isDefined(exportedBundle);
          const bundle = exportedBundle!;
          const blobs = new Map(bundle.files.map((file) => [file.sha256, file.bytes]));

          // Receiver installs approved synced plugin cleanly into a fresh environment.
          const { home: peerHome, base: peerBase } = yield* tempDirs();
          yield* withStore(peerHome, peerBase, ({ plugins }) =>
            Effect.gen(function* () {
              const tooLarge = yield* plugins.applyApprovedSyncedPlugin({
                id: KIT,
                kind: "bundle",
                expectedContentHash: bundle.contentHash,
                syncedFrom: { environmentId: EnvironmentId.make("env-origin"), label: "mac-mini" },
                manifest: bundle.files.map(({ path, executable, sha256, size }) => ({
                  path,
                  executable,
                  sha256,
                  size,
                })),
                readBlob: (hash) => Effect.succeed(blobs.get(hash)!),
                maxBundleBytes: 10,
              });
              assert.strictEqual(tooLarge.status, "too_large");

              const applied = yield* plugins.applyApprovedSyncedPlugin({
                id: KIT,
                kind: "bundle",
                expectedContentHash: bundle.contentHash,
                syncedFrom: { environmentId: EnvironmentId.make("env-origin"), label: "mac-mini" },
                manifest: bundle.files.map(({ path, executable, sha256, size }) => ({
                  path,
                  executable,
                  sha256,
                  size,
                })),
                readBlob: (hash) => Effect.succeed(blobs.get(hash)!),
                shareableConfig: bundle.shareableConfig,
              });
              assert.strictEqual(applied.status, "installed");
              if (applied.status === "installed") {
                assert.strictEqual(applied.summary.source.type, "local");
                assert.deepStrictEqual(applied.summary.syncedFrom, {
                  environmentId: EnvironmentId.make("env-origin"),
                  label: "mac-mini",
                });
                assert.strictEqual(applied.summary.userConfig.limit, 3);
              }

              const removed = yield* plugins.removeSyncedPlugin(KIT);
              assert.deepStrictEqual(removed, { removed: true });
            }),
          );
        }),
    );
  });
});
