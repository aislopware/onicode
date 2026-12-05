// @effect-diagnostics nodeBuiltinImport:off - symlink fixtures.
// @effect-diagnostics processEnvInEffect:off - HubPolicy reads $HOME at build, as Claude does.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OniError, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import { testExecContext, testThreadId } from "./codeModeTestkit.ts";
import type { ClaudeRules } from "./directCallDisposition.ts";
import * as HubPolicy from "./HubPolicy.ts";

const reasonOf = (exit: Exit.Exit<string, OniError>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" ? [reason.error.reason] : [],
      )[0]
    : "allowed";

/** A workspace that is also `$HOME`, so `~/` and `userSettings` rules land inside it. */
const withWorkspace = <A, E, R extends Path.Path | FileSystem.FileSystem = never>(
  body: (input: {
    readonly root: string;
    readonly policy: HubPolicy.HubPolicy["Service"];
    readonly rules: ClaudeRuleCache.ClaudeRuleCache["Service"];
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "code-mode-policy-" });
    const previousHome = process.env.HOME;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.HOME = root;
      }),
      () =>
        Effect.sync(() => {
          process.env.HOME = previousHome;
        }),
    );
    const layer = Layer.mergeAll(HubPolicy.layer, ClaudeRuleCache.layer).pipe(
      Layer.provideMerge(ClaudeRuleCache.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "code-mode-policy-state" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const policy = yield* HubPolicy.HubPolicy;
      const rules = yield* ClaudeRuleCache.ClaudeRuleCache;
      const config = yield* ServerConfig.ServerConfig;
      return yield* body({ root, policy, rules, stateDir: config.stateDir });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const claudeCtx = (root: string) =>
  testExecContext("return 1;", { cwd: root, provider: "claude", extraRoots: [] });

describe("HubPolicy.confineRead", () => {
  it.effect("refuses paths Claude's Read deny rules cover", () =>
    withWorkspace(({ root, policy, rules }) =>
      Effect.gen(function* () {
        const ctx = claudeCtx(root);
        const table: ReadonlyArray<readonly [ClaudeRules[number], string, string]> = [
          [
            { behavior: "deny", rule: `Read(/${root}/secret/**)` },
            "secret/a.txt",
            "denied_by_rule",
          ],
          [{ behavior: "deny", rule: "Read(~/x)" }, "x/y.txt", "denied_by_rule"],
          [
            { behavior: "deny", rule: "Read(/p)", source: "projectSettings" },
            "p/q.txt",
            "denied_by_rule",
          ],
          [
            { behavior: "deny", rule: "Read(/x)", source: "userSettings" },
            ".claude/x",
            "denied_by_rule",
          ],
          [{ behavior: "deny", rule: "Read(/x)", source: "userSettings" }, "x", "allowed"],
          [{ behavior: "deny", rule: "Read(.env)" }, "a/b/.env", "denied_by_rule"],
          [{ behavior: "deny", rule: "Read(.env)", notInEffect: true }, ".env", "allowed"],
          [{ behavior: "deny", rule: "Read(!.env)" }, ".env", "denied_by_rule"],
          [{ behavior: "ask", rule: "Read(.env)" }, ".env", "allowed"],
          [{ behavior: "deny", rule: "Edit(.env)" }, ".env", "allowed"],
        ];
        for (const [rule, path, expected] of table) {
          yield* rules.refresh(testThreadId, Effect.succeed([rule]));
          const exit = yield* policy.confineRead(ctx, path).pipe(Effect.exit);
          assert.strictEqual(reasonOf(exit), expected, `${rule.rule} on ${path}`);
        }
      }),
    ),
  );

  it.effect("refuses a symlink whose real path a rule covers, and unreadable rules", () =>
    withWorkspace(({ root, policy, rules }) =>
      Effect.gen(function* () {
        const ctx = claudeCtx(root);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(`${root}/private`, { recursive: true });
          await NodeFSP.writeFile(`${root}/private/key.txt`, "k");
          await NodeFSP.symlink(`${root}/private/key.txt`, `${root}/link.txt`);
        });
        yield* rules.refresh(
          testThreadId,
          Effect.succeed([{ behavior: "deny", rule: "Read(private/**)" }]),
        );
        assert.strictEqual(
          reasonOf(yield* policy.confineRead(ctx, "link.txt").pipe(Effect.exit)),
          "denied_by_rule",
        );
        yield* rules.refresh(testThreadId, Effect.fail("no rules"));
        assert.strictEqual(
          reasonOf(yield* policy.confineRead(ctx, "ok.txt").pipe(Effect.exit)),
          "denied_by_rule",
        );
      }),
    ),
  );

  it.effect("agy ignores Claude rules", () =>
    withWorkspace(({ root, policy, rules }) =>
      Effect.gen(function* () {
        yield* rules.refresh(
          testThreadId,
          Effect.succeed([{ behavior: "deny", rule: "Read(.env)" }]),
        );
        const ctx = testExecContext("return 1;", { cwd: root, provider: "antigravity" });
        assert.strictEqual(
          reasonOf(yield* policy.confineRead(ctx, ".env").pipe(Effect.exit)),
          "allowed",
        );
      }),
    ),
  );

  it.effect("confines to the workspace, its own code-mode dirs and away from server state", () =>
    withWorkspace(({ root, policy, rules, stateDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* rules.refresh(testThreadId, Effect.succeed([]));
        const ctx = claudeCtx(path.join(root, "repo"));
        const own = codeModeThreadDirs(stateDir, testThreadId);
        const other = codeModeThreadDirs(stateDir, ThreadId.make("another-thread"));
        const table: ReadonlyArray<readonly [string, string]> = [
          [path.join(root, "repo", "src", "a.ts"), "allowed"],
          [path.join(own.spills, "x.json"), "allowed"],
          [path.join(own.media, "img.png"), "allowed"],
          [path.join(other.spills, "x.json"), "other_thread_path"],
          [path.join(stateDir, "settings.json"), "server_internal_path"],
          [path.join(stateDir, "providers", "claude", "creds"), "server_internal_path"],
          ["/etc/hosts", "outside_roots"],
        ];
        for (const [target, expected] of table) {
          assert.strictEqual(
            reasonOf(yield* policy.confineRead(ctx, target).pipe(Effect.exit)),
            expected,
            target,
          );
        }
      }),
    ),
  );
});

describe("HubPolicy.check", () => {
  it.effect("refuses every write in the read-only step", () =>
    withWorkspace(({ root, policy }) =>
      Effect.gen(function* () {
        const exit = yield* policy
          .check(
            claudeCtx(root),
            {
              op: "oni.threads.send",
              tool: "oni_thread_send",
              server: "onicode",
              access: "write",
              directOnly: false,
              inputSchema: Schema.Struct({}),
            },
            {},
          )
          .pipe(
            Effect.exit,
            Effect.map((result) => Exit.map(result, () => "")),
          );
        assert.strictEqual(reasonOf(exit), "read_only_step");
      }),
    ),
  );
});
