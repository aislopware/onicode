import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { AGENT_PLUGINS_SCHEMA_1_0, analyzePlugin } from "./PluginManifest.ts";
import { copyPluginTree } from "./PluginTree.ts";

const analyze = Effect.fn("analyze")(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-plugin-manifest-" });
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, "source", relative);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  }
  const tree = yield* copyPluginTree({
    source: path.join(root, "source"),
    destination: path.join(root, "copy"),
  });
  return yield* analyzePlugin({ root: tree.root, files: tree.files, fallbackName: "folder" });
});

const json = (value: unknown) => JSON.stringify(value);
const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`;

it.layer(NodeServices.layer)("analyzePlugin", (it) => {
  it.effect("reads every Claude surface, merging manifest paths, inline hooks and servers", () =>
    Effect.gen(function* () {
      const analysis = yield* analyze({
        ".claude-plugin/plugin.json": json({
          name: "kit",
          version: "1.2.0",
          skills: ["extra"],
          hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "post.sh" }] }] },
          mcpServers: { inline: { url: "https://example.test/mcp" } },
          userConfig: { token: { type: "string", sensitive: true, required: true } },
          commands: ["../outside"],
        }),
        "skills/review/SKILL.md": skill("review"),
        "extra/lint/SKILL.md": skill("lint"),
        "commands/git/commit.md": "commit",
        "agents/helper.md": "---\nname: helper\n---\n",
        "hooks/hooks.json": json({
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "pre.sh" }] }],
          },
        }),
        ".mcp.json": json({ mcpServers: { files: { command: "node", args: ["server.js"] } } }),
        "bin/tool": "#!/bin/sh",
      });
      assert.strictEqual(analysis.format, "claude");
      assert.strictEqual(analysis.name, "kit");
      assert.deepStrictEqual(analysis.surfaces.skills, ["review", "lint"]);
      // The manifest's only commands path leaves the plugin, so the default folder stays.
      assert.deepStrictEqual(analysis.surfaces.commands, ["git:commit"]);
      assert.deepStrictEqual(analysis.surfaces.agents, ["helper"]);
      assert.deepStrictEqual(analysis.surfaces.hooks, {
        format: "claude",
        events: ["PostToolUse", "PreToolUse"],
      });
      assert.deepStrictEqual(analysis.surfaces.mcpServers, ["files", "inline"]);
      assert.deepStrictEqual(analysis.mcpFiles, [".mcp.json"]);
      assert.deepStrictEqual(analysis.executables, [
        "hook PreToolUse: pre.sh",
        "hook PostToolUse: post.sh",
        "MCP server files: node server.js",
        "bin/tool",
      ]);
      assert.deepStrictEqual(analysis.userConfigFields, [
        { key: "token", title: "token", type: "string", sensitive: true, required: true },
      ]);
      assert.isTrue(analysis.warnings.some((warning) => warning.includes("../outside")));
      // `"skills": "./"`: the root's own SKILL.md and each child folder's are skills.
      const rooted = yield* analyze({
        ".claude-plugin/plugin.json": json({ name: "solo", skills: "./" }),
        "SKILL.md": skill("solo-skill"),
        "my-skill/SKILL.md": skill("mine"),
      });
      assert.deepStrictEqual(rooted.skillDirs, [
        { name: "solo-skill", dir: "" },
        { name: "mine", dir: "my-skill" },
      ]);
    }),
  );

  it.effect("recognizes each format by its manifest", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Readonly<Record<string, string>>, string]> = [
        [{ "commands/run.md": "run" }, "claude"],
        [{ "plugin.json": json({ $schema: AGENT_PLUGINS_SCHEMA_1_0, name: "a" }) }, "agentPlugins"],
        [{ "plugin.json": json({ name: "a" }) }, "antigravity"],
        [{ ".codex-plugin/plugin.json": json({ name: "a" }) }, "codex"],
        [{ ".cursor-plugin/plugin.json": json({ name: "a" }) }, "cursor"],
      ];
      for (const [files, format] of cases) {
        assert.strictEqual((yield* analyze(files)).format, format);
      }
    }),
  );

  it.effect("reads Antigravity rules, MCP config and named hooks", () =>
    Effect.gen(function* () {
      const analysis = yield* analyze({
        "plugin.json": json({ name: "agy" }),
        "rules/style.md": "Be brief.",
        "mcp_config.json": json({ mcpServers: { db: { serverUrl: "https://db.test" } } }),
        "hooks.json": json({ guard: { PreToolUse: [{ command: "guard.sh" }] } }),
      });
      assert.deepStrictEqual(analysis.ruleFiles, ["rules/style.md"]);
      assert.deepStrictEqual(analysis.mcpFiles, ["mcp_config.json"]);
      assert.deepStrictEqual(analysis.surfaces.hooks, {
        format: "antigravity",
        events: ["PreToolUse"],
      });
      assert.deepStrictEqual(analysis.executables, ["hook PreToolUse: guard.sh"]);
    }),
  );

  it.effect("refuses a folder that is no plugin and an unpublished Agent Plugins version", () =>
    Effect.gen(function* () {
      const none = yield* Effect.flip(analyze({ "README.md": "hi" }));
      assert.strictEqual(none.reason, "no_manifest");
      const future = yield* Effect.flip(
        analyze({ "plugin.json": json({ $schema: "https://agent-plugins.org/schemas/9.0.0/x" }) }),
      );
      assert.strictEqual(future.reason, "invalid_manifest");
    }),
  );
});
