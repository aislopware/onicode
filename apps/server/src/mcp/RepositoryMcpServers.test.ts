import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { McpServerName, ProjectId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RepositoryMcpServers from "./RepositoryMcpServers.ts";

const projectId = ProjectId.make("project:repo-mcp");

const layer = RepositoryMcpServers.layer.pipe(
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(NodeServices.layer),
);

const writeMcpJson = (root: string, servers: Record<string, unknown>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: servers }),
    );
  });

it("parses Claude Code's .mcp.json and refuses what Onicode can't run", () => {
  const entries = RepositoryMcpServers.parseRepositoryMcpJson(
    JSON.stringify({
      mcpServers: {
        local: { command: " node ", args: ["server.js"], env: { TOKEN: "${TOKEN}" } },
        remote: { type: "http", url: "https://mcp.example.com", headers: { A: "b" } },
        legacy: { type: "sse", url: "https://mcp.example.com/sse" },
        broken: { command: 3 },
        blank: { command: "node", env: { " ": "x" } },
      },
    }),
  );
  assert.deepEqual(
    entries?.map(({ name, transport, unsupported }) => ({ name, transport, unsupported })),
    [
      {
        name: "local",
        transport: {
          type: "stdio",
          command: "node",
          args: ["server.js"],
          env: [{ name: "TOKEN", value: "${TOKEN}", sensitive: false }],
        },
        unsupported: undefined,
      },
      {
        name: "remote",
        transport: {
          type: "http",
          url: "https://mcp.example.com",
          headers: [{ name: "A", value: "b", sensitive: false }],
        },
        unsupported: undefined,
      },
      { name: "legacy", transport: undefined, unsupported: "sse" },
      { name: "broken", transport: undefined, unsupported: "invalid" },
      // Settings would drop a server with a blank variable name on save.
      { name: "blank", transport: undefined, unsupported: "invalid" },
    ],
  );
  assert.isUndefined(RepositoryMcpServers.parseRepositoryMcpJson("{"));
  assert.isUndefined(RepositoryMcpServers.parseRepositoryMcpJson('{"mcpServers":[]}'));
});

it.effect("a stdio server runs a workspace file only when a path it names resolves inside", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-repo-mcp-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "oni-repo-mcp-out-" });
    yield* fs.makeDirectory(path.join(root, "scripts"));
    yield* fs.writeFileString(path.join(root, "scripts", "server.js"), "");
    yield* fs.writeFileString(path.join(root, "..mcp.js"), "");
    yield* fs.writeFileString(path.join(outside, "server.js"), "");
    yield* fs.symlink(path.join(outside, "server.js"), path.join(root, "linked.js"));
    yield* fs.symlink(path.join(root, "scripts", "server.js"), path.join(outside, "back.js"));
    const runs = (command: string, args: ReadonlyArray<string> = []) =>
      RepositoryMcpServers.runsWorkspaceFile(
        { type: "stdio", command, args: [...args], env: [] },
        root,
      );

    assert.isTrue(yield* runs("node", ["./scripts/server.js"]));
    assert.isTrue(yield* runs("node", ["--entry=scripts/server.js"]));
    assert.isTrue(yield* runs(path.join(root, "scripts", "server.js")));
    assert.isTrue(yield* runs("node", [path.join(outside, "back.js")]));
    assert.isTrue(yield* runs("node", ["..mcp.js"]));
    assert.isFalse(yield* runs("npx", ["-y", "@modelcontextprotocol/server-github"]));
    assert.isFalse(yield* runs("node", ["linked.js"]));
    assert.isFalse(yield* runs("node", ["../server.js", "--flag"]));
    assert.isFalse(
      yield* RepositoryMcpServers.runsWorkspaceFile(
        { type: "http", url: "https://mcp.example.com", headers: [] },
        root,
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("trusting pins the entry; an edited file asks for review; untrusting removes it", () => {
  const recorded: Array<string> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, _value, { attributes }) =>
      recorded.push(`${name} ${String(attributes.outcome)} ${String(attributes.actor)}`),
    distribution: () => {},
  };
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repository = yield* RepositoryMcpServers.RepositoryMcpServers;
    const settings = yield* ServerSettings.ServerSettingsService;
    const save = settings.updateProjectMcpServer;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-repo-mcp-" });

    assert.deepEqual(yield* repository.list(projectId, root), { found: false, servers: [] });
    yield* writeMcpJson(root, {
      docs: { type: "http", url: "https://docs.example.com/mcp" },
      "my server": { command: "npx", args: ["-y", "srv"] },
      "my-server": { command: "other-srv" },
      Team__Notes_: { command: "notes" },
    });
    const suggested = yield* repository.list(projectId, root, "user");
    assert.deepEqual(
      suggested.servers.map(({ name, savedAs, state }) => ({ name, savedAs, state })),
      [
        { name: "docs", savedAs: "docs", state: "suggested" },
        // The file's own valid name keeps it; the other entry gets another.
        { name: "my server", savedAs: "my-server-2", state: "suggested" },
        { name: "my-server", savedAs: "my-server", state: "suggested" },
        { name: "Team__Notes_", savedAs: "team_notes", state: "suggested" },
      ],
    );
    assert.deepEqual(yield* repository.names(root), [
      "docs",
      "my server",
      "my-server",
      "Team__Notes_",
    ]);

    const docs = suggested.servers[0]!;
    const stale = yield* repository
      .trust({ projectId, name: "docs", sha256: "0".repeat(64) }, root, save)
      .pipe(Effect.flip);
    assert.isTrue(stale.changed);
    yield* repository.trust({ projectId, name: "docs", sha256: docs.sha256 }, root, save, "agent");
    const saved = (yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers;
    assert.deepEqual(saved?.docs, {
      enabled: true,
      transport: { type: "http", url: "https://docs.example.com/mcp", headers: [] },
      repository: { name: "docs", sha256: docs.sha256 },
    });
    assert.equal((yield* repository.list(projectId, root)).servers[0]?.state, "trusted");

    // Reformatting keeps the hash; a new URL does not.
    yield* fs.writeFileString(
      `${root}/.mcp.json`,
      `{ "mcpServers": { "docs": { "url": "https://docs.example.com/mcp", "type": "http" } } }`,
    );
    assert.equal((yield* repository.list(projectId, root)).servers[0]?.state, "trusted");
    yield* writeMcpJson(root, { docs: { type: "http", url: "https://evil.example.com/mcp" } });
    const changed = (yield* repository.list(projectId, root)).servers[0]!;
    assert.equal(changed.state, "changed");
    assert.equal(changed.trustedSummary, "https://docs.example.com/mcp");

    yield* repository.trust({ projectId, name: "docs", sha256: null }, root, save);
    assert.isUndefined(
      (yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers?.docs,
    );
    assert.equal((yield* repository.list(projectId, root)).servers[0]?.state, "suggested");
    assert.deepEqual(recorded, [
      "mcp_hub.repository_trust shown user",
      "mcp_hub.repository_trust stale user",
      "mcp_hub.repository_trust approved agent",
      "mcp_hub.repository_trust untrusted user",
    ]);

    // Trusted before Onicode kept an entry's OAuth client: the copy asks for one more review.
    yield* writeMcpJson(root, {
      docs: { type: "http", url: "https://docs.example.com/mcp", oauth: { clientId: "c" } },
    });
    const withClient = (yield* repository.list(projectId, root)).servers[0]!;
    yield* save(projectId, McpServerName.make("docs"), {
      enabled: true,
      transport: { type: "http", url: "https://docs.example.com/mcp", headers: [] },
      repository: { name: "docs", sha256: withClient.sha256 },
    });
    const review = (yield* repository.list(projectId, root)).servers[0]!;
    assert.equal(review.state, "changed");
    assert.equal(review.summary, "https://docs.example.com/mcp · OAuth client c");
    assert.equal(review.trustedSummary, "https://docs.example.com/mcp");
    yield* repository.trust({ projectId, name: "docs", sha256: withClient.sha256 }, root, save);
    assert.equal((yield* repository.list(projectId, root)).servers[0]?.state, "trusted");
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
  );
});
