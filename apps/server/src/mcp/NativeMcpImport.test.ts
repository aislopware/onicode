import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type Project, ProjectId } from "@onicode/contracts";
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
      const config = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      const layer = NativeMcpImport.layer.pipe(
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getByWorkspaceRoot: (root) =>
              Effect.succeed(
                root === repo
                  ? Option.some({ id: projectId, workspaceRoot: repo } as unknown as Project)
                  : Option.none(),
              ),
          }),
        ),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
      );
      const run = Effect.gen(function* () {
        return yield* (yield* NativeMcpImport.NativeMcpImport).run;
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );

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

it.effect("counts a run that could not read the settings as failed", () =>
  Effect.gen(function* () {
    const metrics = countingSink();
    const result = yield* Effect.gen(function* () {
      return yield* (yield* NativeMcpImport.NativeMcpImport).run;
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
    assert.deepEqual(metrics.counts, ["mcp_hub.native_import - failed 1"]);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "oni-native-mcp-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
