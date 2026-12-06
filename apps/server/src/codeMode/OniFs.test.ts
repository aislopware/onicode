// @effect-diagnostics nodeBuiltinImport:off - symlink and tree fixtures.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import { testExecContext, testLiveThreadLayer, testThreadId } from "./codeModeTestkit.ts";
import type { ClaudeRules } from "./directCallDisposition.ts";
import * as HubPolicy from "./HubPolicy.ts";
import * as OniFs from "./OniFs.ts";

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  const failure = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  if (failure?._tag !== "Fail") throw new Error("expected the call to fail");
  return failure.error;
};

const withFs = <A, E>(
  rules: ClaudeRules,
  body: (input: {
    readonly root: string;
    readonly fs: OniFs.OniFs["Service"];
    readonly stateDir: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const root = NodeFS.realpathSync(yield* files.makeTempDirectoryScoped({ prefix: "oni-fs-" }));
    const layer = OniFs.layer.pipe(
      Layer.provide(HubPolicy.layer),
      Layer.provide(CodeModeSpills.layer),
      Layer.provideMerge(ClaudeRuleCache.layer),
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(testLiveThreadLayer()),
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "oni-fs-state" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      yield* ClaudeRuleCache.ClaudeRuleCache.use((cache) =>
        cache.refresh(testThreadId, Effect.succeed({ rules: rules })),
      );
      const fs = yield* OniFs.OniFs;
      const config = yield* ServerConfig.ServerConfig;
      return yield* body({ root, fs, stateDir: config.stateDir });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const ctxAt = (root: string) => testExecContext("return 1;", { cwd: root, provider: "claude" });

const tree = (root: string, files: Readonly<Record<string, string>>) =>
  Effect.promise(async () => {
    for (const [file, content] of Object.entries(files)) {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, file), content);
    }
  });

const exists = (path: string) => NodeFS.existsSync(path);

describe("OniFs writes", () => {
  it.effect("edits exactly one match, all with replaceAll, and names the count otherwise", () =>
    withFs([], ({ root, fs }) =>
      Effect.gen(function* () {
        const ctx = ctxAt(root);
        yield* tree(root, { "a.txt": "x y x" });
        const none = failureOf(
          yield* fs.edit(ctx, { path: "a.txt", oldString: "z", newString: "w" }).pipe(Effect.exit),
        );
        assert.deepInclude(none, {
          code: "conflict",
          reason: "edit_mismatch",
          data: { matches: 0 },
        });
        const many = failureOf(
          yield* fs.edit(ctx, { path: "a.txt", oldString: "x", newString: "w" }).pipe(Effect.exit),
        );
        assert.deepInclude(many, { reason: "edit_mismatch", data: { matches: 2 } });
        assert.deepStrictEqual(
          yield* fs.edit(ctx, { path: "a.txt", oldString: "y", newString: "Y" }),
          { replacements: 1 },
        );
        assert.deepStrictEqual(
          yield* fs.edit(ctx, { path: "a.txt", oldString: "x", newString: "w", replaceAll: true }),
          { replacements: 2 },
        );
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "a.txt"), "utf8"), "w Y w");
      }),
    ),
  );

  it.effect("concurrent edits of one file each land: the workspace lease serialises them", () =>
    withFs([], ({ root, fs }) =>
      Effect.gen(function* () {
        const ctx = ctxAt(root);
        const tokens = Array.from({ length: 12 }, (_, index) => `t${index};`);
        yield* tree(root, { "a.txt": tokens.join("") });
        yield* Effect.forEach(
          tokens,
          (token) =>
            fs.edit(ctx, { path: "a.txt", oldString: token, newString: token.toUpperCase() }),
          { concurrency: "unbounded" },
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(root, "a.txt"), "utf8"),
          tokens.join("").toUpperCase(),
        );
      }),
    ),
  );

  it.effect("writes with createDirs and never into code mode's read-only roots", () =>
    withFs([], ({ root, fs, stateDir }) =>
      Effect.gen(function* () {
        const ctx = ctxAt(root);
        assert.deepStrictEqual(
          yield* fs.write(ctx, { path: "deep/er/a.txt", content: "héllo", createDirs: true }),
          { bytes: 6 },
        );
        const missingParent = failureOf(
          yield* fs.write(ctx, { path: "absent/a.txt", content: "x" }).pipe(Effect.exit),
        );
        assert.strictEqual(missingParent.code, "not_found");
        const spills = codeModeThreadDirs(stateDir, testThreadId).spills;
        const readOnly = failureOf(
          yield* fs
            .write(ctx, { path: NodePath.join(spills, "x.json"), content: "{}" })
            .pipe(Effect.exit),
        );
        assert.strictEqual(readOnly.reason, "read_only_root");
      }),
    ),
  );

  it.effect("canon 50 R3: a refused descendant fails the whole remove and deletes nothing", () =>
    withFs([{ behavior: "deny", rule: "Edit(src/secrets/**)" }], ({ root, fs }) =>
      Effect.gen(function* () {
        const ctx = ctxAt(root);
        yield* tree(root, {
          "src/a.ts": "a",
          "src/deep/b/c.ts": "c",
          "src/secrets/a.txt": "s",
          "hooked/.husky/pre-push": "exit 0",
          "hooked/x.ts": "x",
          "free/x/y.ts": "y",
        });
        const denied = failureOf(
          yield* fs.remove(ctx, { path: "src", recursive: true }).pipe(Effect.exit),
        );
        assert.strictEqual(denied.reason, "denied_by_rule");
        assert.deepStrictEqual(denied.data, { path: NodePath.join(root, "src/secrets/a.txt") });
        for (const file of ["src/a.ts", "src/deep/b/c.ts", "src/secrets/a.txt"]) {
          assert.isTrue(exists(NodePath.join(root, file)), file);
        }

        // .husky is protected at the workspace root, so remove a tree that holds one there.
        const hooked = failureOf(
          yield* fs
            .remove(
              testExecContext("return 1;", {
                cwd: NodePath.join(root, "hooked"),
                provider: "claude",
              }),
              {
                path: ".",
                recursive: true,
              },
            )
            .pipe(Effect.exit),
        );
        assert.strictEqual(hooked.reason, "protected_path");
        assert.isTrue(exists(NodePath.join(root, "hooked/x.ts")));

        assert.deepStrictEqual(yield* fs.remove(ctx, { path: "free", recursive: true }), {
          removed: 3,
        });
        assert.isFalse(exists(NodePath.join(root, "free")));
        const notEmpty = failureOf(yield* fs.remove(ctx, { path: "src/deep" }).pipe(Effect.exit));
        assert.strictEqual(notEmpty.code, "conflict");
      }),
    ),
  );

  it.effect(
    "canon 50 R3: a recursive remove deletes a link to an outside file, not its target",
    () =>
      withFs([], ({ root, fs }) =>
        Effect.gen(function* () {
          const files = yield* FileSystem.FileSystem;
          const outside = NodeFS.realpathSync(
            yield* files.makeTempDirectoryScoped({ prefix: "oni-fs-outside-" }),
          );
          const ctx = ctxAt(root);
          yield* tree(root, { "dir/a.txt": "a" });
          yield* tree(outside, { "keep.txt": "k" });
          NodeFS.symlinkSync(NodePath.join(outside, "keep.txt"), NodePath.join(root, "dir/link"));
          assert.deepStrictEqual(yield* fs.remove(ctx, { path: "dir", recursive: true }), {
            removed: 3,
          });
          assert.isFalse(exists(NodePath.join(root, "dir")));
          assert.isTrue(exists(NodePath.join(outside, "keep.txt")));
        }),
      ),
  );
});
