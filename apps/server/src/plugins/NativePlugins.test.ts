import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it as vitest } from "vite-plus/test";

import { activeVersion, discoverNativePlugins } from "./NativePlugins.ts";

describe("activeVersion", () => {
  vitest.each([
    [["1.2.0", "1.10.0", "1.9.9"], "1.10.0"],
    [["2.0.0", "local"], "local"],
    [["abc", "1.0.0"], "1.0.0"],
    [["1.0.0-rc.1", "1.0.0", "1.0.0-alpha"], "1.0.0"],
    [["1.0.0-rc.2", "1.0.0-rc.10"], "1.0.0-rc.10"],
    [[], undefined],
  ])("%j → %s", (versions, expected) => {
    expect(activeVersion(versions)).toBe(expected);
  });
});

it.layer(NodeServices.layer)("discoverNativePlugins", (it) => {
  it.effect("finds each provider's user installs and skips what belongs to the provider", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-native-plugins-" });
      const write = Effect.fn("write")(function* (relative: string, contents = "{}") {
        const file = path.join(home, relative);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
      });
      const claudeKit = path.join(home, ".claude/plugins/cache/market/kit/1.0.0");
      yield* write(".claude/plugins/cache/market/kit/1.0.0/.claude-plugin/plugin.json");
      yield* write(".claude/plugins/cache/market/proj/1.0.0/.claude-plugin/plugin.json");
      yield* write(
        ".claude/plugins/installed_plugins.json",
        JSON.stringify({
          version: 2,
          plugins: {
            "kit@market": [{ scope: "user", installPath: claudeKit }],
            "proj@market": [
              {
                scope: "project",
                installPath: path.join(home, ".claude/plugins/cache/market/proj/1.0.0"),
              },
            ],
            "gone@market": [{ scope: "user", installPath: path.join(home, "missing") }],
          },
        }),
      );
      yield* write(
        ".claude/settings.json",
        JSON.stringify({ enabledPlugins: { "kit@market": true } }),
      );

      yield* write(".codex/plugins/cache/openai-bundled/browser/1.0.0/.codex-plugin/plugin.json");
      yield* write(".codex/plugins/cache/curated/docs/1.0.0/.codex-plugin/plugin.json");
      yield* write(".codex/plugins/cache/curated/docs/1.2.0/.codex-plugin/plugin.json");
      // A file beside the versions is no version.
      yield* write(".codex/plugins/cache/curated/docs/release.notes.md", "");
      yield* write(".codex/plugins/cache/curated/unlisted/1.0.0/.codex-plugin/plugin.json");
      yield* write(".codex/config.toml", '[plugins."docs@curated"]\nenabled = false\n');

      yield* write(".gemini/config/plugins/onicode/plugin.json");
      yield* write(
        ".gemini/config/plugins/notes/plugin.json",
        JSON.stringify({ name: "Notes Kit" }),
      );
      yield* write(
        ".gemini/config/config.json",
        JSON.stringify({ plugins: { notes: { enabled: false } } }),
      );

      yield* write(".cursor/plugins/cache/cursor-public/lint/2.0.0/.cursor-plugin/plugin.json");

      const found = yield* discoverNativePlugins().pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepStrictEqual(
        found.map((plugin) => [plugin.provider, plugin.nativeId, plugin.enabled, plugin.path]),
        [
          ["claude", "kit@market", true, claudeKit],
          [
            "codex",
            "docs@curated",
            false,
            path.join(home, ".codex/plugins/cache/curated/docs/1.2.0"),
          ],
          ["antigravity", "notes", false, path.join(home, ".gemini/config/plugins/notes")],
          [
            "cursor",
            "lint@cursor-public",
            true,
            path.join(home, ".cursor/plugins/cache/cursor-public/lint/2.0.0"),
          ],
        ],
      );
      // Its import names it by its manifest, so a same-named install is found as a duplicate.
      assert.strictEqual(found.find((plugin) => plugin.nativeId === "notes")?.name, "Notes Kit");
    }),
  );
});
