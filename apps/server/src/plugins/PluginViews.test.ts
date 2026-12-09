import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { SessionPlugin } from "@onicode/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_PLUGIN_MARKER,
  antigravityCommandSkills,
  buildPluginView,
  buildPluginViewWithDiagnostics,
  codexHookTrustHash,
  codexPluginHooksConfig,
  codexSessionPluginConfig,
  disabledPluginSkillNames,
  syncAntigravityPlugins,
} from "./PluginViews.ts";

const PLUGIN_FILES: Readonly<Record<string, string>> = {
  ".claude-plugin/plugin.json": JSON.stringify({
    name: "kit",
    mcpServers: { inline: { command: "x" } },
    keep: true,
  }),
  ".mcp.json": "{}",
  "rules/style.md": "Be brief.",
  "skills/review/SKILL.md": "review",
  "skills/lint/SKILL.md": "lint",
  // A folded block scalar, as YAML allows.
  "commands/ship.md": "---\ndescription: >\n  Ship\n  it\n---\nShip the change.",
  "hooks/hooks.json": "{}",
};

const installedPlugin = Effect.fn("installedPlugin")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "oni-plugin-views-" });
  const root = path.join(base, "installed");
  for (const [relative, contents] of Object.entries(PLUGIN_FILES)) {
    const file = path.join(root, relative);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  }
  const plugin: SessionPlugin = {
    id: "kit",
    name: "kit",
    format: "claude",
    root,
    viewsRoot: path.join(base, "views"),
    dataDir: path.join(base, "data"),
    contentHash: "0123456789abcdef0123456789abcdef",
    files: Object.keys(PLUGIN_FILES).toSorted(),
    mcpFiles: [".mcp.json"],
    ruleFiles: ["rules/style.md"],
    mcpServerNames: ["plugin_kit_inline"],
    manifestPath: ".claude-plugin/plugin.json",
    manifestHasMcp: true,
    skills: [
      { name: "review", dir: "skills/review" },
      { name: "lint", dir: "skills/lint" },
    ],
    commands: [{ name: "ship", file: "commands/ship.md" }],
    hookFormat: "claude",
    claudeHooks: {},
  };
  return { fs, path, base, plugin };
});

const listFiles = Effect.fn("listFiles")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(dir, { recursive: true })).toSorted();
});

it.layer(NodeServices.layer)("plugin views", (it) => {
  describe("buildPluginView", () => {
    it.effect("leaves out MCP files, rules and disabled skills, and drops inline servers", () =>
      Effect.gen(function* () {
        const { fs, path, plugin } = yield* installedPlugin();
        const view = yield* buildPluginView({
          plugin,
          driver: "claude",
          disabledSkills: ["kit:lint"],
        });
        const files = (yield* listFiles(view)).filter(
          (file) =>
            PLUGIN_FILES[file] !== undefined || file.endsWith(".md") || file.endsWith(".json"),
        );
        assert.deepStrictEqual(files, [
          ".claude-plugin/plugin.json",
          "commands/ship.md",
          "hooks/hooks.json",
          "skills/review/SKILL.md",
        ]);
        const manifest = JSON.parse(
          yield* fs.readFileString(path.join(view, ".claude-plugin/plugin.json")),
        );
        assert.deepStrictEqual(manifest, { name: "kit", keep: true });
        const again = yield* buildPluginView({
          plugin,
          driver: "claude",
          disabledSkills: ["lint"],
        });
        assert.strictEqual(again, view);
        const whole = yield* buildPluginView({ plugin, driver: "claude", disabledSkills: [] });
        assert.notStrictEqual(whole, view);
        // Settings switches a plugin's skill off by its store slug.
        const slugged = yield* buildPluginView({
          plugin: {
            ...plugin,
            skills: [plugin.skills[0]!, { name: "Lint Check", dir: "skills/lint" }],
          },
          driver: "claude",
          disabledSkills: ["kit:lint-check"],
        });
        assert.isFalse(yield* fs.exists(path.join(slugged, "skills/lint/SKILL.md")));
      }),
    );

    it.effect(
      "gives Antigravity one copy for every thread, with a root manifest and no skills",
      () =>
        Effect.gen(function* () {
          const { fs, path, plugin } = yield* installedPlugin();
          const view = yield* buildPluginView({
            plugin,
            driver: "antigravity",
            disabledSkills: [],
          });
          assert.deepStrictEqual(
            JSON.parse(yield* fs.readFileString(path.join(view, "plugin.json"))),
            {
              name: "kit",
            },
          );
          assert.isTrue(yield* fs.exists(path.join(view, "hooks/hooks.json")));
          assert.isFalse(yield* fs.exists(path.join(view, "skills")));
          // A thread's switches never change the shared profile's copy.
          const off = yield* buildPluginView({
            plugin,
            driver: "antigravity",
            disabledSkills: ["kit:lint", "kit:ship"],
          });
          assert.strictEqual(off, view);
          const codex = yield* buildPluginView({ plugin, driver: "codex", disabledSkills: [] });
          assert.isTrue(yield* fs.exists(path.join(codex, "skills/ship/SKILL.md")));
          // A command never takes the folder of a skill that declares another name.
          const renamed = yield* buildPluginView({
            plugin: {
              ...plugin,
              skills: [{ name: "Release Helper", dir: "skills/lint" }],
              commands: [{ name: "lint", file: "commands/ship.md" }],
            },
            driver: "codex",
            disabledSkills: [],
          });
          assert.strictEqual(
            yield* fs.readFileString(path.join(renamed, "skills/lint/SKILL.md")),
            "lint",
          );
        }),
    );

    it.effect(
      "filters incompatible native binaries inside bin/ only, keeps Rosetta x64 on darwin-arm64, and never touches prebuilds/",
      () =>
        Effect.gen(function* () {
          const { fs, path, plugin } = yield* installedPlugin();
          // Write a Mach-O x64 binary in bin/jq, a shell script in bin/run, and a Mach-O addon in prebuilds/.
          const machOX64 = new Uint8Array(32);
          const view = new DataView(machOX64.buffer);
          view.setUint32(0, 0xcffaedfe, false);
          view.setUint32(4, 0x01000007, true);

          yield* fs.makeDirectory(path.join(plugin.root, "bin"), { recursive: true });
          yield* fs.makeDirectory(path.join(plugin.root, "prebuilds", "darwin-x64"), {
            recursive: true,
          });
          yield* fs.writeFile(path.join(plugin.root, "bin", "jq"), machOX64);
          yield* fs.writeFileString(
            path.join(plugin.root, "bin", "helper.sh"),
            "#!/bin/sh\necho ok\n",
          );
          yield* fs.writeFile(
            path.join(plugin.root, "prebuilds", "darwin-x64", "addon.node"),
            machOX64,
          );

          const extended = {
            ...plugin,
            files: [
              ...plugin.files,
              "bin/helper.sh",
              "bin/jq",
              "prebuilds/darwin-x64/addon.node",
            ].toSorted(),
          };

          // On linux-x64: Mach-O bin/jq is filtered out, script bin/helper.sh stays, prebuilds/*.node stays untouched!
          const linuxView = yield* buildPluginViewWithDiagnostics({
            plugin: extended,
            driver: "claude",
            disabledSkills: [],
            host: { platform: "linux", arch: "x64" },
          });
          assert.isFalse(yield* fs.exists(path.join(linuxView.dir, "bin/jq")));
          assert.isTrue(yield* fs.exists(path.join(linuxView.dir, "bin/helper.sh")));
          assert.isTrue(
            yield* fs.exists(path.join(linuxView.dir, "prebuilds/darwin-x64/addon.node")),
          );
          assert.deepStrictEqual(linuxView.binReport.filteredBins, ["bin/jq"]);

          // On darwin-arm64: Mach-O x64 bin/jq is kept with a Rosetta warning!
          const darwinView = yield* buildPluginViewWithDiagnostics({
            plugin: extended,
            driver: "claude",
            disabledSkills: [],
            host: { platform: "darwin", arch: "arm64" },
          });
          assert.isTrue(yield* fs.exists(path.join(darwinView.dir, "bin/jq")));
          assert.deepStrictEqual(darwinView.binReport.rosettaBins, ["bin/jq"]);
          assert.isAbove(darwinView.binReport.warnings.length, 0);
          assert.notStrictEqual(linuxView.dir, darwinView.dir);

          // When bin/ has ONLY incompatible native binaries, noCompatibleBinaries warning flag is set.
          const binOnly = {
            ...plugin,
            files: [...plugin.files, "bin/jq"].toSorted(),
          };
          const incompatible = yield* buildPluginViewWithDiagnostics({
            plugin: binOnly,
            driver: "claude",
            disabledSkills: [],
            host: { platform: "linux", arch: "arm64" },
          });
          assert.isTrue(incompatible.binReport.noCompatibleBinaries);
          assert.isAbove(incompatible.binReport.warnings.length, 0);
        }),
    );
  });

  describe("antigravityCommandSkills", () => {
    it.effect("turns commands into skills and leaves out the thread's switched-off ones", () =>
      Effect.gen(function* () {
        const { fs, path, plugin } = yield* installedPlugin();
        const [ship, ...rest] = yield* antigravityCommandSkills({
          plugins: [plugin],
          disabledSkills: ["kit:lint"],
        });
        assert.deepStrictEqual(rest, []);
        assert.strictEqual(ship?.name, "ship");
        assert.strictEqual(
          yield* fs.readFileString(path.join(ship!.directory, "SKILL.md")),
          '---\nname: "ship"\ndescription: "Ship it"\n---\nShip the change.',
        );
        assert.deepStrictEqual(
          yield* antigravityCommandSkills({ plugins: [plugin], disabledSkills: ["kit:ship"] }),
          [],
        );
        assert.deepStrictEqual(
          yield* antigravityCommandSkills({ plugins: [plugin], disabledSkills: ["ship"] }),
          [],
        );
        const again = yield* antigravityCommandSkills({ plugins: [plugin], disabledSkills: [] });
        assert.strictEqual(again[0]?.directory, ship?.directory);
      }),
    );
  });

  describe("syncAntigravityPlugins", () => {
    it.effect("replaces only folders Onicode marked, and leaves the rest alone", () =>
      Effect.gen(function* () {
        const { fs, path, base, plugin } = yield* installedPlugin();
        const view = yield* buildPluginView({ plugin, driver: "antigravity", disabledSkills: [] });
        const profileDirectory = path.join(base, "profile");
        const plugins = path.join(profileDirectory, "config", "plugins");
        yield* fs.makeDirectory(path.join(plugins, "onicode"), { recursive: true });
        yield* fs.makeDirectory(path.join(plugins, "users-own"), { recursive: true });
        yield* fs.makeDirectory(path.join(plugins, "stale"), { recursive: true });
        yield* fs.writeFileString(path.join(plugins, "stale", ANTIGRAVITY_PLUGIN_MARKER), "old\n");
        // A copy a crash cut off before its rename, so it never got its marker.
        yield* fs.makeDirectory(
          path.join(plugins, "kit.0b6f2c1e-8a8d-4b8e-9f3e-2a9c1d4e5f60.tmp", "skills"),
          { recursive: true },
        );

        yield* syncAntigravityPlugins({
          profileDirectory,
          views: [{ id: "kit", view, key: "k1" }],
        });
        assert.deepStrictEqual((yield* fs.readDirectory(plugins)).toSorted(), [
          "kit",
          "onicode",
          "users-own",
        ]);
        assert.strictEqual(
          yield* fs.readFileString(path.join(plugins, "kit", ANTIGRAVITY_PLUGIN_MARKER)),
          "k1\n",
        );

        yield* syncAntigravityPlugins({ profileDirectory, views: [] });
        assert.deepStrictEqual((yield* fs.readDirectory(plugins)).toSorted(), [
          "onicode",
          "users-own",
        ]);
      }),
    );
  });
});

describe("Codex plugin hooks", () => {
  it("hashes a hook exactly as Codex 0.172 does", () => {
    // Read back from `codex app-server` hooks/list for this hook as a session flag.
    assert.strictEqual(
      codexHookTrustHash("PreToolUse", "Bash", {
        type: "command",
        command: 'CLAUDE_PLUGIN_ROOT="/tmp/p" sh -c "echo hi"',
        timeout: 600,
        async: false,
      }),
      "sha256:dee21e0d9d64f2e93501cc212ecafa3da16954acbe83768bbdc9ca4c94fd59c5",
    );
  });

  it("sets the plugin's variables, clamps SessionEnd, and trusts each handler by its key", () => {
    const config = codexPluginHooksConfig([
      {
        root: "/v/kit",
        dataDir: "/d/kit",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/pre.sh" }],
            },
          ],
          SessionEnd: [{ hooks: [{ command: "end.sh", timeout: 30 }] }],
          Stop: [{ matcher: "ignored", hooks: [{ type: "prompt", prompt: "x" }] }],
          Notification: [{ hooks: [{ command: "unsupported.sh" }] }],
        },
      },
    ]);
    const prefix =
      "export PLUGIN_ROOT='/v/kit' CLAUDE_PLUGIN_ROOT='/v/kit' PLUGIN_DATA='/d/kit' CLAUDE_PLUGIN_DATA='/d/kit';";
    const pre = { type: "command", command: `${prefix} /v/kit/pre.sh`, timeout: 600, async: false };
    const end = { type: "command", command: `${prefix} end.sh`, timeout: 3, async: false };
    assert.deepStrictEqual(config, {
      PreToolUse: [{ matcher: "Bash", hooks: [pre] }],
      SessionEnd: [{ hooks: [end] }],
      state: {
        "/<session-flags>/config.toml:pre_tool_use:0:0": {
          trusted_hash: codexHookTrustHash("PreToolUse", "Bash", pre),
        },
        "/<session-flags>/config.toml:session_end:0:0": {
          trusted_hash: codexHookTrustHash("SessionEnd", undefined, end),
        },
      },
    });
    assert.strictEqual(codexPluginHooksConfig([]), undefined);
  });

  it("switches off Codex's own installs of imported plugins, and gives Windows no hooks", () => {
    const plugin = {
      id: "kit",
      name: "kit",
      format: "claude" as const,
      root: "/installed/kit",
      viewsRoot: "/views",
      dataDir: "/data/kit",
      contentHash: "0123456789abcdef0123456789abcdef",
      files: [],
      mcpFiles: [],
      ruleFiles: [],
      mcpServerNames: [],
      manifestHasMcp: false,
      skills: [],
      commands: [],
      hookFormat: "claude" as const,
      claudeHooks: { Stop: [{ hooks: [{ type: "command", command: "done.sh" }] }] },
    };
    const tools = {
      plugins: [plugin],
      nativePluginsOff: { claude: ["x@m"], codex: ["kit@curated"] },
    };
    const config = codexSessionPluginConfig(tools, "darwin");
    assert.deepStrictEqual(config.plugins, { "kit@curated": { enabled: false } });
    assert.match(
      JSON.stringify(config.hooks?.Stop),
      /PLUGIN_ROOT='\/views\/codex\/kit\/0123456789abcdef-[0-9a-f]{16}'/,
    );
    assert.deepStrictEqual(codexSessionPluginConfig(tools, "win32"), {
      plugins: { "kit@curated": { enabled: false } },
    });
    assert.deepStrictEqual(codexSessionPluginConfig({}, "darwin"), {});
    // Codex's copy keeps the declared name, so a switch made on the slug must name it too.
    assert.deepStrictEqual(
      disabledPluginSkillNames({
        plugins: [{ ...plugin, skills: [{ name: "Code Review", dir: "skills/review" }] }],
        disabledSkills: ["code-review"],
      }),
      ["Code Review", "kit:Code Review"],
    );
  });
});
