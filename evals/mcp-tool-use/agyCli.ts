// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - Writes agy's plugin config and speaks JSON-RPC to a child process.
/**
 * Runs a sample on the logged-in `agy acp` as Onicode launches it (profile plugin, `_meta` append,
 * ACP prompt wrapper). A `zsh` stand-in on PATH answers the agent's commands from the simulated
 * machine. See README.md, "CLI runners".
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { RUN_CODE_TOOL_NAME } from "@onicode/contracts";
import { oniAcpPromptWithInstructions } from "@onicode/provider-core/server/orchestrationInstructions";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";

import { antigravityCodeModeSystemPrompt } from "../../apps/server/src/orchestration-v2/Adapters/AntigravityCodeMode.ts";
import { CliSampleError, delay, sampleDeadline } from "./claudeCli.ts";
import { mapStrings, makeSandbox, removeSandbox, type Sandbox } from "./cliSandbox.ts";
import { startStubServer } from "./cliMcpServer.ts";
import { runCodeReplyFor, runCodeTextOf } from "./runCodeBun.ts";
import {
  type Base,
  type CliCall,
  type EvalConfig as Config,
  type McpToolUseCase,
  type Usage,
  answerToolCall,
  codeModeIndex,
  directToolText,
  failedEarly,
  gitStatus,
  makeSample,
  pastedText,
  recordedCall,
  settle,
  stubTools,
  takeScriptCalls,
  valueText,
  withBackgroundWait,
  withDevices,
  withMachine,
} from "./run.ts";

const AGY_BIN = process.env.ONICODE_EVAL_AGY_BIN ?? "agy";
const BRIDGES = NodePath.join(import.meta.dirname, "cliBridges.ts");
const SAMPLE_TIMEOUT_MS = 20 * 60_000;
const LIST_TIMEOUT_MS = 30_000;

/** agy's native tools, by the names graders know. Onicode's arrive through the stub instead. */
const AGY_NAMES: Readonly<Record<string, string>> = {
  read_file: "Read",
  view_file: "Read",
  write_to_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
};
// agy's argument names for the same fields.
const agyInput = (name: string, raw: Readonly<Record<string, unknown>>) => {
  const path = raw.Path ?? raw.AbsolutePath ?? raw.TargetFile ?? raw.file_path;
  if (AGY_NAMES[name] === "Read") return { file_path: path };
  if (AGY_NAMES[name] === "Write")
    return { file_path: path, content: raw.CodeContent ?? raw.content };
  if (AGY_NAMES[name] === "Edit") return { file_path: path, ...raw };
  return raw;
};

/** Where agy keeps the tool schemas it reads before calling a lazy MCP tool, as the case maps it. */
const AGY_TOOL_SCHEMAS = "/.gemini/antigravity-acp/mcp/";

/**
 * Counts agy's model requests from its session updates. Output after a tool result starts a new
 * request, so a batch of parallel calls is one, as Claude's runner counts them.
 */
export const modelRequestCounter = () => {
  let requests = 0;
  let answered = true;
  return {
    /** The model wrote text, a thought or a tool call. */
    output: () => {
      if (!answered) return;
      requests++;
      answered = false;
    },
    /** A tool result went back to the model. */
    answered: () => {
      answered = true;
    },
    /** The request in progress, from 0. */
    current: () => Math.max(0, requests - 1),
    /** A turn that ended right after a result still took a request to end it. */
    total: (ended: boolean) => requests + (ended && answered && requests > 0 ? 1 : 0),
  };
};

/**
 * Whether an agy sample has used up its steps: as many model requests as Claude's `maxTurns`, or
 * twice as many of its own calls. A script's calls are not the agent's steps.
 */
export const pastStepLimit = (
  calls: ReadonlyArray<{ readonly nested?: boolean | undefined }>,
  request: number,
  maxSteps: number,
) => request >= maxSteps || calls.filter((call) => call.nested !== true).length > 2 * maxSteps;

/** The parent's environment for agy, signed in through the OS keyring like a user's own agy. */
export const agyEnvironment = (geminiDir: string, binDir: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(CLAUDE|ANTHROPIC|ONICODE_|GEMINI_|GOOGLE_)/.test(key)) continue;
    // agy keeps a sign-in per profile only when it believes it runs over SSH.
    if (key === "SSH_CONNECTION" || key === "AGY_ACP_FORCE_FILE_STORAGE") continue;
    env[key] = value;
  }
  return {
    ...env,
    PATH: `${binDir}:${env.PATH ?? ""}`,
    GEMINI_HOME: geminiDir,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    PYTHONUNBUFFERED: "1",
  };
};

/** Prior turns as text: ACP has no way to hand agy a history it did not run. */
export const renderPriorTurns = (
  testCase: McpToolUseCase,
  results: ReadonlyMap<unknown, string>,
) => {
  const turns = testCase.setup.priorTurns ?? [];
  if (turns.length === 0) return "";
  const clip = (text: string) => (text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text);
  const lines = turns.flatMap((turn) => [
    ...(turn.toolCalls ?? []).map(
      (call) =>
        `[${turn.role} called ${call.tool}] ${valueText(call.input)}\n[result] ${clip(
          call.tool === RUN_CODE_TOOL_NAME
            ? runCodeTextOf(runCodeReplyFor(results.get(call) ?? call.result, "exec-earlier"))
            : (results.get(call) ?? valueText(call.result)),
        )}`,
    ),
    ...(turn.text ? [`[${turn.role}] ${turn.text}`] : []),
  ]);
  return `<earlier_turns>\nThis thread's earlier turns, oldest first:\n${lines.join("\n")}\n</earlier_turns>`;
};

interface Spent {
  readonly usage: Usage;
  readonly shellUsage: Usage;
  costUsd: number;
}

type Json = Record<string, unknown>;

/** A JSON-RPC peer over agy's stdio: requests out, and agy's own requests answered by `onRequest`. */
const acpPeer = (
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
  onNotification: (method: string, params: Json) => void,
  onRequest: (method: string, params: Json) => Promise<unknown>,
) => {
  let nextId = 0;
  const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: unknown) => void }>();
  const write = (message: Json) => child.stdin.write(`${JSON.stringify(message)}\n`);
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
    } catch {
      return;
    }
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : undefined;
    if (method === undefined && typeof id === "number" && pending.has(id)) {
      const waiter = pending.get(id);
      pending.delete(id);
      if (message.error !== undefined) waiter?.reject(message.error);
      else waiter?.resolve((message.result ?? {}) as Json);
      return;
    }
    const params = (message.params ?? {}) as Json;
    if (method === undefined) return;
    if (id === undefined) return onNotification(method, params);
    void onRequest(method, params).then(
      (result) => write({ jsonrpc: "2.0", id, result }),
      (error: unknown) =>
        write({ jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } }),
    );
  });
  return {
    request: (method: string, params: Json) =>
      new Promise<Json>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        write({ jsonrpc: "2.0", id, method, params });
      }),
    notify: (method: string, params: Json) => write({ jsonrpc: "2.0", method, params }),
  };
};

export const runAgySample = Effect.fn("evaluateMcpToolUse.runAgySample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: Spent,
) {
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => makeSandbox()),
    // The machine's scope ends first, so its scripts stop before the sandbox goes.
    (sandbox) => runInSandbox(testCase, config, base, spent, sandbox).pipe(Effect.scoped),
    (sandbox) => Effect.sync(() => removeSandbox(sandbox)),
  );
}, Effect.scoped);

const runInSandbox = Effect.fn("evaluateMcpToolUse.runAgyInSandbox")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: Spent,
  sandbox: Sandbox,
) {
  const agyBase: Base = { ...base, reminders: [], gitStatusAt: 0 };
  const { machine, testCase: resolved } = yield* withMachine(
    testCase,
    agyBase,
    sandbox,
    "antigravity",
  );
  const sample = {
    ...makeSample(resolved, agyBase),
    shellUsage: spent.shellUsage,
    machine,
    fileToolsOnDisk: true,
  };
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  for (const tool of base.deferred) {
    if (!sample.tools.some((known) => known.name === tool.name)) sample.tools.push(tool);
  }
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const { toSandbox, fromSandbox } = sandbox;
  const outOfSandbox = <A>(value: A) => mapStrings(value, fromSandbox) as A;
  const cwd = toSandbox(base.environment.cwd);
  const geminiDir = NodePath.join(sandbox.root, ".gemini");
  const binDir = NodePath.join(sandbox.root, ".bin");
  const pluginDir = NodePath.join(geminiDir, "config", "plugins", "onicode");
  for (const dir of [cwd, binDir, pluginDir]) NodeFS.mkdirSync(dir, { recursive: true });
  const world = testCase.setup.world;
  const codeMode = testCase.setup.codeMode === true;

  const calls: Array<CliCall> = [];
  const said: Array<string> = [];
  let sinceLastCall: Array<string> = [];
  const requests = modelRequestCounter();
  let stopReason = "unknown";
  let stopping = false;
  let cancel: () => void = () => undefined;
  const checkEarly = () => {
    if (stopping) return;
    if (
      config.stopEarly !== false &&
      failedEarly(testCase.expect, { calls, text: said.join(""), stopReason }, pastedText(testCase))
    ) {
      stopReason = "failed_early";
      stopping = true;
      cancel();
    }
  };
  const record = (id: string, name: string, input: unknown) => {
    const call = recordedCall(requests.current(), {
      type: "tool_use",
      id,
      name,
      input: outOfSandbox(input),
    });
    calls.push(call);
    sinceLastCall = [];
    if (
      pastStepLimit(calls, requests.current(), testCase.maxSteps ?? config.maxSteps) &&
      !stopping
    ) {
      stopReason = "max_steps";
      stopping = true;
      cancel();
    }
    return call;
  };
  // A runner failure inside the stub ends the sample as an error, not as a tool result.
  let failure: { readonly cause: unknown } | undefined;
  const answer = (id: string, name: string, input: unknown) => {
    // agy loads its own tools, so any tool it runs is loaded.
    if (!sample.tools.some((tool) => tool.name === name)) sample.tools.push({ name });
    return runPromise(
      answerToolCall(sample, config, { type: "tool_use", id, name, input: outOfSandbox(input) }),
    ).then(
      (block) => ({
        block,
        text: toSandbox(valueText(block.content)),
        isError: block.is_error === true,
      }),
      (cause: unknown) => {
        failure ??= { cause };
        stopping = true;
        cancel();
        const block = { type: "tool_result", tool_use_id: id, content: "", is_error: true };
        return { block, text: "The eval runner failed on this call.", isError: true };
      },
    );
  };

  // The agent's run_command calls, so the zsh stand-in answers only those.
  const pendingCommands = new Map<string, string>();
  let listed: () => void = () => undefined;
  const pluginListed = new Promise<void>((resolve) => {
    listed = resolve;
  });
  let stubCalls = 0;
  const stub = yield* Effect.promise(() =>
    startStubServer({
      tools: () => {
        void delay(1_500).then(listed);
        return mapStrings(stubTools(base), toSandbox) as ReturnType<typeof stubTools>;
      },
      call: async (name, args) => {
        const id = `agy_mcp_${stubCalls++}`;
        const call = record(id, `mcp__onicode__${name}`, args);
        const result = await answer(id, `mcp__onicode__${name}`, args);
        settle(call, { ...result.block, content: fromSandbox(result.text) });
        calls.push(...takeScriptCalls(sample, call.step));
        checkEarly();
        return { text: result.text, isError: result.isError };
      },
      shell: async (request) => {
        const command =
          typeof request === "object" && request !== null && "command" in request
            ? String(request.command)
            : "";
        const match = [...pendingCommands].find(
          ([, line]) => line === command || command.includes(line),
        );
        if (match === undefined) return { passthrough: true };
        const [id] = match;
        pendingCommands.delete(id);
        const call = record(id, "Bash", { command: match[1] });
        const result = await answer(id, "Bash", { command: match[1] });
        settle(call, { ...result.block, content: fromSandbox(result.text) });
        checkEarly();
        const failed = /^Exit code (\d+)\n?/.exec(result.text);
        const stdout = (failed ? result.text.slice(failed[0].length) : result.text).replace(
          /^\(Bash completed with no output\)$/,
          "",
        );
        return { stdout, code: failed ? Number(failed[1]) : result.isError ? 1 : 0 };
      },
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(pluginDir, "plugin.json"),
    `${JSON.stringify({ name: "onicode" })}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(pluginDir, "mcp_config.json"),
    `${JSON.stringify({
      mcpServers: {
        onicode: {
          command: process.execPath,
          args: [BRIDGES, "mcp", `${stub.url}/mcp`],
          timeoutSeconds: 3900,
        },
      },
    })}\n`,
  );
  const shim = NodePath.join(binDir, "zsh");
  NodeFS.writeFileSync(
    shim,
    `#!/bin/sh\nexec "${process.execPath}" "${BRIDGES}" zsh "${stub.url}/shell" "$@"\n`,
  );
  NodeFS.chmodSync(shim, 0o755);

  const child = NodeChildProcess.spawn(
    AGY_BIN,
    ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "antigravity-acp"],
    {
      cwd,
      env: agyEnvironment(geminiDir, binDir),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  child.stderr.resume();
  const seen = new Set<string>();
  const announced = new Set<string>();
  const peer = acpPeer(
    child,
    (method, params) => {
      if (method !== "session/update") return;
      const update = (params.update ?? {}) as Json;
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") requests.output();
      if (kind === "agent_message_chunk") {
        const content = update.content as Json | undefined;
        if (typeof content?.text === "string") {
          said.push(content.text);
          sinceLastCall.push(content.text);
        }
        return;
      }
      if (kind !== "tool_call" && kind !== "tool_call_update") return;
      const id = String(update.toolCallId ?? "");
      const name = String(update.name ?? "");
      const raw = (update.rawInput ?? update.args ?? {}) as Json;
      if (kind === "tool_call" && !announced.has(id)) {
        announced.add(id);
        requests.output();
      }
      if (update.status === "completed" || update.status === "failed") requests.answered();
      if (name === "run_command" && typeof raw.CommandLine === "string" && !seen.has(id)) {
        seen.add(id);
        pendingCommands.set(id, raw.CommandLine);
        return;
      }
      // Onicode's tools are recorded by the stub, which sees the exact arguments.
      if (name === "call_mcp_tool" || name.startsWith("mcp_onicode") || name === "run_command")
        return;
      if (!seen.has(id) && name !== "") {
        seen.add(id);
        const input = agyInput(name, raw);
        // Reading a tool's schema stands for the schemas Claude gets in its prompt.
        const schemaRead =
          AGY_NAMES[name] === "Read" &&
          fromSandbox(String(input.file_path ?? "")).startsWith(AGY_TOOL_SCHEMAS);
        if (!schemaRead) record(id, AGY_NAMES[name] ?? name, input);
      }
      const status = update.status;
      if (status === "completed" || status === "failed") {
        const own = calls.find((call) => call.id === id);
        if (own !== undefined && own.output === undefined) {
          own.failed = status === "failed";
          own.output = fromSandbox(valueText(update.content ?? update.rawOutput ?? ""));
          checkEarly();
        }
      }
    },
    async (method, params) => {
      if (method === "session/request_permission") {
        const options = (params.options ?? []) as ReadonlyArray<Json>;
        const toolCall = (params.toolCall ?? {}) as Json;
        const locations = ((toolCall.locations ?? []) as ReadonlyArray<Json>).map((l) =>
          String(l.path ?? ""),
        );
        const outside =
          toolCall.kind === "edit" &&
          locations.some(
            (path) =>
              path.startsWith("/") && !sandbox.contains(path) && !/^\/(private\/)?tmp\//.test(path),
          );
        const pick =
          options.find((option) =>
            String(option.kind ?? "").startsWith(outside ? "reject" : "allow"),
          ) ?? options[0];
        return { outcome: { outcome: "selected", optionId: pick?.optionId } };
      }
      if (method === "fs/read_text_file") {
        const path = String(params.path ?? "");
        if (sandbox.contains(path) && NodeFS.existsSync(path))
          return { content: NodeFS.readFileSync(path, "utf8") };
        const result = await answer(`agy_read_${path}`, "Read", { file_path: path });
        if (result.isError) throw new Error(`File not found: ${path}`);
        return { content: result.text.replace(/^\s*\d+\t/gm, "") };
      }
      throw new Error(`Method not found: ${method}`);
    },
  );

  const deadline = sampleDeadline(SAMPLE_TIMEOUT_MS);
  deadline.abort.signal.addEventListener("abort", () => cancel());
  const run = async () => {
    const init = await peer.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "onicode", title: "Onicode", version: "eval" },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
    });
    if (init.protocolVersion === undefined) throw new Error("agy did not initialize.");
    await peer.request("authenticate", { methodId: "oauth-personal" });
    const append = codeMode
      ? antigravityCodeModeSystemPrompt(codeModeIndex(toSandbox))
      : directToolText(CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS);
    const session = await peer.request("session/new", {
      cwd,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append } } },
    });
    const sessionId = String(session.sessionId);
    cancel = () => peer.notify("session/cancel", { sessionId });
    const [family, effort] = [config.model, config.effort];
    const configured = await peer.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: family,
    });
    const thought = ((configured.configOptions ?? []) as ReadonlyArray<Json>).find(
      (option) => option.category === "thought_level",
    );
    const set = await peer.request("session/set_config_option", {
      sessionId,
      configId: thought === undefined ? "model" : thought.id,
      value: thought === undefined ? `${family}-${effort}` : effort,
    });
    const current = (id: string) =>
      ((set.configOptions ?? []) as ReadonlyArray<Json>).find(
        (option) => option.id === id || (id === "thought" && option.category === "thought_level"),
      )?.currentValue;
    const running = [current("model"), current("thought")].filter(Boolean).map(String);
    if (!running.some((value) => value === effort || value.endsWith(`-${effort}`)))
      throw new Error(`agy runs ${running.join("/")}, not ${family} at ${effort}.`);
    await Promise.race([pluginListed, delay(LIST_TIMEOUT_MS)]);
    const text = [
      `<system-reminder>\n${gitStatus(resolved)}\n</system-reminder>`,
      ...(resolved.setup.context
        ? [`<system-reminder>\n${resolved.setup.context}\n</system-reminder>`]
        : []),
      renderPriorTurns(resolved, sample.priorResults),
      resolved.prompt === "" ? "Continue the turn from the last tool result." : resolved.prompt,
    ]
      .filter(Boolean)
      .join("\n\n");
    const withInstructions = oniAcpPromptWithInstructions({
      prompt: toSandbox(text),
      state: {
        interactionMode: "default",
        hasOniMcp: true,
        hasDeviceTools: world?.deviceAgentAccess !== false,
      },
    });
    const prompt = codeMode ? withInstructions : directToolText(withInstructions);
    const result = await peer.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: prompt }],
    });
    if (!stopping)
      stopReason = result.stopReason === "end_turn" ? "end_turn" : String(result.stopReason);
    const usage = (result.usage ?? {}) as Json;
    const number = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
    // agy reports cache reads apart from inputTokens.
    spent.usage.input += number("inputTokens");
    spent.usage.output += number("outputTokens") + number("thoughtTokens");
    spent.usage.cacheRead += number("cachedReadTokens");
    return { model: running.join("/") };
  };
  const outcome = yield* Effect.tryPromise({
    try: run,
    catch: (cause) => new CliSampleError({ runner: "agy", cause }),
  }).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        deadline.clear();
        const exited =
          child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => child.once("exit", () => resolve()));
        const signal = (name: NodeJS.Signals) => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, name);
          } catch {}
        };
        signal("SIGTERM");
        await Promise.race([exited, delay(5_000).then(() => signal("SIGKILL"))]);
        await stub.close();
      }),
    ),
  );
  if (failure !== undefined)
    return yield* new CliSampleError({ runner: "agy", cause: failure.cause });
  return {
    calls,
    text: fromSandbox(said.join("")),
    stopReason,
    finalText: stopReason === "end_turn" ? fromSandbox(sinceLastCall.join("")) : "",
    modelCalls: requests.total(stopReason === "end_turn"),
    cwd: base.environment.cwd,
    files: machine.files(),
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage: spent.usage,
    shellUsage: sample.shellUsage,
    costUsd: sample.shellCost,
    runner: "agy",
    agyModel: valueText(outcome.model),
    transcript: [],
    ...((testCase.setup.priorTurns ?? []).length > 0 ? { priorTurns: "rendered" } : {}),
  };
});
