// @effect-diagnostics nodeBuiltinImport:off - drives the real Claude CLI against a local fake Messages API.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  createSdkMcpServer,
  type PermissionMode,
  type Query,
  query,
  type SDKMessage,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import type { RuntimeMode } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { z } from "zod";

import {
  CLAUDE_CODE_MODE_ALLOWED_TOOLS,
  claudeCodeModeDirectoryRules,
} from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import {
  type ClaudeRules,
  claudeHookMayDefer,
  claudePathRuleMatches,
  directCallDisposition,
  type DispositionOp,
} from "./directCallDisposition.ts";

/*
 * Nightly only: set ORACLE_CLAUDE_CLI to the CLI binary of the version the pinned Agent SDK
 * ships (`claudeCodeVersion` in its package.json), as nightly-quality.yml does.
 */
const CLI = process.env.ORACLE_CLAUDE_CLI;
const PATH = process.env.PATH ?? "";
// The SDK's exports map hides package.json; its entry sits at the package root.
const sdkManifest = JSON.parse(
  NodeFS.readFileSync(
    NodePath.join(
      NodePath.dirname(
        NodeModule.createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
      ),
      "package.json",
    ),
    "utf8",
  ),
) as { readonly claudeCodeVersion: string };

type Outcome = "allow" | "ask" | "deny";

interface Dirs {
  readonly home: string;
  readonly cwd: string;
  readonly extra: string;
}

interface Step {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

interface Run {
  readonly mode: PermissionMode;
  readonly steps: ReadonlyArray<Step>;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly settingsFile?: { readonly source: "user" | "project"; readonly content: unknown };
  /** A PreToolUse hook on run_code that answers `{}`, as Onicode's hook does to defer to `auto`. */
  readonly deferRunCode?: boolean;
}

interface RunResult {
  /** Per step, in order. */
  readonly outcomes: ReadonlyArray<Outcome>;
  readonly results: ReadonlyArray<string>;
  readonly hookCalls: number;
  readonly rules: unknown;
}

const realTemp = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

const sse = (content: Step | string, index: number) => {
  const block =
    typeof content === "string"
      ? { start: { type: "text", text: "" }, delta: { type: "text_delta", text: content } }
      : {
          start: { type: "tool_use", id: `toolu_${index}`, name: content.name, input: {} },
          delta: { type: "input_json_delta", partial_json: JSON.stringify(content.input) },
        };
  const events: ReadonlyArray<readonly [string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: `msg_${index}`,
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: block.start }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: block.delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: typeof content === "string" ? "end_turn" : "tool_use" },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
};

/** Plays `steps` as the model: one tool call per main-loop request, then a closing text. */
const fakeMessagesApi = (steps: ReadonlyArray<Step>) => {
  let next = 0;
  return NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const parsed = JSON.parse(body) as { readonly tools?: ReadonlyArray<unknown> };
      const main = (parsed.tools ?? []).length > 0;
      const step = main && next < steps.length ? steps[next] : undefined;
      next += step === undefined ? 0 : 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse(step ?? "done", next));
    });
  });
};

const textOf = (content: unknown) =>
  typeof content === "string" ? content : JSON.stringify(content ?? "");

const runCli = (cli: string, build: (dirs: Dirs) => Run): Effect.Effect<RunResult> =>
  Effect.promise(async () => {
    const dirs: Dirs = {
      home: realTemp("oni-cli-oracle-home-"),
      cwd: realTemp("oni-cli-oracle-cwd-"),
      extra: realTemp("oni-cli-oracle-extra-"),
    };
    NodeFS.writeFileSync(NodePath.join(dirs.cwd, "a.txt"), "a\n");
    NodeFS.writeFileSync(NodePath.join(dirs.extra, "b.txt"), "a\n");
    const run = build(dirs);
    const configDir = NodePath.join(dirs.home, ".claude");
    NodeFS.mkdirSync(configDir, { recursive: true });
    if (run.settingsFile !== undefined) {
      const dir =
        run.settingsFile.source === "user" ? configDir : NodePath.join(dirs.cwd, ".claude");
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "settings.json"),
        JSON.stringify(run.settingsFile.content),
      );
    }
    const server = fakeMessagesApi(run.steps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const asked = new Set<string>();
    const ran = new Set<string>();
    const mcpTool = (name: string, readOnlyHint: boolean) =>
      tool(
        name,
        name,
        { code: z.string().optional() },
        async () => {
          ran.add(`mcp__onicode__${name}`);
          return { content: [{ type: "text" as const, text: "ok" }] };
        },
        { annotations: { readOnlyHint } },
      );
    let hookCalls = 0;
    let rules: unknown;
    const results = new Map<string, { readonly text: string; readonly isError: boolean }>();
    const session: Query = query({
      prompt: "go",
      options: {
        pathToClaudeCodeExecutable: cli,
        cwd: dirs.cwd,
        model: "claude-haiku-5-5",
        permissionMode: run.mode,
        ...(run.mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        additionalDirectories: [dirs.extra],
        settingSources: run.settingsFile === undefined ? [] : [run.settingsFile.source],
        ...(run.settings === undefined ? {} : { settings: run.settings }),
        allowedTools: [...(run.allowedTools ?? CLAUDE_CODE_MODE_ALLOWED_TOOLS)],
        mcpServers: {
          onicode: createSdkMcpServer({
            name: "onicode",
            tools: [
              mcpTool("oni_thread_list", true),
              mcpTool("oni_theme_set", false),
              mcpTool("run_code", false),
            ],
          }),
        },
        ...(run.deferRunCode === true
          ? {
              hooks: {
                PreToolUse: [
                  {
                    matcher: "mcp__onicode__run_code",
                    hooks: [
                      async () => {
                        hookCalls += 1;
                        return {};
                      },
                    ],
                  },
                ],
              },
            }
          : {}),
        canUseTool: async (name) => {
          asked.add(name);
          return { behavior: "deny", message: "declined by the oracle" };
        },
        env: {
          PATH,
          HOME: dirs.home,
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          ANTHROPIC_API_KEY: "sk-ant-oracle",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      },
    });
    try {
      for await (const message of session as AsyncIterable<SDKMessage>) {
        if (message.type === "system" && message.subtype === "init") {
          const send = Reflect.get(session, "request") as (request: unknown) => Promise<unknown>;
          rules = await send.call(session, { subtype: "list_permission_rules" });
        }
        if (message.type !== "user" || !Array.isArray(message.message.content)) continue;
        for (const block of message.message.content) {
          if (block.type !== "tool_result") continue;
          results.set(block.tool_use_id, {
            text: textOf(block.content),
            isError: block.is_error === true,
          });
        }
      }
    } finally {
      server.close();
      for (const dir of Object.values(dirs)) NodeFS.rmSync(dir, { recursive: true, force: true });
    }
    const outcomes = run.steps.map((step, index): Outcome => {
      if (asked.has(step.name)) return "ask";
      const result = results.get(`toolu_${index + 1}`);
      const succeeded = step.name.startsWith("mcp__")
        ? ran.has(step.name)
        : result?.isError === false;
      return succeeded ? "allow" : "deny";
    });
    return {
      outcomes,
      results: run.steps.map((_, index) => results.get(`toolu_${index + 1}`)?.text ?? ""),
      hookCalls,
      rules,
    };
  });

const runtimeModeOf: Record<string, RuntimeMode> = {
  default: "approval-required",
  plan: "approval-required",
  dontAsk: "approval-required",
  acceptEdits: "auto-accept-edits",
  auto: "auto",
  bypassPermissions: "full-access",
};

const modelDisposition = (mode: PermissionMode, rules: ClaudeRules, op: DispositionOp) =>
  directCallDisposition({
    caller: "code",
    provider: "claude",
    policy: {
      runtimeMode: runtimeModeOf[mode] ?? "approval-required",
      interactionMode: mode === "plan" ? "plan" : "default",
      approvalPolicy: undefined,
      sandboxPolicy: undefined,
    },
    liveMode: mode,
    rules,
    writesEnabled: true,
    op,
  });

const MODES: ReadonlyArray<PermissionMode> = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "bypassPermissions",
  "dontAsk",
];

const catalogueOp = (tool: string) => {
  const op = CODE_MODE_OP_CATALOGUE.find((row) => row.tool === tool && row.server === "onicode");
  if (op === undefined) throw new Error(`no catalogue op for ${tool}`);
  return op;
};

const readOrEdit = (file: string): ReadonlyArray<Step> => [
  { name: "Read", input: { file_path: file } },
  { name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } },
];

const cliVersion = (cli: string) =>
  NodeChildProcess.execFileSync(cli, ["--version"], { encoding: "utf8" }).trim();

describe.skipIf(CLI === undefined)("directCallDisposition against the real Claude CLI", () => {
  const cli = CLI ?? "";

  it("runs the CLI the pinned Agent SDK ships", () => {
    assert.isTrue(
      cliVersion(cli).startsWith(`${sdkManifest.claudeCodeVersion} `),
      `ORACLE_CLAUDE_CLI is ${cliVersion(cli)}, the SDK ships ${sdkManifest.claudeCodeVersion}`,
    );
  });

  it.live("allows a direct Onicode call unasked exactly where row 8 allows it", () =>
    Effect.gen(function* () {
      const tables: ReadonlyArray<ClaudeRules> = [
        [],
        [{ behavior: "ask", rule: "mcp__onicode__oni_theme_set", source: "flagSettings" }],
        [{ behavior: "deny", rule: "mcp__onicode__oni_thread_list", source: "flagSettings" }],
        [{ behavior: "ask", rule: "mcp__onicode", source: "flagSettings" }],
      ];
      const ops = [catalogueOp("oni_thread_list"), catalogueOp("oni_theme_set")];
      const cases = MODES.flatMap((mode) =>
        tables.flatMap((rules) => ops.map((op) => ({ mode, rules, op }))),
      );
      const mismatches = yield* Effect.forEach(
        cases,
        ({ mode, rules, op }) =>
          runCli(cli, () => ({
            mode,
            steps: [{ name: `mcp__onicode__${op.tool}`, input: {} }],
            settings: {
              permissions: {
                ask: rules.filter((r) => r.behavior === "ask").map((r) => r.rule),
                deny: rules.filter((r) => r.behavior === "deny").map((r) => r.rule),
              },
            },
          })).pipe(
            Effect.map(({ outcomes: [cliOutcome] }) => {
              const model = modelDisposition(mode, rules, op);
              return (cliOutcome === "allow") === (model === "allow")
                ? []
                : [
                    `${mode} ${op.tool} ${JSON.stringify(rules)}: CLI ${cliOutcome}, row 8 ${model}`,
                  ];
            }),
          ),
        { concurrency: 4 },
      );
      assert.deepStrictEqual(mismatches.flat(), []);
    }),
  );

  it.live("canon 42: a native Edit in cwd takes the mode's own answer, as row 7a says", () =>
    Effect.gen(function* () {
      // The code-mode stand-in for Claude's Edit; row 7a gives it the CLI's own answer.
      const editStandIn: DispositionOp = {
        op: "oni.fs.write",
        server: "onicode",
        tool: "oni_fs_write",
        access: "write",
        directOnly: false,
        directEquivalent: "Edit",
      };
      const observed = yield* Effect.forEach(
        MODES,
        (mode) =>
          runCli(cli, ({ cwd }) => ({ mode, steps: readOrEdit(NodePath.join(cwd, "a.txt")) })).pipe(
            Effect.map(({ outcomes }) => [
              mode,
              outcomes[1],
              modelDisposition(mode, [], editStandIn),
            ]),
          ),
        { concurrency: 4 },
      );
      assert.deepStrictEqual(
        observed.map(([mode, cliOutcome]) => [mode, cliOutcome]),
        [
          ["default", "ask"],
          ["acceptEdits", "allow"],
          ["plan", "ask"],
          ["auto", "allow"],
          ["bypassPermissions", "allow"],
          ["dontAsk", "deny"],
        ],
      );
      for (const [mode, cliOutcome, model] of observed) assert.strictEqual(model, cliOutcome, mode);
    }),
  );

  it.live("canon 50: in auto, a native Edit under an extra root runs unasked", () =>
    Effect.gen(function* () {
      // Pinned: if this changes, re-read row 7a's extraRoots note (the row stays `allow`).
      const { outcomes } = yield* runCli(cli, ({ extra }) => ({
        mode: "auto",
        steps: readOrEdit(NodePath.join(extra, "b.txt")),
      }));
      assert.deepStrictEqual(outcomes, ["allow", "allow"]);
    }),
  );

  it.live("canon 44: a deferred script goes to auto's check; an allow rule skips the check", () =>
    Effect.gen(function* () {
      const script: Step = { name: "mcp__onicode__run_code", input: { code: "1" } };
      // The CLI's auto check runs on Anthropic's server, so a fake API has none: the CLI denies.
      const deferred = yield* runCli(cli, () => ({
        mode: "auto",
        steps: [script],
        deferRunCode: true,
      }));
      assert.strictEqual(deferred.hookCalls, 1);
      assert.deepStrictEqual(deferred.outcomes, ["deny"]);
      assert.include(deferred.results[0], "Auto mode is unavailable");
      assert.isTrue(claudeHookMayDefer({ liveMode: "auto", rules: "none", ops: [] }));

      const allowed = yield* runCli(cli, () => ({
        mode: "auto",
        steps: [script],
        deferRunCode: true,
        allowedTools: ["mcp__onicode__*"],
      }));
      assert.deepStrictEqual(allowed.outcomes, ["allow"]);
      assert.isFalse(
        claudeHookMayDefer({
          liveMode: "auto",
          rules: [{ behavior: "allow", rule: "mcp__onicode__*" }],
          ops: [],
        }),
      );
    }),
  );

  it.live(
    "canon 48 m7: Onicode's spill-dir deny rules hold, and path rules match as the CLI's",
    () =>
      Effect.gen(function* () {
        let deny: ReadonlyArray<string> = [];
        const spill = yield* runCli(cli, ({ extra }) => {
          const spills = NodePath.join(extra, "spills");
          NodeFS.mkdirSync(spills);
          ({ deny } = claudeCodeModeDirectoryRules({ docs: spills, spills, media: spills }, []));
          return {
            mode: "bypassPermissions",
            settings: { permissions: { deny } },
            steps: [
              { name: "Write", input: { file_path: NodePath.join(spills, "x.txt"), content: "x" } },
              {
                name: "Write",
                input: { file_path: NodePath.join(extra, "beside.txt"), content: "x" },
              },
            ],
          };
        });
        assert.deepStrictEqual(spill.outcomes, ["deny", "allow"]);
        const listed = (
          spill.rules as {
            readonly response: {
              readonly state: { readonly rules: ReadonlyArray<Record<string, unknown>> };
            };
          }
        ).response.state.rules
          .filter((rule) => rule.behavior === "deny")
          .map((rule) => rule.rule);
        assert.includeMembers(listed, [...deny]);

        // Pinned: the CLI checks a Write against Edit rules only, so Onicode's Edit rule is what holds.
        const writeOnly = yield* runCli(cli, ({ extra }) => ({
          mode: "bypassPermissions",
          settings: { permissions: { deny: [`Write(/${extra}/**)`] } },
          steps: [
            { name: "Write", input: { file_path: NodePath.join(extra, "x.txt"), content: "x" } },
          ],
        }));
        assert.deepStrictEqual(writeOnly.outcomes, ["allow"]);

        type Row = readonly [
          rule: string,
          source: "flag" | "user" | "project",
          path: (d: Dirs) => string,
        ];
        const rows: ReadonlyArray<Row> = [
          ["Edit(//EXTRA/out/**)", "flag", (d) => `${d.extra}/out/a.txt`],
          ["Edit(//EXTRA/out/**)", "flag", (d) => `${d.extra}/other/a.txt`],
          ["Edit(~/notes/**)", "flag", (d) => `${d.home}/notes/a.txt`],
          ["Edit(~/notes/**)", "flag", (d) => `${d.home}/other/a.txt`],
          ["Edit(/build/**)", "project", (d) => `${d.cwd}/build/a.txt`],
          ["Edit(/build/**)", "project", (d) => `${d.cwd}/src/build/a.txt`],
          ["Edit(/build/**)", "user", (d) => `${d.cwd}/build/a.txt`],
          ["Edit(/build/**)", "user", (d) => `${d.home}/.claude/build/a.txt`],
          ["Edit(*.log)", "flag", (d) => `${d.cwd}/sub/a.log`],
          ["Edit(*.log)", "flag", (d) => `${d.cwd}/a.txt`],
          ["Edit(src/*.ts)", "flag", (d) => `${d.cwd}/src/a.ts`],
          ["Edit(src/*.ts)", "flag", (d) => `${d.cwd}/lib/src/a.ts`],
        ];
        const disagreements = yield* Effect.forEach(
          rows,
          ([pattern, source, pathOf]) => {
            let expected = false;
            return runCli(cli, (dirs) => {
              const rule = pattern.replace("EXTRA", dirs.extra.slice(1));
              const path = pathOf(dirs);
              NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
              expected = claudePathRuleMatches(
                {
                  rule,
                  source:
                    source === "user"
                      ? "userSettings"
                      : source === "project"
                        ? "projectSettings"
                        : "flagSettings",
                },
                path,
                { cwd: dirs.cwd, home: dirs.home },
              );
              const permissions = { permissions: { deny: [rule] } };
              return {
                mode: "bypassPermissions",
                steps: [{ name: "Write", input: { file_path: path, content: "x" } }],
                ...(source === "flag"
                  ? { settings: permissions }
                  : { settingsFile: { source, content: permissions } }),
              };
            }).pipe(
              Effect.map(({ outcomes: [cliOutcome] }) =>
                (cliOutcome === "deny") === expected
                  ? []
                  : [
                      `${pattern} (${source}): CLI ${cliOutcome}, claudePathRuleMatches ${expected}`,
                    ],
              ),
            );
          },
          { concurrency: 4 },
        );
        assert.deepStrictEqual(disagreements.flat(), []);
      }),
  );
});
