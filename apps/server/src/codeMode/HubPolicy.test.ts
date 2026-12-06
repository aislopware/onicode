// @effect-diagnostics nodeBuiltinImport:off - symlink fixtures.
// @effect-diagnostics processEnvInEffect:off - HubPolicy reads $HOME at build, as Claude does.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OniError, ThreadId } from "@onicode/contracts";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import { makeCells } from "./CodeModeContext.ts";
import {
  testExecContext,
  testLiveThread,
  type TestLiveThread,
  testLiveThreadLayer,
  testThreadId,
} from "./codeModeTestkit.ts";
import type { ClaudeRules } from "./directCallDisposition.ts";
import * as HubPolicy from "./HubPolicy.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import { FETCH_READ_OP } from "./taint.ts";
import * as CodeModeServerAllows from "./upstream/CodeModeServerAllows.ts";

const reasonOf = (exit: Exit.Exit<string, OniError>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" ? [reason.error.reason] : [],
      )[0]
    : "allowed";

/** A workspace that is also `$HOME`, so `~/` and `userSettings` rules land inside it. */
const withWorkspace = <
  A,
  E,
  R extends Path.Path | FileSystem.FileSystem | GitVcsDriver.GitVcsDriver = never,
>(
  body: (input: {
    readonly root: string;
    readonly policy: HubPolicy.HubPolicy["Service"];
    readonly rules: ClaudeRuleCache.ClaudeRuleCache["Service"];
    readonly allows: CodeModeServerAllows.CodeModeServerAllows["Service"];
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
  live: TestLiveThread = testLiveThread(),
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
        CodeModeServerAllows.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provideMerge(testLiveThreadLayer(live)),
      Layer.provideMerge(
        Layer.mock(McpProviderSessions)({
          liveSessionMode: () => Effect.sync(() => live.sessionMode),
        }),
      ),
      Layer.provideMerge(
        ServerConfig.layerTest(root, { prefix: "code-mode-policy-state" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const policy = yield* HubPolicy.HubPolicy;
      const rules = yield* ClaudeRuleCache.ClaudeRuleCache;
      const config = yield* ServerConfig.ServerConfig;
      const allows = yield* CodeModeServerAllows.CodeModeServerAllows;
      return yield* body({ root, policy, rules, allows, stateDir: config.stateDir });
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
          yield* rules.refresh(testThreadId, Effect.succeed({ rules: [rule] }));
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
          Effect.succeed({ rules: [{ behavior: "deny", rule: "Read(private/**)" }] }),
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
          Effect.succeed({ rules: [{ behavior: "deny", rule: "Read(.env)" }] }),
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
        yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
        const ctx = claudeCtx(path.join(root, "repo"));
        const own = codeModeThreadDirs(stateDir, testThreadId);
        const other = codeModeThreadDirs(stateDir, ThreadId.make("another-thread"));
        const table: ReadonlyArray<readonly [string, string]> = [
          [path.join(root, "repo", "src", "a.ts"), "allowed"],
          [path.join(own.spills, "x.json"), "allowed"],
          [path.join(own.media, "img.png"), "allowed"],
          [path.join(own.mcpDocs, "index.d.ts"), "allowed"],
          [path.join(other.spills, "x.json"), "other_thread_path"],
          [path.join(other.mcpDocs, "mcp-linear.d.ts"), "other_thread_path"],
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

const writeOp = {
  op: "oni.fs.write",
  tool: "oni.fs.write",
  server: "onicode",
  access: "write",
  taint: "none",
  directOnly: false,
  directEquivalent: "Edit",
  inputSchema: Schema.Struct({}),
} as const;

describe("HubPolicy.check", () => {
  it.effect("lets plan write only on the user's card", () =>
    withWorkspace(({ root, policy, rules }) =>
      Effect.gen(function* () {
        yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
        const inPlan = (source: "parity" | "auto" | "user_card" | undefined) =>
          policy
            .check(
              testExecContext("return 1;", {
                cwd: root,
                provider: "claude",
                policy: { runtimeMode: "full-access", interactionMode: "plan", cwd: root },
                ...(source === undefined
                  ? {}
                  : { grant: { source, approvedPushDigests: {}, dispositions: [] } }),
              }),
              writeOp,
              { path: "a.txt" },
            )
            .pipe(
              Effect.exit,
              Effect.map((result) => Exit.map(result, () => "")),
            );
        assert.strictEqual(reasonOf(yield* inPlan("user_card")), "allowed");
        assert.strictEqual(reasonOf(yield* inPlan("parity")), "plan_write_unapproved");
        assert.strictEqual(reasonOf(yield* inPlan(undefined)), "plan_write_unapproved");
      }),
    ),
  );

  it.effect(
    "agy runs an upstream read or write in plan or a read-only sandbox only on the user's card",
    () =>
      withWorkspace(({ root, policy }) =>
        Effect.gen(function* () {
          const plan = { runtimeMode: "full-access", interactionMode: "plan", cwd: root } as const;
          const readOnly = {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: root,
            sandboxPolicy: { type: "readOnly" },
          } as const;
          const rows = [
            [plan, upstreamRead, "user_card", "allowed"],
            [plan, upstreamRead, "parity", "plan_write_unapproved"],
            [readOnly, upstreamRead, undefined, "plan_write_unapproved"],
            [readOnly, upstreamWrite, "user_card", "allowed"],
            [{ ...readOnly, sandboxPolicy: undefined }, upstreamRead, undefined, "allowed"],
          ] as const;
          for (const [turnPolicy, op, source, expected] of rows) {
            const ctx = testExecContext("return 1;", {
              cwd: root,
              provider: "antigravity",
              policy: turnPolicy,
              ...(source === undefined
                ? {}
                : { grant: { source, approvedPushDigests: {}, dispositions: [] } }),
            });
            assert.strictEqual(yield* checkReason(policy, ctx, op), expected, `${op.op} ${source}`);
          }
        }),
      ),
  );
});

describe("HubPolicy.confineWrite", () => {
  it.effect("refuses Claude's file-edit and Read deny rules, and allows beside them", () =>
    withWorkspace(({ root, policy, rules }) =>
      Effect.gen(function* () {
        const ctx = claudeCtx(root);
        const table: ReadonlyArray<
          readonly [ClaudeRules[number], string, string, onLinux?: string]
        > = [
          [{ behavior: "deny", rule: "Edit(./.env)" }, ".env", "denied_by_rule"],
          [{ behavior: "deny", rule: "Edit(./.env)" }, ".env.example", "allowed"],
          [{ behavior: "deny", rule: `Write(/${root}/out/**)` }, "out/a.txt", "denied_by_rule"],
          [{ behavior: "deny", rule: `Write(/${root}/out/**)` }, "src/a.txt", "allowed"],
          [
            { behavior: "deny", rule: "NotebookEdit(/x/**)", source: "projectSettings" },
            "x/n.ipynb",
            "denied_by_rule",
          ],
          [{ behavior: "deny", rule: "MultiEdit(src/**)" }, "src/a.ts", "denied_by_rule"],
          [{ behavior: "deny", rule: "Read(.env)" }, "a/.env", "denied_by_rule"],
          [{ behavior: "deny", rule: "Read(.env)" }, "a/env.txt", "allowed"],
          [{ behavior: "ask", rule: "Edit(.env)" }, ".env", "allowed"],
          [{ behavior: "deny", rule: "Bash(rm:*)" }, "rm.txt", "allowed"],
          // APFS and NTFS fold case, so there the same file under another case is denied too.
          [{ behavior: "deny", rule: "Edit(./.env)" }, ".ENV", "denied_by_rule", "allowed"],
          [
            { behavior: "deny", rule: `Write(/${root}/out/**)` },
            "OUT/a.txt",
            "denied_by_rule",
            "allowed",
          ],
          [{ behavior: "deny", rule: "Read(.env)" }, "a/.Env", "denied_by_rule", "allowed"],
        ];
        for (const platform of ["darwin", "win32", "linux"] as const) {
          for (const [rule, path, expected, onLinux = expected] of table) {
            yield* rules.refresh(testThreadId, Effect.succeed({ rules: [rule] }));
            const exit = yield* policy
              .confineWrite(ctx, path)
              .pipe(Effect.exit, Effect.provideService(HostProcess.Platform, platform));
            assert.strictEqual(
              reasonOf(exit),
              platform === "linux" ? onLinux : expected,
              `${platform}: ${rule.rule} on ${path}`,
            );
          }
        }
        // Win32 drops trailing dots and spaces and writes `::$DATA` to the file itself.
        yield* rules.refresh(
          testThreadId,
          Effect.succeed({ rules: [{ behavior: "deny", rule: "Edit(./.env)" }] }),
        );
        for (const path of [".env.", ".env ", ".env::$DATA"]) {
          for (const [platform, expected] of [
            ["win32", "denied_by_rule"],
            ["darwin", "allowed"],
          ] as const) {
            const exit = yield* policy
              .confineWrite(ctx, path, { noFollow: true })
              .pipe(Effect.exit, Effect.provideService(HostProcess.Platform, platform));
            assert.strictEqual(reasonOf(exit), expected, `${platform}: ${JSON.stringify(path)}`);
          }
        }
      }),
    ),
  );

  it.effect("refuses protected paths, the hooks directory, read-only roots and escapes", () =>
    withWorkspace(({ root, policy, rules, stateDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
        const repo = path.join(root, "repo");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(path.join(repo, "src"), { recursive: true });
          await NodeFSP.symlink("/etc", path.join(repo, "etc-link"));
          // Dangling links: a write follows them and creates their target.
          await NodeFSP.symlink(".mcp.json", path.join(repo, "notes.md"));
          await NodeFSP.symlink(
            path.join(repo, ".claude", "settings.local.json"),
            path.join(repo, "todo.md"),
          );
          await NodeFSP.symlink(path.join(root, "outside.txt"), path.join(repo, "out.md"));
          await NodeFSP.symlink("chain-b", path.join(repo, "chain-a"));
          await NodeFSP.symlink(path.join(root, "chained.txt"), path.join(repo, "chain-b"));
          await NodeFSP.symlink(path.join(root, "missing-dir"), path.join(repo, "dir-link"));
          await NodeFSP.mkdir(path.join(repo, "src", "deep"));
          await NodeFSP.symlink(path.join(repo, "src", "deep"), path.join(repo, "up"));
          // `..` resolves from the link's real directory, `src/deep`, not from `up`.
          await NodeFSP.symlink("../../.mcp.json", path.join(repo, "src", "deep", "rel"));
          await NodeFSP.symlink("loop-b", path.join(repo, "loop-a"));
          await NodeFSP.symlink("loop-a", path.join(repo, "loop-b"));
        });
        yield* git.execute({ operation: "test.init", cwd: repo, args: ["init", "-q"] });
        yield* git.execute({
          operation: "test.hooksPath",
          cwd: repo,
          args: ["config", "core.hooksPath", "tools/hooks"],
        });
        const nested = path.join(repo, "vendor", "nested");
        yield* Effect.promise(() => NodeFSP.mkdir(nested, { recursive: true }));
        yield* git.execute({ operation: "test.init", cwd: nested, args: ["init", "-q"] });
        yield* git.execute({
          operation: "test.hooksPath",
          cwd: nested,
          args: ["config", "core.hooksPath", "ci/hooks"],
        });
        const ctx = claudeCtx(repo);
        const own = codeModeThreadDirs(stateDir, testThreadId);
        const table: ReadonlyArray<readonly [string, string]> = [
          ["src/a.ts", "allowed"],
          [".claude/notes.md", "allowed"],
          [".claude/settings.local.json", "protected_path"],
          [".claude/hooks/check.sh", "protected_path"],
          [".claude/skills/x/SKILL.md", "protected_path"],
          [".agents/skills/x.md", "protected_path"],
          [".husky/pre-push", "protected_path"],
          [".gemini/settings.json", "protected_path"],
          [".git/config", "protected_path"],
          [".git/hooks/pre-push", "protected_path"],
          ["vendor/lib/.git/config", "protected_path"],
          [".mcp.json", "protected_path"],
          ["onicode.json", "protected_path"],
          ["src/onicode.json", "allowed"],
          ["tools/hooks/pre-push", "protected_path"],
          ["tools/other.sh", "allowed"],
          // APFS and NTFS fold case, and Win32 drops trailing dots, spaces and `::$DATA`.
          [".MCP.json", "protected_path"],
          [".Claude/Settings.json", "protected_path"],
          [".claude/Settings.local.json", "protected_path"],
          [".CLAUDE/HOOKS/check.sh", "protected_path"],
          [".GIT/config", "protected_path"],
          ["vendor/lib/.Git/config", "protected_path"],
          [".Husky/x", "protected_path"],
          [".GEMINI/settings.json", "protected_path"],
          ["ONICODE.JSON", "protected_path"],
          ["Tools/Hooks/pre-push", "protected_path"],
          [".mcp.json.", "protected_path"],
          [".mcp.json ", "protected_path"],
          [".mcp.json::$DATA", "protected_path"],
          [".git. /config", "protected_path"],
          [".husky:stream/pre-push", "protected_path"],
          [".Claude/Notes.md", "allowed"],
          // Claude's own edit tools ask for these too; `.claude`, `.agents`, `.husky` at any depth.
          [".vscode/tasks.json", "protected_path"],
          [".idea/workspace.xml", "protected_path"],
          [".gitmodules", "protected_path"],
          [".gitconfig", "protected_path"],
          [".zshrc", "protected_path"],
          [".bash_profile", "protected_path"],
          [".ripgreprc", "protected_path"],
          [".claude.json", "protected_path"],
          ["pkg/.claude/skills/x/SKILL.md", "protected_path"],
          ["pkg/.claude/settings.json", "protected_path"],
          ["pkg/.claude/notes.md", "allowed"],
          ["pkg/.husky/pre-commit", "protected_path"],
          ["pkg/.agents/x.md", "protected_path"],
          ["pkg/.VSCode/settings.json", "protected_path"],
          ["pkg/.mcp.json", "protected_path"],
          ["vendor/nested/ci/hooks/pre-push", "protected_path"],
          ["vendor/nested/ci/other.sh", "allowed"],
          ["etc-link/hosts", "outside_roots"],
          ["notes.md", "protected_path"],
          ["todo.md", "protected_path"],
          ["out.md", "outside_roots"],
          ["chain-a", "outside_roots"],
          ["dir-link/new.txt", "outside_roots"],
          ["up/rel", "protected_path"],
          ["loop-a", "outside_roots"],
          [path.join(own.spills, "x.json"), "read_only_root"],
          [path.join(own.mcpDocs, "index.d.ts"), "read_only_root"],
          [path.join(stateDir, "settings.json"), "server_internal_path"],
        ];
        for (const [target, expected] of table) {
          assert.strictEqual(
            reasonOf(yield* policy.confineWrite(ctx, target).pipe(Effect.exit)),
            expected,
            target,
          );
        }
        // A link is checked where it is, not where it points.
        assert.strictEqual(
          reasonOf(
            yield* policy.confineWrite(ctx, "etc-link", { noFollow: true }).pipe(Effect.exit),
          ),
          "allowed",
        );
      }),
    ),
  );
});

const sendOp: OpMeta = {
  op: "oni.threads.send",
  tool: "oni_thread_send",
  server: "onicode",
  access: "write",
  taint: "sink",
  directOnly: false,
  inputSchema: Schema.Struct({}),
};
const commentOp: OpMeta = {
  ...sendOp,
  op: "oni.issues.comment",
  tool: "comment_on_issue",
};
const gotoOp: OpMeta = {
  ...sendOp,
  op: "browser.page.goto",
  tool: "browser.page.goto",
  server: "browser",
  taint: "both",
  sinkArgs: [0],
};
const planSafeOp: OpMeta = {
  ...sendOp,
  op: "oni.exec.stop",
  tool: "oni.exec.stop",
  access: "plan_safe",
  taint: "source",
};
const fetchOp: OpMeta = {
  ...sendOp,
  op: FETCH_READ_OP,
  tool: FETCH_READ_OP,
  access: "read",
  taint: "source",
};
const upstreamWrite: OpMeta = {
  op: "mcp.linear.create_issue",
  tool: "create_issue",
  server: "upstream",
  access: "write",
  taint: "both",
  directOnly: false,
  directEquivalent: "mcp__linear__create_issue",
  inputSchema: Schema.Struct({}),
};
const upstreamRead: OpMeta = {
  ...upstreamWrite,
  taint: "source",
  op: "mcp.linear.list_issues",
  tool: "list_issues",
  access: "read",
  directEquivalent: "mcp__linear__list_issues",
};

type Grant = NonNullable<ExecContext["grant"]>;

/** A background exec launched under `grant`; its cells start background. */
const backgroundCtx = (
  root: string,
  provider: ExecContext["provider"],
  grant: Grant | undefined,
  background = true,
) => {
  const cells = makeCells({ background, capabilities: new Set() });
  return testExecContext("return 1;", {
    cwd: root,
    provider,
    extraRoots: [],
    grant,
    isBackground: () => cells.background.value,
  });
};

const checkReason = (
  policy: HubPolicy.HubPolicy["Service"],
  ctx: ExecContext,
  op: OpMeta,
  args: unknown = {},
) =>
  policy.check(ctx, op, args).pipe(
    Effect.exit,
    Effect.map((exit) => reasonOf(Exit.map(exit, () => ""))),
  );

describe("HubPolicy live re-check (canon 43)", () => {
  it("covers a live ask only when it asked at launch and the grant still holds", () => {
    const rows: ReadonlyArray<
      readonly [
        Grant["source"] | undefined,
        "allow" | "ask",
        "allow" | "ask" | "deny",
        string,
        boolean,
      ]
    > = [
      ["parity", "allow", "allow", "default", true],
      ["parity", "allow", "ask", "default", false],
      ["parity", "ask", "ask", "default", false],
      ["user_card", "ask", "ask", "plan", true],
      ["user_card", "allow", "ask", "default", false],
      ["user_card", "ask", "deny", "default", false],
      ["auto", "ask", "ask", "auto", true],
      ["auto", "ask", "ask", "default", false],
      ["auto", "allow", "ask", "auto", false],
      [undefined, "allow", "ask", "default", false],
      [undefined, "allow", "allow", "default", true],
    ];
    for (const [source, launch, live, liveMode, covered] of rows) {
      assert.strictEqual(
        HubPolicy.liveCallCovered({ live, launch, source, liveMode }),
        covered,
        `${source} ${launch} → ${live} in ${liveMode}`,
      );
    }
  });

  it("finds a call's launch disposition by op and origin, else the op's origin-less entry", () => {
    const grant: Grant = {
      source: "user_card",
      approvedPushDigests: {},
      dispositions: [
        { op: FETCH_READ_OP, origin: "https://a.example", disposition: "ask" },
        { op: FETCH_READ_OP, disposition: "allow" },
      ],
    };
    assert.strictEqual(
      HubPolicy.launchDisposition(grant, FETCH_READ_OP, "https://a.example"),
      "ask",
    );
    assert.strictEqual(
      HubPolicy.launchDisposition(grant, FETCH_READ_OP, "https://b.example"),
      "allow",
    );
    assert.strictEqual(HubPolicy.launchDisposition(undefined, FETCH_READ_OP, undefined), "allow");
  });

  const parity: Grant = {
    source: "parity",
    approvedPushDigests: {},
    dispositions: [{ op: sendOp.op, disposition: "allow" }],
  };

  it.effect(
    "a parity exec switched to plan fails its next write with mode_changed; stop still runs",
    () => {
      const live = testLiveThread();
      return withWorkspace(
        ({ root, policy, rules }) =>
          Effect.gen(function* () {
            yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
            const ctx = backgroundCtx(root, "claude", parity);
            assert.strictEqual(yield* checkReason(policy, ctx, sendOp), "allowed");
            live.interactionMode = "plan";
            assert.strictEqual(yield* checkReason(policy, ctx, sendOp), "mode_changed");
            assert.strictEqual(yield* checkReason(policy, ctx, planSafeOp), "allowed");
          }),
        live,
      );
    },
  );

  it.effect("a user_card exec keeps an entry that asked at launch, not one that was allow", () => {
    const live = testLiveThread({ interactionMode: "plan" });
    return withWorkspace(
      ({ root, policy, rules }) =>
        Effect.gen(function* () {
          yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
          const asked = backgroundCtx(root, "claude", {
            ...parity,
            source: "user_card",
            dispositions: [{ op: sendOp.op, disposition: "ask" }],
          });
          assert.strictEqual(yield* checkReason(policy, asked, sendOp), "allowed");
          const allowed = backgroundCtx(root, "claude", { ...parity, source: "user_card" });
          assert.strictEqual(yield* checkReason(policy, allowed, sendOp), "mode_changed");
        }),
      live,
    );
  });

  it.effect("an auto grant covers its ask entry only while Claude stays in auto", () => {
    const live = testLiveThread({ runtimeMode: "auto" });
    const url = "https://example.com/data";
    return withWorkspace(
      ({ root, policy, rules }) =>
        Effect.gen(function* () {
          yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
          const ctx = backgroundCtx(root, "claude", {
            source: "auto",
            approvedPushDigests: {},
            dispositions: [
              { op: FETCH_READ_OP, origin: "https://example.com", disposition: "ask" },
            ],
          });
          assert.strictEqual(yield* checkReason(policy, ctx, fetchOp, { url }), "allowed");
          live.runtimeMode = "approval-required";
          assert.strictEqual(yield* checkReason(policy, ctx, fetchOp, { url }), "mode_changed");
        }),
      live,
    );
  });

  it.effect("the agy guard path never covers ask; a tightened ceiling fails mode_changed", () => {
    const live = testLiveThread();
    return withWorkspace(
      ({ root, policy, rules }) =>
        Effect.gen(function* () {
          yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
          const agy = backgroundCtx(root, "antigravity", undefined);
          assert.strictEqual(yield* checkReason(policy, agy, sendOp), "allowed");
          live.runtimeMode = "approval-required";
          assert.strictEqual(yield* checkReason(policy, agy, sendOp), "mode_changed");
          live.runtimeMode = "full-access";
          live.aboveCeiling = true;
          const claude = backgroundCtx(root, "claude", parity);
          assert.strictEqual(yield* checkReason(policy, claude, sendOp), "mode_changed");
        }),
      live,
    );
  });

  it.effect.each([
    ["claude", "approval-required"],
    ["antigravity", "auto"],
  ] as const)(
    "a %s exec that reads untrusted content stops publishing once the mode leaves full access",
    ([provider, dropped]) => {
      const live = testLiveThread();
      const launched: Grant = {
        source: "parity",
        approvedPushDigests: {},
        dispositions: [{ op: commentOp.op, disposition: "allow" }],
      };
      return withWorkspace(
        ({ root, policy, rules }) =>
          Effect.gen(function* () {
            yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
            // Its navigation passes a constant URL, so the expansion counted only the comment.
            const tainted = {
              ...backgroundCtx(root, provider, provider === "claude" ? launched : undefined),
              readsUntrusted: true,
              sinks: new Set([commentOp.op]),
            };
            const clean = backgroundCtx(
              root,
              provider,
              provider === "claude" ? launched : undefined,
            );
            assert.strictEqual(yield* checkReason(policy, tainted, commentOp), "allowed");
            live.runtimeMode = dropped;
            // A fresh boundary in this mode would ask for the publish, so the launch no longer covers it.
            assert.strictEqual(yield* checkReason(policy, tainted, commentOp), "mode_changed");
            assert.strictEqual(yield* checkReason(policy, tainted, gotoOp), "allowed");
            assert.strictEqual(yield* checkReason(policy, clean, commentOp), "allowed");
          }),
        live,
      );
    },
  );

  it.effect("an agy file write stops once its Auto session falls back to default", () => {
    const live = testLiveThread({ runtimeMode: "auto", sessionMode: "auto" });
    return withWorkspace(
      ({ root, policy }) =>
        Effect.gen(function* () {
          const ctx = backgroundCtx(root, "antigravity", undefined);
          const args = { path: "notes.md" };
          assert.strictEqual(yield* checkReason(policy, ctx, writeOp, args), "allowed");
          live.sessionMode = "default";
          assert.strictEqual(yield* checkReason(policy, ctx, writeOp, args), "mode_changed");
        }),
      live,
    );
  });

  it.effect("a foreground exec keeps its turn's policy", () => {
    const live = testLiveThread({ interactionMode: "plan", aboveCeiling: true });
    return withWorkspace(
      ({ root, policy, rules }) =>
        Effect.gen(function* () {
          yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
          const ctx = backgroundCtx(root, "claude", parity, false);
          assert.strictEqual(yield* checkReason(policy, ctx, sendOp), "allowed");
        }),
      live,
    );
  });

  it.effect.each(["claude", "antigravity"] as const)(
    "a revoked server allow fails the next call of an exec launched under it: %s",
    (provider) => {
      const live = testLiveThread({ runtimeMode: "approval-required" });
      return withWorkspace(
        ({ root, policy, rules, allows }) =>
          Effect.gen(function* () {
            yield* rules.refresh(testThreadId, Effect.succeed({ rules: [] }));
            yield* allows.add(testThreadId, ["linear"]);
            const underAllow = backgroundCtx(root, provider, {
              source: "parity",
              approvedPushDigests: {},
              dispositions: [{ op: upstreamWrite.op, disposition: "allow" }],
            });
            // The script whose card added the allow asked at launch, and the person approved it.
            const fromCard = backgroundCtx(root, provider, {
              source: "user_card",
              approvedPushDigests: {},
              dispositions: [{ op: upstreamWrite.op, disposition: "ask" }],
            });
            assert.strictEqual(yield* checkReason(policy, underAllow, upstreamWrite), "allowed");
            yield* allows.revoke(testThreadId, "linear");
            assert.strictEqual(
              yield* checkReason(policy, underAllow, upstreamWrite),
              "mode_changed",
            );
            assert.strictEqual(yield* checkReason(policy, fromCard, upstreamWrite), "allowed");
          }),
        live,
      );
    },
  );
});
