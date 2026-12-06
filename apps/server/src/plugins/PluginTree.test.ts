import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { copyPluginTree, diffPluginTrees } from "./PluginTree.ts";

const fixture = Effect.fn("fixture")(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-plugin-tree-" });
  const source = path.join(root, "source");
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(source, relative);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  }
  return { fs, path, root, source, destination: path.join(root, "copy") };
});

it.layer(NodeServices.layer)("copyPluginTree", (it) => {
  describe("copies", () => {
    it.effect("plain files with the executable bit, skipping .git, under one content hash", () =>
      Effect.gen(function* () {
        const { fs, path, source, destination } = yield* fixture({
          "skills/a/SKILL.md": "skill",
          "bin/run": "#!/bin/sh\n",
          ".git/HEAD": "ref",
        });
        yield* fs.chmod(path.join(source, "bin/run"), 0o755);
        yield* fs.symlink(path.join(source, "skills/a/SKILL.md"), path.join(source, "alias.md"));
        const tree = yield* copyPluginTree({ source, destination });
        assert.deepStrictEqual(
          tree.files.map((file) => [file.path, file.executable]),
          [
            ["alias.md", false],
            ["bin/run", true],
            ["skills/a/SKILL.md", false],
          ],
        );
        const copiedAlias = yield* fs.lstat(path.join(destination, "alias.md"));
        assert.strictEqual(copiedAlias.type, "File");
        const again = yield* copyPluginTree({ source, destination: `${destination}-2` });
        assert.strictEqual(again.contentHash, tree.contentHash);
        yield* fs.writeFileString(path.join(source, "skills/a/SKILL.md"), "changed");
        yield* fs.writeFileString(path.join(source, "new.md"), "new");
        yield* fs.remove(path.join(source, "alias.md"));
        const changed = yield* copyPluginTree({ source, destination: `${destination}-3` });
        assert.notStrictEqual(changed.contentHash, tree.contentHash);
        assert.deepStrictEqual(diffPluginTrees(tree.files, changed.files), {
          added: ["new.md"],
          removed: ["alias.md"],
          modified: ["skills/a/SKILL.md"],
        });
      }),
    );
  });

  describe("refuses", () => {
    it.effect("a link that leaves the plugin", () =>
      Effect.gen(function* () {
        const { fs, path, root, source, destination } = yield* fixture({ "a.md": "a" });
        yield* fs.writeFileString(path.join(root, "secret"), "secret");
        yield* fs.symlink(path.join(root, "secret"), path.join(source, "leak"));
        const error = yield* Effect.flip(copyPluginTree({ source, destination }));
        assert.strictEqual(error.reason, "unsafe_symlink");
      }),
    );

    it.effect("a folder link back into itself", () =>
      Effect.gen(function* () {
        const { fs, path, source, destination } = yield* fixture({ "nested/a.md": "a" });
        yield* fs.symlink(path.join(source, "nested"), path.join(source, "nested", "loop"));
        const error = yield* Effect.flip(copyPluginTree({ source, destination }));
        assert.strictEqual(error.reason, "unsafe_symlink");
      }),
    );

    it.effect("folders nested deeper than the limit", () =>
      Effect.gen(function* () {
        const deep = Array.from({ length: 34 }, (_, index) => `d${index}`).join("/");
        const { source, destination } = yield* fixture({ [`${deep}/a.md`]: "a" });
        const error = yield* Effect.flip(copyPluginTree({ source, destination }));
        assert.strictEqual(error.reason, "too_large");
      }),
    );

    it.effect("a source that is not a folder", () =>
      Effect.gen(function* () {
        const { path, source, destination } = yield* fixture({ "a.md": "a" });
        const error = yield* Effect.flip(
          copyPluginTree({ source: path.join(source, "a.md"), destination }),
        );
        assert.strictEqual(error.reason, "invalid_source");
      }),
    );
  });
});
