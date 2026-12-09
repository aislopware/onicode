import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  McpServerName,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NativeMcpImport from "./NativeMcpImport.ts";

const projectId = ProjectId.make("project:native-mcp");

const countingSink = () => {
  const counts: Array<string> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, value, { attributes }) =>
      counts.push(`${name} ${attributes.provider ?? "-"} ${String(attributes.outcome)} ${value}`),
    distribution: () => {},
  };
  return { counts, sink };
};

/** One server's importer reading `home`'s config files, with a project at each of `roots`. */
const withImporter = <A, E, R>(
  home: string,
  roots: ReadonlyMap<string, ProjectId>,
  use: (importer: NativeMcpImport.NativeMcpImport["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    return yield* Effect.gen(function* () {
      return yield* use(yield* NativeMcpImport.NativeMcpImport);
    }).pipe(
      Effect.provide(
        NativeMcpImport.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getByWorkspaceRoot: (root) =>
                Effect.succeed(
                  Option.map(
                    Option.fromUndefinedOr(roots.get(root)),
                    (id) => ({ id, workspaceRoot: root }) as unknown as Project,
                  ),
                ),
            }),
          ),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
  });

/** `times` import runs of one server reading `home`'s config files, with a project at each of `roots`. */
const importRun = (home: string, roots: ReadonlyMap<string, ProjectId>, times = 1) =>
  withImporter(home, roots, (importer) =>
    Effect.gen(function* () {
      let result = yield* importer.run;
      for (let run = 1; run < times; run++) result = yield* importer.run;
      return result;
    }),
  );

it.effect(
  "copies the agents' own servers once, values included, and never re-adds a deleted one",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-home-" });
      const repo = path.join(home, "repo");
      yield* fs.makeDirectory(path.join(home, ".codex"), { recursive: true });
      yield* fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            linear: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: { Authorization: "Bearer lin-secret" },
            },
            "Old SSE": { type: "sse", url: "https://example.com/sse" },
          },
          projects: { [repo]: { mcpServers: { db: { command: "db-mcp", args: ["--ro"] } } } },
        }),
      );
      // The same Linear server under another name is copied once; a new one comes along.
      yield* fs.writeFileString(
        path.join(home, ".codex", "config.toml"),
        [
          "[mcp_servers.linear-copy]",
          'url = "https://mcp.linear.app/mcp"',
          'http_headers = { Authorization = "Bearer lin-secret" }',
          "[mcp_servers.reports]",
          'command = "reports-mcp"',
          "enabled = false",
        ].join("\n"),
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      const run = importRun(home, new Map([[repo, projectId]]));

      const metrics = countingSink();
      const first = yield* run.pipe(
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
      );
      assert.deepEqual(metrics.counts.toSorted(), [
        "mcp_hub.native_import claudeAgent imported 2",
        "mcp_hub.native_import claudeAgent unsupported 1",
        "mcp_hub.native_import codex already_saved 1",
        "mcp_hub.native_import codex imported 1",
      ]);
      assert.deepEqual(first.environment.toSorted(), ["linear", "reports"]);
      assert.deepEqual(first.projects, [{ projectId, name: "db" }]);
      const saved = yield* settings.getSettings;
      const linear = saved.mcpServers.linear;
      assert.equal(linear?.transport.type, "http");
      // The written token is kept, as a secret: the settings read back redact it.
      assert.deepEqual(
        linear?.transport.type === "http" ? linear.transport.headers.map((h) => h.sensitive) : [],
        [true],
      );
      assert.isFalse(saved.mcpServers.reports?.enabled);
      assert.deepEqual(saved.projectSettingsOverrides[projectId]?.mcpServers?.db, {
        enabled: true,
        transport: { type: "stdio", command: "db-mcp", args: ["--ro"], env: [] },
      });

      // The user deletes one; later runs leave it deleted and copy nothing twice.
      yield* settings.updateSettings({ mcpServers: { reports: null } });
      const second = yield* run;
      assert.deepEqual(second, { environment: [], projects: [] });
      assert.isUndefined((yield* settings.getSettings).mcpServers.reports);

      // A Claude instance with its own home runs with its native servers off as well.
      yield* fs.makeDirectory(path.join(home, "claude-work"), { recursive: true });
      yield* fs.writeFileString(
        path.join(home, "claude-work", ".claude.json"),
        JSON.stringify({ mcpServers: { sentry: { type: "http", url: "https://mcp.sentry.dev" } } }),
      );
      yield* settings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claudeWork")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { homePath: "~/claude-work" },
          },
        },
      });
      assert.deepEqual((yield* run).environment, ["sentry"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.ServerSettingsService.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("counts an entry no run can import once per server start, not on every run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-home-" });
    yield* fs.makeDirectory(path.join(home, ".codex"), { recursive: true });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { "Old SSE": { type: "sse", url: "https://example.com/sse" } },
        projects: { [path.join(home, "elsewhere")]: { mcpServers: { db: { command: "db-mcp" } } } },
      }),
    );
    yield* fs.writeFileString(path.join(home, ".codex", "config.toml"), "[[[ not toml");
    const metrics = countingSink();

    yield* importRun(home, new Map(), 2).pipe(
      Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
    );

    assert.deepEqual(metrics.counts.toSorted(), [
      "mcp_hub.native_import claudeAgent no_project 1",
      "mcp_hub.native_import claudeAgent unsupported 1",
      "mcp_hub.native_import codex unreadable 1",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest(),
        ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("counts a run that could not read the settings as failed, and tries again", () =>
  Effect.gen(function* () {
    const metrics = countingSink();
    const result = yield* Effect.gen(function* () {
      const importer = yield* NativeMcpImport.NativeMcpImport;
      yield* importer.run;
      // The failed run saved nothing, so the files count as unread.
      return yield* importer.runIfChanged;
    }).pipe(
      Effect.provide(
        NativeMcpImport.layer.pipe(
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.die(new Error("settings store is gone")),
            }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, process.cwd()),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink),
    );
    assert.deepEqual(result, { environment: [], projects: [] });
    assert.deepEqual(metrics.counts, [
      "mcp_hub.native_import - failed 1",
      "mcp_hub.native_import - failed 1",
    ]);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("knows a saved server by its values and keeps Claude's per-project switch-offs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-home-" });
    const repo = path.join(home, "repo");
    const later = path.join(home, "later");
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          linear: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: "Bearer lin-secret" },
          },
          notes: { command: "notes-mcp" },
        },
        projects: {
          [repo]: {
            disabledMcpServers: ["notes", "db"],
            mcpServers: { db: { command: "db-mcp" } },
          },
          [later]: { disabledMcpServers: ["notes"] },
        },
      }),
    );
    const settings = yield* ServerSettings.ServerSettingsService;

    const first = yield* importRun(home, new Map([[repo, projectId]]));
    // Saved settings come back with the stored secret filled in and marked as stored.
    assert.deepEqual(first.environment, ["notes"]);
    const saved = yield* settings.getSettings;
    assert.deepEqual(saved.projectSettingsOverrides[projectId]?.mcpServers, {
      notes: { enabled: false },
      db: {
        enabled: false,
        transport: { type: "stdio", command: "db-mcp", args: [], env: [] },
      },
    });

    // A project made later gets the switch-off too, once.
    const laterId = ProjectId.make("project:native-mcp-later");
    const roots = new Map([
      [repo, projectId],
      [later, laterId],
    ]);
    const second = yield* importRun(home, roots);
    assert.deepEqual(second.projects, [{ projectId: laterId, name: "notes" }]);
    yield* settings.updateProjectMcpServer(laterId, McpServerName.make("notes"), null);
    assert.deepEqual(yield* importRun(home, roots), { environment: [], projects: [] });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({
          mcpServers: {
            "my-linear": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.linear.app/mcp",
                headers: [
                  {
                    name: "Authorization",
                    value: "Bearer lin-secret",
                    sensitive: true,
                    valueRedacted: true,
                  },
                ],
              },
            },
          },
        }),
        ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "an edited entry updates a copy the user left alone, once its config file has moved",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-home-" });
      const repo = path.join(home, "repo");
      const claudeJson = path.join(home, ".claude.json");
      // Each version has the same size, so only the modification time tells them apart.
      const write = (version: "a" | "b", modifiedAt: number) =>
        fs
          .writeFileString(
            claudeJson,
            JSON.stringify({
              mcpServers: {
                linear: {
                  type: "http",
                  url: `https://${version}.example/mcp`,
                  headers: { Authorization: `Bearer tok-${version}` },
                },
                notes: { command: `notes-mc${version}` },
                constructor: { command: `ctor-mc${version}` },
              },
              projects: {
                [repo]: { mcpServers: { db: { command: "db-mcp", args: [`--${version}`] } } },
              },
            }),
          )
          .pipe(Effect.andThen(fs.utimes(claudeJson, modifiedAt, modifiedAt)));
      const settings = yield* ServerSettings.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const metrics = countingSink();
      yield* write("a", 1_000);

      const [unchanged, moved] = yield* withImporter(
        home,
        new Map([[repo, projectId]]),
        (importer) =>
          Effect.gen(function* () {
            yield* importer.run;
            // The user's own edit of a copy stays theirs, and so does switching one off.
            yield* settings.updateSettings({
              mcpServers: {
                notes: {
                  enabled: true,
                  transport: { type: "stdio", command: "my-notes", args: [], env: [] },
                },
                constructor: {
                  enabled: false,
                  transport: { type: "stdio" as const, command: "ctor-mca", args: [], env: [] },
                },
              },
            });
            yield* write("b", 1_000);
            const unchanged = yield* importer.runIfChanged;
            yield* fs.utimes(claudeJson, 2_000, 2_000);
            const moved = yield* importer.runIfChanged;
            return [unchanged, moved] as const;
          }),
      ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));

      assert.deepEqual(unchanged, { environment: [], projects: [] });
      assert.deepEqual(moved, {
        environment: ["linear", "constructor"],
        projects: [{ projectId, name: "db" }],
      });
      const saved = yield* settings.getSettings;
      assert.deepEqual(
        saved.mcpServers.linear?.transport.type === "http"
          ? [
              saved.mcpServers.linear.transport.url,
              saved.mcpServers.linear.transport.headers[0]?.value,
            ]
          : [],
        ["https://b.example/mcp", "Bearer tok-b"],
      );
      assert.deepEqual(saved.mcpServers.notes?.transport, {
        type: "stdio",
        command: "my-notes",
        args: [],
        env: [],
      });
      assert.deepEqual(saved.projectSettingsOverrides[projectId]?.mcpServers?.db?.transport, {
        type: "stdio",
        command: "db-mcp",
        args: ["--b"],
        env: [],
      });
      // A name `Object.prototype` also holds is still the saved copy.
      assert.deepEqual(
        Object.entries(saved.mcpServers).find(([name]) => name === "constructor")?.[1],
        {
          enabled: false,
          transport: { type: "stdio", command: "ctor-mcb", args: [], env: [] },
        },
      );
      assert.includeMembers(metrics.counts, [
        "mcp_hub.native_import claudeAgent updated 3",
        "mcp_hub.native_import claudeAgent user_edited 1",
      ]);
      // The ledger keeps hashes of what it copied, never the values.
      const ledger = yield* fs.readFileString(
        path.join(config.stateDir, "native-mcp-imports.json"),
      );
      assert.notInclude(ledger, "tok-");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.ServerSettingsService.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("gives an earlier copy the OAuth client its entry names once, and keeps it removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-home-" });
    const repo = path.join(home, "repo");
    const claudeJson = (oauth?: object) =>
      fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp", oauth } },
          projects: {
            [repo]: { mcpServers: { tracker: { type: "http", url: "https://t.example", oauth } } },
          },
        }),
      );
    const settings = yield* ServerSettings.ServerSettingsService;
    const run = importRun(home, new Map([[repo, projectId]]));
    const clients = Effect.gen(function* () {
      const saved = yield* settings.getSettings;
      const oauthOf = (config: { readonly transport?: unknown } | undefined) =>
        (config?.transport as { readonly oauth?: unknown } | undefined)?.oauth;
      return [
        oauthOf(saved.mcpServers.slack),
        oauthOf(saved.projectSettingsOverrides[projectId]?.mcpServers?.tracker),
      ];
    });

    // Copied before Onicode read `oauth`: the copies have no client.
    yield* claudeJson();
    yield* run;
    assert.deepEqual(yield* clients, [undefined, undefined]);

    const client = { clientId: "registered", callbackPort: 3118 };
    yield* claudeJson(client);
    yield* run;
    assert.deepEqual(yield* clients, [client, client]);

    // Removed by the user, it stays removed.
    const slack = (yield* settings.getSettings).mcpServers.slack!;
    yield* settings.updateSettings({
      mcpServers: {
        slack: {
          ...slack,
          transport: { type: "http", url: "https://mcp.slack.com/mcp", headers: [] },
        },
      },
    });
    yield* settings.updateProjectMcpServer(projectId, McpServerName.make("tracker"), {
      enabled: true,
      transport: { type: "http", url: "https://t.example", headers: [] },
    });
    yield* run;
    assert.deepEqual(yield* clients, [undefined, undefined]);
    // Through a later edit of the entry too.
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/v2", oauth: client } },
      }),
    );
    yield* run;
    assert.deepEqual((yield* settings.getSettings).mcpServers.slack?.transport, {
      type: "http",
      url: "https://mcp.slack.com/v2",
      headers: [],
    });

    // A server the user saved by hand is theirs: an entry naming a client doesn't change it.
    yield* settings.updateSettings({
      mcpServers: {
        mine: {
          enabled: true,
          transport: { type: "http", url: "https://mine.example/mcp", headers: [] },
        },
      },
    });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          slack: { type: "http", url: "https://mcp.slack.com/v2", oauth: client },
          other: { type: "http", url: "https://mine.example/mcp", oauth: client },
        },
      }),
    );
    yield* run;
    assert.deepEqual((yield* settings.getSettings).mcpServers.mine?.transport, {
      type: "http",
      url: "https://mine.example/mcp",
      headers: [],
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest(),
        ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "dedupes native MCP servers against synced shared servers by secret-agnostic endpoint",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-mcp-sync-" });
      yield* fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            slack: {
              type: "http",
              url: "https://MCP.Slack.com/mcp/?token=local-secret",
              headers: { Authorization: "Bearer xoxp-different-local-secret" },
            },
            localonly: {
              command: "npx",
              args: ["-y", "local-tool"],
            },
          },
        }),
      );

      const k1 = NativeMcpImport.transportEndpointKey({
        type: "http",
        url: "https://mcp.slack.com/mcp/",
        headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
      });
      const k2 = NativeMcpImport.transportEndpointKey({
        type: "http",
        url: "https://MCP.Slack.com/mcp?foo=bar",
        headers: [{ name: "Authorization", value: "Bearer real-token", sensitive: true }],
      });
      assert.strictEqual(k1, k2);

      const sharedLayer = Layer.succeed(
        NativeMcpImport.SyncedSharedMcpSource,
        NativeMcpImport.SyncedSharedMcpSource.of({
          sharedServers: Effect.succeed({
            slack: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.slack.com/mcp",
                headers: [
                  { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
                ],
              },
            },
          }),
        }),
      );

      const result = yield* importRun(home, new Map()).pipe(Effect.provide(sharedLayer));
      assert.deepEqual(result.environment, ["localonly"]);
      assert.strictEqual(result.shadowed?.length, 1);
      assert.strictEqual(result.shadowed?.[0]?.status, "shadowed_by_shared");
      assert.strictEqual(result.shadowed?.[0]?.sharedName, "slack");
      assert.strictEqual(result.shadowed?.[0]?.nativeName, "slack");
      const settings = yield* ServerSettings.ServerSettingsService;
      const saved = yield* settings.getSettings;
      assert.isUndefined(saved.mcpServers["slack-2" as McpServerName]);
      assert.isDefined(saved.mcpServers.localonly);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.ServerSettingsService.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
