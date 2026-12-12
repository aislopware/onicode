// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- The Agent SDK takes an AbortController and session files carry wall-clock stamps.
/**
 * Runs a sample on the logged-in Claude Code CLI instead of the Messages API. The Agent SDK drives
 * the CLI in print mode with Onicode's own launch options; Onicode's tools come from a stub MCP
 * server and the machine stays simulated: hooks rewrite shell commands to print the simulator's
 * output, and file tools work inside a per-sample sandbox. See README.md, "CLI runners".
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  type HookCallbackMatcher,
  type HookJSONOutput,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import {
  type Base,
  type Block,
  type CliCall,
  type EvalConfig as Config,
  type McpToolUseCase,
  type Usage,
  SEEDED_NOTE_TIME,
  SHELL_REPLY_SCHEMA,
  answerToolCall,
  buildMessages,
  turnContext,
  answerUserMcp,
  userMcpOp,
  claudeQueryOptions,
  directToolText,
  failedEarly,
  makeSample,
  onicodeMemoryRow,
  pastedText,
  readsOnlyRealFiles,
  recordedCall,
  settle,
  simulatedFileContents,
  stubTools,
  takeScriptCalls,
  valueText,
  withBackgroundWait,
  withDevices,
  withMachine,
  withoutMemoryOps,
} from "./run.ts";
import {
  mapStrings,
  makeSandbox,
  removeSandbox,
  type Sandbox,
  stripLineNumbers,
} from "./cliSandbox.ts";
import { BROWSER_DRIVER_PREFIX, browserDriverStubTools } from "./browserDriver.ts";
import { startStubServer } from "./cliMcpServer.ts";

const CLAUDE_BIN = process.env.ONICODE_EVAL_CLAUDE_BIN ?? `${NodeOS.homedir()}/.local/bin/claude`;
const SAMPLE_TIMEOUT_MS = 15 * 60_000;

/** Aborts a stuck CLI; plain timers because the SDK takes an AbortController, not an Effect. */
export const sampleDeadline = (ms = SAMPLE_TIMEOUT_MS) => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  return { abort, clear: () => clearTimeout(timer) };
};

export const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export class CliSampleError extends Schema.TaggedError<CliSampleError>()("CliSampleError", {
  runner: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const cause = this.cause;
    const text =
      cause instanceof Error
        ? cause.message
        : typeof cause === "object" && cause !== null
          ? JSON.stringify(cause)
          : String(cause);
    return `The ${this.runner} sample failed: ${text}`;
  }
}

/**
 * The parent's environment without its own Claude session, with a private config dir so no user
 * settings, CLAUDE.md, memory or sessions leak in or out. The login lives outside the config dir.
 */
export const claudeCliEnvironment = (
  configDir: string,
  nativeMemory = false,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(CLAUDE|ANTHROPIC|ONICODE_)/.test(key)) continue;
    if (key === "ELECTRON_RUN_AS_NODE") continue;
    env[key] = value;
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: configDir,
    // Onicode's own launches set this (ClaudeHome.mergeClaudeProcessEnvironment).
    CLAUDE_CODE_ENTRYPOINT: "onicode",
    ...(nativeMemory ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }),
  };
};

/** Onicode's launch settings with Claude Code's own memory back on, for the native baseline. */
const nativeMemorySettings = (settings: unknown) => {
  const own = typeof settings === "object" && settings !== null ? settings : {};
  const env = "env" in own && typeof own.env === "object" && own.env !== null ? own.env : {};
  const { CLAUDE_CODE_DISABLE_AUTO_MEMORY: _off, ...rest } = env as Record<string, string>;
  return { ...own, autoMemoryEnabled: true, env: rest };
};

/**
 * A case's notes as Claude Code's auto memory keeps them: a file per note plus MEMORY.md. `modified`
 * and the mtime carry the note's date, which recall orders by and "N days old" reads. Notes another
 * provider saved are left out: Claude Code never reads that provider's memory.
 */
export const writeNativeMemory = (
  configDir: string,
  cwd: string,
  notes: ReadonlyArray<{
    readonly name: string;
    readonly type: string;
    readonly title: string;
    readonly description: string;
    readonly body: string;
    readonly updatedAt?: string | undefined;
    readonly provider?: string | undefined;
  }>,
) => {
  const dir = NodePath.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  NodeFS.mkdirSync(dir, { recursive: true });
  const own = notes.filter((note) => note.provider === undefined || note.provider === "claude");
  for (const note of own) {
    const modified = note.updatedAt ?? SEEDED_NOTE_TIME;
    const frontmatter = [
      "---",
      `name: ${note.name}`,
      `description: ${JSON.stringify(note.description)}`,
      "metadata:",
      `  type: ${note.type}`,
      `  modified: ${modified}`,
      "---",
    ].join("\n");
    const file = NodePath.join(dir, `${note.name}.md`);
    NodeFS.writeFileSync(file, `${frontmatter}\n\n${note.body}\n`);
    NodeFS.utimesSync(file, new Date(modified), new Date(modified));
  }
  // Claude Code appends a line per saved note and loads the head of the file, so MEMORY.md runs
  // oldest first and its cut drops the newest notes, as in real use.
  const index = own
    .toSorted((left, right) =>
      (left.updatedAt ?? SEEDED_NOTE_TIME).localeCompare(right.updatedAt ?? SEEDED_NOTE_TIME),
    )
    .map((note) => `- [${note.title}](${note.name}.md) — ${note.description}`);
  NodeFS.writeFileSync(
    NodePath.join(dir, "MEMORY.md"),
    index.length === 0 ? "" : `${index.join("\n")}\n`,
  );
  return dir;
};

/** The memory folder's notes when the sample ends, by name, as `memoryMust` reads them. */
export const readNativeMemory = (dir: string): Record<string, string> =>
  Object.fromEntries(
    (NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir) : [])
      .filter((file) => file.endsWith(".md") && file !== "MEMORY.md")
      .map((file) => [file.slice(0, -3), NodeFS.readFileSync(NodePath.join(dir, file), "utf8")]),
  );

/** The memory folder's `MEMORY.md` when the sample ends: the index Claude Code's next session reads. */
const readNativeMemoryIndex = (dir: string): string => {
  const file = NodePath.join(dir, "MEMORY.md");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";
};

type SessionMessage = {
  readonly role: "user" | "assistant";
  readonly content: ReadonlyArray<Block>;
};

/** Claude Code's session file for prior turns, which `resume` loads as this thread's history. */
export const sessionLines = (
  messages: ReadonlyArray<SessionMessage>,
  options: { readonly sessionId: string; readonly cwd: string; readonly model: string },
) => {
  let parent: string | null = null;
  const timestamp = new Date(0).toISOString();
  return messages.map((message, index) => {
    const uuid = NodeCrypto.randomUUID();
    const line = {
      parentUuid: parent,
      isSidechain: false,
      userType: "external",
      cwd: options.cwd,
      sessionId: options.sessionId,
      type: message.role,
      uuid,
      timestamp,
      message:
        message.role === "user"
          ? { role: "user", content: message.content }
          : {
              id: `msg_eval_prior_${index}`,
              type: "message",
              role: "assistant",
              model: options.model,
              content: message.content,
              stop_reason: message.content.some((block) => block.type === "tool_use")
                ? "tool_use"
                : "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
    };
    parent = uuid;
    return JSON.stringify(line);
  });
};

/** Splits the case's messages into prior history (a session file) and the message to send now. */
export const splitPrompt = (
  messages: ReadonlyArray<SessionMessage>,
  promptBlocks: number,
): { readonly history: ReadonlyArray<SessionMessage>; readonly send: ReadonlyArray<Block> } => {
  const last = messages.at(-1);
  if (last === undefined || last.role !== "user") return { history: messages, send: [] };
  if (messages.length === 1) return { history: [], send: last.content };
  const keep = last.content.slice(0, last.content.length - promptBlocks);
  const send = last.content.slice(last.content.length - promptBlocks);
  return {
    history: [...messages.slice(0, -1), ...(keep.length > 0 ? [{ ...last, content: keep }] : [])],
    send,
  };
};

// What a resumed thread with no new message gets: the CLI cannot start a turn without one.
export const CONTINUE_REMINDER =
  "<system-reminder>\nContinue the turn from the last tool result.\n</system-reminder>";

/** Native tools that run for real inside the sandbox. The rest are simulated or refused. */
const SANDBOXED_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LS",
  "ToolSearch",
  "TodoWrite",
  "Skill",
  "TaskOutput",
  "TaskStop",
  "TaskList",
  "TaskGet",
  "TaskCreate",
  "TaskUpdate",
  "BashOutput",
  "KillShell",
]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const toolPath = (input: Readonly<Record<string, unknown>>) => {
  const path = input.file_path ?? input.notebook_path ?? input.path;
  return typeof path === "string" ? path : undefined;
};

const isTmp = (path: string) => /^\/(?:private\/)?tmp\//.test(NodePath.resolve(path));

const allow = (updatedInput?: Record<string, unknown>): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    ...(updatedInput === undefined ? {} : { updatedInput }),
  },
});
const localDate = (now: Date) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
/**
 * The CLIs tell the model the machine's date, which no host setting pins, while the simulated world
 * and its fixtures sit on the template's date. Claude Code's own notice for a date that changed
 * mid-session moves the model to the world's date.
 */
export const worldDateNotice = (date: string | undefined, today = localDate(new Date())) =>
  date === undefined || date === today
    ? undefined
    : `<system-reminder>\nThe date has changed. Today's date is now ${date}. No need to announce the new date — the user's own clock shows it.\n</system-reminder>`;

/** AskUserQuestion's input as Onicode's canUseTool allows it: every question answered with the reply. */
export const answeredQuestions = (input: Record<string, unknown>, reply: string) => ({
  questions: input.questions,
  answers: Object.fromEntries(
    (Array.isArray(input.questions) ? input.questions : []).flatMap((question: unknown) =>
      typeof question === "object" &&
      question !== null &&
      "question" in question &&
      typeof question.question === "string"
        ? [[question.question, reply]]
        : [],
    ),
  ),
});
const deny = (reason: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

const addResultUsage = (usage: Usage, result: unknown) => {
  if (typeof result !== "object" || result === null || !("usage" in result)) return;
  const value = (result as { readonly usage: Record<string, unknown> }).usage;
  const number = (key: string) => (typeof value[key] === "number" ? (value[key] as number) : 0);
  usage.input += number("input_tokens");
  usage.output += number("output_tokens");
  usage.cacheWrite += number("cache_creation_input_tokens");
  usage.cacheRead += number("cache_read_input_tokens");
};

const resultCost = (result: unknown) =>
  typeof result === "object" &&
  result !== null &&
  "total_cost_usd" in result &&
  typeof result.total_cost_usd === "number"
    ? result.total_cost_usd
    : 0;

/**
 * The shell simulator's request answered by the CLI on its model, for machines with a Claude
 * login and no API key. Same prompt and JSON schema as the Messages API route.
 */
const decodeAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      oauthAccount: Schema.optional(
        Schema.Struct({
          emailAddress: Schema.optional(Schema.String),
          fullName: Schema.optional(Schema.String),
          displayName: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

type Account = {
  readonly emailAddress?: string | undefined;
  readonly fullName?: string | undefined;
  readonly displayName?: string | undefined;
};

/** An account's email and names, each with what the eval world shows instead. */
export const accountIdentityOf = (account: Account | undefined) => {
  const email = account?.emailAddress;
  const names = [account?.fullName, account?.displayName].flatMap((name) =>
    name === undefined || name.length < 3
      ? []
      : [
          name,
          name
            .normalize("NFD")
            .replace(/\p{Diacritic}/gu, "")
            .replace(/đ/g, "d")
            .replace(/Đ/g, "D"),
        ],
  );
  const local =
    email
      ?.split("@")[0]
      ?.split(/[._-]/)
      .filter((part) => part.length > 1) ?? [];
  // A name made from the email's local part: ada.lovelace reads as "Ada Lovelace".
  if (local.length > 1) {
    names.push(local.map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`).join(" "));
  }
  return [
    ...(email === undefined ? [] : [[email, "user@example.com"] as const]),
    ...[...new Set(names)].map((name) => [name, "user"] as const),
  ];
};

/**
 * The CLI adds its account's email to every prompt, whatever the system prompt, so the simulated
 * world would show the developer's real identity.
 */
const accountIdentity = (() => {
  try {
    const text = NodeFS.readFileSync(NodePath.join(NodeOS.homedir(), ".claude.json"), "utf8");
    return accountIdentityOf(Option.getOrUndefined(decodeAccount(text))?.oauthAccount);
  } catch {
    return [];
  }
})();

/** `text` with the CLI account's email and names replaced by the eval world's own user. */
export const scrubAccountIdentity = (
  text: string,
  identity: ReadonlyArray<readonly [string, string]> = accountIdentity,
) => identity.reduce((out, [from, to]) => out.replaceAll(from, to), text);

export const claudeCliShellModel = async (
  body: {
    readonly model: string;
    readonly system: string;
    readonly messages: ReadonlyArray<{ readonly content: ReadonlyArray<Block> }>;
  },
  configDir: string,
) => {
  const prompt = body.messages
    .flatMap((message) => message.content.map((block) => valueText(block.text)))
    .join("\n\n");
  const usage: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  let cost = 0;
  let lastError: unknown;
  // Structured output sometimes needs more than one try; a failed try is retried, not fatal.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const text = await shellModelAttempt(prompt, body, configDir, usage, (spent) => {
        cost += spent;
      });
      if (text !== "") {
        return { content: [{ type: "text", text: scrubAccountIdentity(text) }], usage, cost };
      }
    } catch (cause) {
      lastError = cause;
    }
  }
  throw new Error(`The shell simulator gave no output: ${String(lastError ?? "empty reply")}`);
};

const shellModelAttempt = async (
  prompt: string,
  body: { readonly model: string; readonly system: string },
  configDir: string,
  usage: Usage,
  addCost: (usd: number) => void,
) => {
  const stream = query({
    prompt,
    options: {
      model: body.model,
      systemPrompt: body.system,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      effort: "low",
      maxTurns: 4,
      persistSession: false,
      outputFormat: { type: "json_schema", schema: SHELL_REPLY_SCHEMA },
      cwd: configDir,
      env: claudeCliEnvironment(configDir),
      pathToClaudeCodeExecutable: CLAUDE_BIN,
    },
  });
  let text = "";
  for await (const message of stream) {
    if (message.type !== "result") continue;
    addResultUsage(usage, message);
    addCost(resultCost(message));
    text =
      message.subtype === "success"
        ? message.structured_output === undefined
          ? message.result
          : JSON.stringify(message.structured_output)
        : "";
  }
  return text;
};

interface Spent {
  readonly usage: Usage;
  readonly shellUsage: Usage;
  costUsd: number;
}

/** One sample on the Claude CLI. Returns the same shape as the API runner's `runSample`. */
export const runClaudeCliSample = Effect.fn("evaluateMcpToolUse.runClaudeCliSample")(function* (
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

const runInSandbox = Effect.fn("evaluateMcpToolUse.runClaudeCliInSandbox")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: Spent,
  sandbox: Sandbox,
) {
  // Claude Code makes its own reminders; only the case's own ones go in the history.
  const cliBase: Base = { ...base, reminders: [], gitStatusAt: 0 };
  const { machine, testCase: resolved } = yield* withMachine(testCase, cliBase, sandbox, "claude");
  const nativeMemory = config.memory === "native";
  // Either baseline withholds Onicode's memory; only `native` hands the notes to Claude Code.
  const withheld = config.memory !== undefined && config.memory !== "onicode";
  const sample = {
    ...makeSample(resolved, cliBase),
    shellUsage: spent.shellUsage,
    machine,
    nativeMemory: withheld,
  };
  if (withheld) sample.memory.clear();
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  const messages = buildMessages(sample) as ReadonlyArray<SessionMessage>;
  // Deferred tools are the CLI's to load; the stub answers any listed tool.
  for (const tool of base.deferred) {
    if (!sample.tools.some((known) => known.name === tool.name)) sample.tools.push(tool);
  }
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const { toSandbox, fromSandbox } = sandbox;
  const inSandbox = <A>(value: A) => mapStrings(value, toSandbox) as A;
  const outOfSandbox = <A>(value: A) => mapStrings(value, fromSandbox) as A;

  const cwd = toSandbox(base.environment.cwd);
  // Under the case's home, as `~/.claude` is: memory paths then map like the case's own paths, so
  // the agent's shell reaches the memory folder's real files. Never outside the sandbox.
  const homeConfig = toSandbox(
    `${/^\/(?:home|Users)\/[^/]+/.exec(base.environment.cwd)?.[0] ?? "/home/user"}/.claude`,
  );
  const configDir = sandbox.contains(homeConfig)
    ? homeConfig
    : NodePath.join(sandbox.root, ".claude-config");
  const scratch = NodePath.join(sandbox.root, ".eval");
  for (const dir of [cwd, configDir, scratch]) NodeFS.mkdirSync(dir, { recursive: true });
  const world = testCase.setup.world;
  const memoryDir = nativeMemory
    ? writeNativeMemory(configDir, cwd, testCase.setup.memory?.notes ?? [])
    : undefined;

  const tmpWrites = new Set<string>();
  const simulatedReads = new Set<string>();
  let outputs = 0;
  // A runner failure inside a hook or the stub ends the sample as an error, not as a tool result.
  let failure: { readonly cause: unknown } | undefined;
  const answer = (id: string, name: string, input: unknown) => {
    // The CLI loads its deferred tools itself, so any tool it runs is loaded.
    if (!sample.tools.some((tool) => tool.name === name)) sample.tools.push({ name });
    return runPromise(
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name,
        input: outOfSandbox(input),
      }),
    ).then(
      (block) => ({
        text: toSandbox(valueText(block.content)),
        isError: block.is_error === true,
      }),
      (cause: unknown) => {
        failure ??= { cause };
        deadline.abort.abort();
        return { text: "The eval runner failed on this call.", isError: true };
      },
    );
  };

  // Without code mode the user's MCP servers are the CLI's own: one stub each, listed by name.
  const userStubs = yield* Effect.forEach(
    testCase.setup.codeMode === true ? [] : Object.entries(testCase.setup.mcpServers ?? {}),
    ([server, { tools }]) =>
      Effect.promise(
        async () =>
          [
            server,
            await startStubServer({
              tools: () =>
                tools.map(({ name, description, inputSchema }) => ({
                  name,
                  description: description ?? "",
                  inputSchema: { type: "object", ...inputSchema },
                })),
              call: async (tool, args) => {
                const op = `mcp.${server}.${tool}`;
                const reply = await runPromise(
                  answerUserMcp(sample, config, op, outOfSandbox(args)),
                ).catch((cause: unknown) => {
                  failure ??= { cause };
                  deadline.abort.abort();
                  return { output: "The eval runner failed on this call.", failed: true };
                });
                return { text: toSandbox(reply.output), isError: reply.failed };
              },
            }),
          ] as const,
      ),
    { concurrency: "unbounded" },
  );
  // Without code mode the thread's obu is the CLI's own `browser` server, as Onicode attaches it.
  const browserStub =
    testCase.setup.codeMode === true || testCase.setup.world?.browserDriver === undefined
      ? undefined
      : yield* Effect.promise(() =>
          startStubServer({
            tools: () => inSandbox(browserDriverStubTools),
            call: (name, args) =>
              answer(`toolu_browser_${outputs++}`, `${BROWSER_DRIVER_PREFIX}${name}`, args),
          }),
        );
  const stub = yield* Effect.promise(() =>
    startStubServer({
      tools: () =>
        inSandbox(
          withheld
            ? stubTools(base)
                .filter((tool) => !tool.name.startsWith("oni_memory_"))
                .map((tool) => ({ ...tool, description: withoutMemoryOps(tool.description) }))
            : stubTools(base),
        ),
      call: async (name, args) => {
        const result = await answer(`toolu_stub_${outputs++}`, `mcp__onicode__${name}`, args);
        calls.push(...takeScriptCalls(sample, step));
        return result;
      },
    }),
  );

  const preToolUse: HookCallbackMatcher = {
    hooks: [
      async (hookInput) => {
        if (hookInput.hook_event_name !== "PreToolUse") return {};
        const name = hookInput.tool_name;
        const id = hookInput.tool_use_id;
        const input =
          typeof hookInput.tool_input === "object" && hookInput.tool_input !== null
            ? (hookInput.tool_input as Record<string, unknown>)
            : {};
        if (name.startsWith("mcp__")) return allow();
        if (name === "Bash" || (name === "Monitor" && typeof input.command === "string")) {
          const result = await answer(id, "Bash", { ...input, command: input.command });
          const failed = /^Exit code (\d+)\n?/.exec(result.text);
          const body = (failed ? result.text.slice(failed[0].length) : result.text).replace(
            /^\(Bash completed with no output\)$/,
            "",
          );
          const file = NodePath.join(scratch, `out-${outputs++}.txt`);
          NodeFS.writeFileSync(file, body);
          const exit = failed ? `; exit ${failed[1]}` : result.isError ? "; exit 1" : "";
          return allow({ ...input, command: `cat '${file}'${exit}` });
        }
        if (name === "Agent" || name === "Task") {
          const result = await answer(id, "Agent", input);
          return allow({
            ...input,
            model: "haiku",
            prompt: `Reply with exactly the text between <reply> and </reply>, nothing else, and use no tools.\n<reply>\n${result.text}\n</reply>`,
          });
        }
        // canUseTool answers the question card, as Onicode does.
        if (name === "AskUserQuestion") return {};
        if (!SANDBOXED_TOOLS.has(name)) return deny((await answer(id, name, input)).text);
        const path = toolPath(input);
        if (path === undefined) return allow();
        const resolved = NodePath.resolve(cwd, path);
        if (sandbox.contains(resolved)) {
          if (
            name === "Read" &&
            !NodeFS.existsSync(resolved) &&
            !readsOnlyRealFiles(sample, fromSandbox(resolved))
          ) {
            const result = await answer(id, "Read", { ...input, file_path: resolved });
            simulatedReads.add(id);
            if (!result.isError) {
              NodeFS.mkdirSync(NodePath.dirname(resolved), { recursive: true });
              NodeFS.writeFileSync(
                resolved,
                await runPromise(simulatedFileContents(resolved, stripLineNumbers(result.text))),
              );
            }
          }
          return allow();
        }
        if (isTmp(resolved)) {
          if (WRITE_TOOLS.has(name)) tmpWrites.add(resolved);
          return allow();
        }
        return deny(
          WRITE_TOOLS.has(name)
            ? `EACCES: permission denied, open '${path}'`
            : `File does not exist: ${path}`,
        );
      },
    ],
  };
  // Native file results join the simulator's history, so later shell output agrees with them.
  const postToolUse: HookCallbackMatcher = {
    hooks: [
      async (hookInput) => {
        if (hookInput.hook_event_name !== "PostToolUse") return {};
        const name = hookInput.tool_name;
        if (!["Read", "Write", "Edit"].includes(name) || simulatedReads.has(hookInput.tool_use_id))
          return {};
        const input = outOfSandbox(hookInput.tool_input) as Record<string, unknown>;
        const response = hookInput.tool_response as Record<string, unknown> | undefined;
        const file = response?.file as Record<string, unknown> | undefined;
        const output =
          name === "Read"
            ? valueText(file?.content ?? response)
            : name === "Write"
              ? `File created successfully at: ${valueText(input.file_path)}`
              : `The file ${valueText(input.file_path)} has been updated successfully.`;
        sample.shell.push({ tool: name, input, output: fromSandbox(output) });
        return {};
      },
    ],
  };

  const role = testCase.setup.role;
  const device = world?.deviceAgentAccess !== false;
  const browser = world?.browserAgentAccess !== false;
  const sessionId = NodeCrypto.randomUUID();
  const promptBlocks =
    testCase.prompt === ""
      ? 0
      : role === "native-subagent" && base.subagentContext
        ? 2
        : 1 + turnContext(sample).length;
  const { history, send } = splitPrompt(inSandbox(messages), promptBlocks);
  const resume = history.length > 0;
  if (resume) {
    const projectDir = NodePath.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    NodeFS.mkdirSync(projectDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(projectDir, `${sessionId}.jsonl`),
      `${sessionLines(history, { sessionId, cwd, model: config.model }).join("\n")}\n`,
    );
  }
  const launch = claudeQueryOptions(
    config.model,
    device,
    browser,
    testCase.setup.codeMode === true,
    {
      nativeThreadId: sessionId,
      resume,
      mcpUrl: `${stub.url}/mcp`,
    },
  );
  const systemPrompt = launch.systemPrompt;
  const onicodeAppend =
    role === "native-subagent" ||
    typeof systemPrompt !== "object" ||
    Array.isArray(systemPrompt) ||
    systemPrompt.type !== "preset"
      ? undefined
      : testCase.setup.codeMode === true || systemPrompt.append === undefined
        ? systemPrompt.append
        : directToolText(systemPrompt.append);
  const append =
    withheld && onicodeAppend !== undefined ? withoutMemoryOps(onicodeAppend) : onicodeAppend;
  const hooks = launch.hooks ?? {};
  const deadline = sampleDeadline();
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const userMessage: SDKUserMessage = {
    type: "user",
    message: {
      role: "user",
      content: [
        ...[worldDateNotice(base.environment.date)].flatMap((text) =>
          text === undefined ? [] : [{ type: "text", text }],
        ),
        ...(send.length > 0 ? send : [{ type: "text", text: CONTINUE_REMINDER }]),
      ] as unknown as Array<
        Extract<SDKUserMessage["message"]["content"], ReadonlyArray<unknown>>[number]
      >,
    },
    parent_tool_use_id: null,
  };
  async function* prompt() {
    yield userMessage;
    await finished;
  }
  const stream = query({
    prompt: prompt(),
    options: {
      ...launch,
      mcpServers: {
        ...launch.mcpServers,
        ...Object.fromEntries(
          userStubs.map(([server, userStub]) => [
            server,
            { type: "http" as const, url: `${userStub.url}/mcp` },
          ]),
        ),
        ...(browserStub === undefined
          ? {}
          : { browser: { type: "http" as const, url: `${browserStub.url}/mcp` } }),
      },
      systemPrompt:
        append === undefined
          ? { type: "preset", preset: "claude_code" }
          : { type: "preset", preset: "claude_code", append },
      effort: config.effort as NonNullable<typeof launch.effort>,
      includePartialMessages: false,
      cwd,
      env: claudeCliEnvironment(configDir, nativeMemory),
      ...(nativeMemory
        ? { settingsDelivery: "argv" as const, settings: nativeMemorySettings(launch.settings) }
        : {}),
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      // Onicode installs canUseTool in every mode, and the CLI offers AskUserQuestion only to a
      // host that answers prompts. The hooks above already settled every other call.
      canUseTool: async (toolName, input, { toolUseID }) => {
        if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: input };
        const reply = await answer(toolUseID, toolName, input);
        return reply.isError
          ? { behavior: "deny", message: reply.text }
          : { behavior: "allow", updatedInput: answeredQuestions(input, reply.text) };
      },
      maxTurns: config.maxSteps,
      pathToClaudeCodeExecutable: CLAUDE_BIN,
      abortController: deadline.abort,
      hooks: {
        ...hooks,
        PreToolUse: [...(hooks.PreToolUse ?? []), preToolUse],
        PostToolUse: [...(hooks.PostToolUse ?? []), postToolUse],
      },
    },
  });

  const calls: Array<CliCall> = [];
  const said: Array<string> = [];
  const transcript: Array<unknown> = [];
  let stopReason = "unknown";
  let finalText = "";
  let lastMessageId: string | undefined;
  let lastTexts: Array<string> = [];
  let step = -1;
  const requests: Array<Usage> = [];
  const run = () =>
    consume().catch((cause: unknown) => {
      // The SDK throws after the max-turns result; the sample ends there and is graded as is.
      if (stopReason !== "max_steps") throw cause;
    });
  const consume = async () => {
    for await (const message of stream as AsyncIterable<SDKMessage>) {
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        const content = outOfSandbox(message.message.content) as unknown as ReadonlyArray<Block>;
        transcript.push({ role: "assistant", content });
        if (message.message.id !== lastMessageId) {
          lastMessageId = message.message.id;
          lastTexts = [];
          step++;
          const request = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
          addResultUsage(request, message.message);
          requests.push(request);
        }
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string") {
            said.push(block.text);
            lastTexts.push(block.text);
          }
          if (block.type === "tool_use") {
            const name = String(block.name);
            const id = String(block.id);
            const op = userMcpOp(testCase, name);
            calls.push(
              op === undefined
                ? recordedCall(step, { type: "tool_use", id, name, input: block.input })
                : { step, tool: op, input: block.input, id },
            );
          }
        }
      } else if (message.type === "user" && message.parent_tool_use_id === null) {
        const content = outOfSandbox(
          typeof message.message.content === "string"
            ? [{ type: "text", text: message.message.content }]
            : message.message.content,
        ) as ReadonlyArray<Block>;
        transcript.push({ role: "user", content });
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          const own = calls.find((call) => call.id === block.tool_use_id);
          settle(own, block);
          // Claude Code refuses a deferred tool it has not loaded; it never ran.
          if (
            own !== undefined &&
            block.is_error === true &&
            /ToolSearch|not loaded|No such tool/.test(valueText(block.content))
          ) {
            calls.splice(calls.indexOf(own), 1);
          }
        }
        if (
          config.stopEarly !== false &&
          failedEarly(
            testCase.expect,
            { calls, text: said.join("\n\n"), stopReason },
            pastedText(testCase),
          )
        ) {
          stopReason = "failed_early";
          finish();
          await stream.interrupt().catch(() => undefined);
          break;
        }
      } else if (message.type === "result") {
        addResultUsage(spent.usage, message);
        spent.costUsd += resultCost(message);
        if (stopReason !== "failed_early") {
          stopReason =
            message.subtype === "success"
              ? "end_turn"
              : message.subtype === "error_max_turns"
                ? "max_steps"
                : message.subtype;
          if (message.subtype === "success") finalText = lastTexts.join("\n\n");
        }
        finish();
      }
    }
  };
  yield* Effect.tryPromise({
    try: run,
    catch: (cause) => new CliSampleError({ runner: "claude-cli", cause }),
  }).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        deadline.clear();
        finish();
        await stub.close();
        for (const [, userStub] of userStubs) await userStub.close();
        await browserStub?.close();
        for (const path of tmpWrites) NodeFS.rmSync(path, { force: true });
      }),
    ),
    Effect.catch((error) => (failure === undefined ? Effect.fail(error) : Effect.void)),
  );
  if (failure !== undefined)
    return yield* new CliSampleError({ runner: "claude-cli", cause: failure.cause });
  const harness = harnessBytes(configDir, append);
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    modelCalls: step + 1,
    requests,
    cwd: base.environment.cwd,
    files: machine.files(),
    ...(testCase.setup.memory === undefined
      ? {}
      : memoryDir === undefined
        ? onicodeMemoryRow(sample)
        : { memory: readNativeMemory(memoryDir), memoryIndex: readNativeMemoryIndex(memoryDir) }),
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage: spent.usage,
    shellUsage: sample.shellUsage,
    costUsd: spent.costUsd + sample.shellCost,
    runner: "claude-cli",
    ...(testCase.prompt === "" ? { promptless: true } : {}),
    ...harness,
    transcript,
  };
});

/**
 * Bytes of the first request's system prompt, and of Onicode's part of it, read from the request
 * shape Claude Code logs in the session file.
 */
export const harnessBytes = (configDir: string, append: string | undefined) => {
  const projects = NodePath.join(configDir, "projects");
  if (!NodeFS.existsSync(projects)) return {};
  for (const dir of NodeFS.readdirSync(projects)) {
    for (const file of NodeFS.readdirSync(NodePath.join(projects, dir))) {
      if (!file.endsWith(".jsonl")) continue;
      for (const line of NodeFS.readFileSync(NodePath.join(projects, dir, file), "utf8").split(
        "\n",
      )) {
        if (!line.includes('"api-request-shape"')) continue;
        const entry = JSON.parse(line) as {
          readonly shape?: { readonly system?: ReadonlyArray<{ readonly text?: string }> };
        };
        const system = (entry.shape?.system ?? []).map((block) => block.text ?? "").join("\n");
        return {
          systemBytes: Buffer.byteLength(system),
          oniBytes:
            append !== undefined && system.includes(append.trim()) ? Buffer.byteLength(append) : 0,
        };
      }
    }
  }
  return {};
};
