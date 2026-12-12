// oxlint-disable effecttsgo/node-builtin-import -- drives the real Claude CLI against a local fake Messages API.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  createSdkMcpServer,
  type PermissionMode,
  query,
  type SDKMessage,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { z } from "zod";

import { CLAUDE_CODE_MODE_ALLOWED_TOOLS, CLAUDE_RUN_CODE_TOOL } from "./ClaudeCodeMode.ts";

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

const SCRIPT_INPUT = { code: "1" };

const sse = (toolCall: boolean, index: number) => {
  const block = toolCall
    ? {
        start: { type: "tool_use", id: `toolu_${index}`, name: CLAUDE_RUN_CODE_TOOL, input: {} },
        delta: { type: "input_json_delta", partial_json: JSON.stringify(SCRIPT_INPUT) },
      }
    : { start: { type: "text", text: "" }, delta: { type: "text_delta", text: "done" } };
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
        delta: { stop_reason: toolCall ? "tool_use" : "end_turn" },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
};

/** Plays the model: one `run_code` call on the first main-loop request, then a closing text. */
const fakeMessagesApi = () => {
  let called = false;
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
      const toolCall = !called && (parsed.tools ?? []).length > 0;
      called ||= toolCall;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse(toolCall, 1));
    });
  });
};

interface RunResult {
  readonly askedCanUseTool: boolean;
  readonly ran: boolean;
  readonly result: string;
}

const runCli = (
  cli: string,
  run: { readonly mode: PermissionMode; readonly allowedTools: ReadonlyArray<string> },
): Effect.Effect<RunResult> =>
  Effect.promise(async () => {
    const home = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-run-code-oracle-")),
    );
    const configDir = NodePath.join(home, ".claude");
    NodeFS.mkdirSync(configDir, { recursive: true });
    const server = fakeMessagesApi();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    let askedCanUseTool = false;
    let ran = false;
    let result = "";
    const session = query({
      prompt: "go",
      options: {
        pathToClaudeCodeExecutable: cli,
        cwd: home,
        model: "claude-haiku-5-5",
        permissionMode: run.mode,
        settingSources: [],
        allowedTools: [...run.allowedTools],
        mcpServers: {
          onicode: createSdkMcpServer({
            name: "onicode",
            tools: [
              tool("run_code", "run_code", { code: z.string() }, async () => {
                ran = true;
                return { content: [{ type: "text" as const, text: "ok" }] };
              }),
            ],
          }),
        },
        canUseTool: async (name) => {
          if (name === CLAUDE_RUN_CODE_TOOL) askedCanUseTool = true;
          return { behavior: "deny", message: "declined by the oracle" };
        },
        env: {
          PATH,
          HOME: home,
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
        if (message.type !== "user" || !Array.isArray(message.message.content)) continue;
        for (const block of message.message.content) {
          if (block.type === "tool_result" && block.tool_use_id === "toolu_1") {
            result =
              typeof block.content === "string" ? block.content : JSON.stringify(block.content);
          }
        }
      }
    } finally {
      server.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
    return { askedCanUseTool, ran, result };
  });

const cliVersion = (cli: string) =>
  NodeChildProcess.execFileSync(cli, ["--version"], { encoding: "utf8" }).trim();

describe.skipIf(CLI === undefined)("run_code against the real Claude CLI, as Bash", () => {
  const cli = CLI ?? "";

  it("runs the CLI the pinned Agent SDK ships", () => {
    assert.isTrue(
      cliVersion(cli).startsWith(`${sdkManifest.claudeCodeVersion} `),
      `ORACLE_CLAUDE_CLI is ${cliVersion(cli)}, the SDK ships ${sdkManifest.claudeCodeVersion}`,
    );
  });

  it.live("in auto, run_code without an allow rule reaches the classifier; one skips it", () =>
    Effect.gen(function* () {
      // The classifier runs on Anthropic's server, so a fake API has none: the CLI denies.
      const judged = yield* runCli(cli, {
        mode: "auto",
        allowedTools: CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      });
      assert.isFalse(judged.ran);
      assert.isFalse(judged.askedCanUseTool);
      assert.include(judged.result, "Auto mode is unavailable");

      const allowed = yield* runCli(cli, { mode: "auto", allowedTools: ["mcp__onicode__*"] });
      assert.isTrue(allowed.ran);
    }),
  );

  it.live.each(["default", "acceptEdits", "plan"] as const)(
    "in %s, run_code reaches canUseTool, where Onicode shows its card",
    (mode) =>
      Effect.gen(function* () {
        const asked = yield* runCli(cli, { mode, allowedTools: CLAUDE_CODE_MODE_ALLOWED_TOOLS });
        assert.isTrue(asked.askedCanUseTool);
        assert.isFalse(asked.ran);
      }),
  );

  it.live("in dontAsk, the CLI denies run_code without asking", () =>
    Effect.gen(function* () {
      const denied = yield* runCli(cli, {
        mode: "dontAsk",
        allowedTools: CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      });
      assert.isFalse(denied.askedCanUseTool);
      assert.isFalse(denied.ran);
      // The call was made and answered, not left out of the tools.
      assert.isNotEmpty(denied.result);
    }),
  );
});
