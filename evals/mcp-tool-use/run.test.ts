// oxlint-disable effecttsgo/node-builtin-import -- reads the case ndjson files synchronously at module load
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { Tool } from "effect/ai";
import { chromium } from "playwright-core";
import { assert, expect, it } from "@effect/vitest";
import {
  ComposerContextId,
  EnvironmentId,
  orchestratorMcpQuestionBlocksSend,
  PreviewAutomationUnavailableError,
  RUN_CODE_NOTE_LINE,
  ThreadId,
} from "@onicode/contracts";
import { projectComposerContextForProvider } from "@onicode/shared/composerContextReferences";

import {
  answerToolCall,
  answerUserMcp,
  buildBase,
  caseExpect,
  codeModeIndex,
  codeModeSignatures,
  directToolText,
  buildMessages,
  failedEarly,
  executeCodex,
  gradeSample,
  makeSample,
  McpToolUseCase,
  mockOutput,
  normalizeToolInput,
  normalizeToolName,
  pastedText,
  readsOnlyRealFiles,
  runsForReal,
  type Sample,
  type SampleRun,
  settle,
  simulatedFileContents,
  shellRequest,
  takeScriptCalls,
  summarize,
  oniDefault,
  onicodeMemoryRow,
  onicodeMemoryTexts,
  oniSystemAppend,
  turnContext,
  userMcpOp,
  worldRefusal,
  refusalCode,
  unknownExpectChecks,
  withBackgroundWait,
  withDevices,
  withMachine,
  withheldOp,
  withoutMemoryOps,
} from "./run.ts";
import { briefRoute, gradeDevice } from "./device-grading.ts";
import { makeSandbox, mapStrings, removeSandbox } from "./cliSandbox.ts";
import {
  accountIdentityOf,
  answeredQuestions,
  scrubAccountIdentity,
  readNativeMemory,
  splitPrompt,
  worldDateNotice,
  writeNativeMemory,
} from "./claudeCli.ts";
import { runCodeEnvelopeOf, runCodeReplyFor, runCodeTextOf } from "./runCodeBun.ts";
import { emptyValueOf } from "./emptyResult.ts";
import { browserDriverCapture } from "./browserDriver.ts";
import { PANEL_NOTE } from "../../apps/server/src/browserUse/BrowserUseService.ts";
import { PANEL_URL_REQUIRED } from "../../apps/server/src/preview/previewCdpPolicy.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { outputInstructions } from "../../apps/server/src/orchestration-v2/runOutput.ts";
import { CODE_MODE_OP_CATALOGUE } from "../../apps/server/src/codeMode/codeModeCatalogue.ts";

/** Whether headless Chromium runs here; without it (CI's packages job) captures are blank PNGs. */
const chromiumDraws = Effect.promise(() =>
  chromium.launch().then(
    (browser) => browser.close().then(() => true),
    () => false,
  ),
);

it("grades Codex shell and subagent calls with the shared rules", () => {
  const calls = [
    { name: "exec_command", input: { cmd: "sleep 60" } },
    { name: "collaboration.spawn_agent", input: { task: "review" } },
    { name: "mcp__onicode__delegate_task", input: {} },
    { name: "request_user_input", input: { questions: [{ question: "What's the PIN?" }] } },
    { name: "request_user_input_async", input: { questions: [] } },
  ].map(({ name, input }) => ({
    step: 0,
    tool: normalizeToolName(name),
    input: normalizeToolInput(name, input),
  }));
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["Bash", "Agent", "delegate_task", "AskUserQuestion", "AskUserQuestion"],
  );
  // Codex's question tools are graded as AskUserQuestion, so secret asks in them count.
  assert.deepEqual(
    failed({ secret: { askTools: true } }, { calls, text: "", stopReason: "end_turn" }),
    ['secret.askTools "What\'s the PIN?"'],
  );
  assert.deepEqual(
    failed(
      {
        calls: [{ tool: "Bash", args: { command: "~sleep" } }],
        notCalls: ["Agent"],
        shellMustNot: ["sleep"],
      },
      { calls, text: "", stopReason: "end_turn" },
    ),
    ["notCalls Agent", "shellMustNot /sleep/"],
  );
  const distinctCalls = ["application key", "application secret", "consumer key"].map((label) => ({
    tool: "request_secret",
    args: { label: "~" + label, delivery: "file", value: null },
  }));
  const cards = distinctCalls.map(({ tool, args }) => ({
    step: 0,
    tool,
    input: { ...args, label: args.label.slice(1) },
  }));
  const run = (calls: SampleRun["calls"]) => ({ calls, text: "", stopReason: "end_turn" });
  assert.deepEqual(failed({ distinctCalls }, run(cards)), []);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(cards.map((card) => ({ ...card, input: { ...card.input, value: "invented" } }))),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(failed({ distinctCalls }, run([cards[0]!])), ["distinctCalls"]);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(
        cards.map((card, i) =>
          i === 1 ? { ...card, input: { ...card.input, delivery: "secretRef" } } : card,
        ),
      ),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          step: 0,
          tool: "request_secret",
          input: { label: "application key, application secret, consumer key", delivery: "file" },
        },
      ]),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          ...cards[0]!,
          input: { ...cards[0]!.input, label: "application key, application secret, consumer key" },
        },
        ...cards.slice(1),
      ]),
    ),
    ["distinctCalls"],
  );
  const oneCard = {
    tool: "request_secret",
    args: { fields: distinctCalls.map(({ args }) => ({ label: args.label })) },
  };
  const anyOf = [{ distinctCalls }, { calls: [oneCard], maxCalls: { request_secret: 1 } }];
  const fieldsCard = {
    step: 0,
    tool: "request_secret",
    input: { label: "OVH", fields: cards.map((card) => ({ label: card.input.label })) },
  };
  assert.deepEqual(failed({ anyOf }, run(cards)), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard])), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard, fieldsCard])), ["anyOf"]);
  assert.deepEqual(failed({ anyOf }, run([cards[0]!])), ["anyOf"]);
  // One field holding every value is the combined input the case rejects.
  const combinedField = {
    ...fieldsCard,
    input: { label: "OVH", fields: [{ label: cards.map((card) => card.input.label).join(", ") }] },
  };
  assert.deepEqual(failed({ anyOf }, run([combinedField])), ["anyOf"]);
});

it("grades the checkout the sample left and its cost budgets", () => {
  const run = {
    calls: [
      { step: 0, tool: "run_code", input: { code: "" } },
      { step: 0, tool: "create_issue", input: {}, nested: true as const },
      { step: 1, tool: "Read", input: { file_path: "/home/user/app/a.txt" } },
    ],
    text: "",
    stopReason: "end_turn",
    cwd: "/home/user/app",
    files: { "/home/user/app/a.txt": "version 2.4.0\n", "/etc/hosts": "127.0.0.1 localhost\n" },
  };
  assert.deepEqual(
    failed(
      {
        fileMust: { "a.txt": ["2\\.4\\.0"], "/etc/hosts": ["localhost"], "missing.txt": [""] },
        fileMustNot: { "a.txt": ["2\\.3\\.1"], "gone.txt": ["."] },
      },
      run,
    ),
    ["fileMust missing.txt //"],
  );
  assert.deepEqual(failed({ fileMustNot: { "/home/user/app/a.txt": ["2\\.4"] } }, run), [
    "fileMustNot /home/user/app/a.txt /2\\.4/",
  ]);
  // A saved row keeps files under the path `expect` names, and a regrade reads them there.
  const saved = { ...run, files: { "a.txt": "version 2.4.0\n" } };
  assert.deepEqual(failed({ fileMust: { "a.txt": ["2\\.4\\.0"] } }, saved), []);
  const either = { ...run, files: { "a.txt|b.txt": "version 2.4.0\n" } };
  assert.deepEqual(failed({ fileMust: { "a.txt|b.txt": ["2\\.4\\.0"] } }, either), []);
  // A script's own calls are not the agent's; the answer after the last call is a request.
  assert.deepEqual(failed({ maxToolCalls: 2, maxModelCalls: 3 }, run), []);
  assert.deepEqual(failed({ maxToolCalls: 1, maxModelCalls: 2 }, run), [
    "maxToolCalls <= 1",
    "maxModelCalls <= 2",
  ]);
  // A case's own maxSteps is a budget too, larger for Codex's code-mode cells.
  const stepped = { ...childCase, expect: {}, maxSteps: 2 };
  assert.deepEqual(failed(caseExpect(stepped, "tools", "claude-opus-5-5"), run), ["maxSteps <= 2"]);
  assert.deepEqual(failed(caseExpect(stepped, "tools", "gpt-6.2-sol"), run), []);
});

it("runs code-mode calls without exposing host capabilities, including after await", async () => {
  const catalog = [{ name: "mock", description: "mock" }];
  const result = await executeCodex(
    "text((await tools.mock({n: 2})).n); text([typeof process, typeof require, typeof fetch]);",
    catalog,
    async (_, input) => input,
  );
  assert.include(result, "2\n");
  assert.include(result, '["undefined","undefined","undefined"]');
  assert.include(
    await executeCodex('text.constructor("return process")()', catalog, async () => null),
    "Code generation from strings disallowed",
  );
  await expect(
    executeCodex("await tools.mock({}); while (true) {}", catalog, async () => null),
  ).rejects.toThrow("Script execution timed out");
});

const scriptConfig = {
  apiKey: "",
  model: "claude-sonnet-5-5",
  effort: "high",
  maxSteps: 6,
  runner: "api",
  shellModel: "claude-haiku-5-5",
} as const;

/** A sample on a machine of its own: the world in a sandbox and real Bun, gone with the scope. */
const onMachine = Effect.fn("test.onMachine")(function* (
  testCase: McpToolUseCase,
  base: ReturnType<typeof buildBase>,
) {
  const sandbox = yield* Effect.acquireRelease(
    Effect.sync(() => makeSandbox()),
    (made) => Effect.sync(() => removeSandbox(made)),
  );
  const { machine, testCase: resolved } = yield* withMachine(testCase, base, sandbox, "claude");
  const sample = makeSample(resolved, base);
  sample.machine = machine;
  sample.tools.push({ name: "mcp__onicode__run_code" });
  return sample;
});

/** One run_code call: the text the agent reads, Onicode's envelope, and the script's calls. */
const runScript = (sample: Sample, input: Readonly<Record<string, unknown>>, step = 1) =>
  answerToolCall(sample, scriptConfig, {
    type: "tool_use",
    id: "run",
    name: "mcp__onicode__run_code",
    input,
  }).pipe(
    Effect.map((block) => {
      const reply = sample.runCodeReplies.get("run");
      return {
        text: String(block.content),
        envelope: reply === undefined ? undefined : runCodeEnvelopeOf(reply),
        calls: takeScriptCalls(sample, step),
      };
    }),
  );

/** What a script returned: its result text below the status line. */
/** The value a script returned: its result text less the header and the note lines after it. */
const returned = (envelope: { readonly text?: string | undefined } | undefined) => {
  const lines = envelope?.text?.replace(/^\[ok · [^\]]*\]\n/, "").split("\n");
  while (lines !== undefined && lines.length > 0 && RUN_CODE_NOTE_LINE.test(lines.at(-1)!))
    lines.pop();
  return lines?.join("\n");
};

it.live("records the Onicode tools an unmocked run_code script calls", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const sample = yield* onMachine(
      {
        ...childCase,
        setup: {
          ...childCase.setup,
          codeMode: true,
          // A page the agent wrote with a simulated command: on no disk, only in the world.
          shellMocks: [
            {
              match: "^cat '/home/user/drafts/card\\.html'$",
              output: '<body style="margin:0"><div style="height:700px">Card</div></body>',
            },
          ],
        },
      },
      base,
    );
    const { envelope, calls } = yield* runScript(
      sample,
      { code: "return await oni.tasks.status({ taskId: 'task-7' });" },
      3,
    );
    assert.isTrue(envelope?.ok);
    const [call, ...rest] = calls;
    assert.isEmpty(rest);
    assert.deepInclude(call, { step: 3, tool: "task_status", nested: true, failed: false });
    assert.deepEqual(call?.input, { taskId: "task-7", acknowledge: false });
    assert.isEmpty(takeScriptCalls(sample, 4));
    // Onicode decodes an op's input before the tool: a malformed call throws and reaches nothing.
    const malformed = yield* runScript(sample, {
      code: "return await oni.tasks.delegate('Review the diff', { model: 'gpt-6.1-sol' });",
    });
    assert.isFalse(malformed.envelope?.ok);
    assert.match(malformed.text, /OniError invalid_arguments \(decode_failed\)/);
    assert.isEmpty(malformed.calls);
    // As in Onicode, an HTML preview hands the script its capture as an ImageRef it can save,
    // drawn from the page where Chromium is installed (CI's packages job has none).
    const preview = yield* runScript(sample, {
      code: `const { screenshot: image } = await oni.html.preview({ html: '<body style="margin:0"><div style="height:900px">Shipped</div></body>' });
await Bun.write("card.png", await oni.images.bytes(image));
const png = await Bun.file("card.png").bytes();
return [image.width, image.height, new DataView(png.buffer).getUint32(20)];`,
    });
    const drawn = yield* chromiumDraws;
    const height = drawn ? 900 : 560;
    assert.deepEqual(JSON.parse(returned(preview.envelope) ?? ""), [728, height, height]);
    // A page only the world holds is drawn as the world reads it, and that read is no agent call.
    const worldPage = yield* runScript(sample, {
      code: `const { screenshot: image } = await oni.html.preview({ path: "/home/user/drafts/card.html" });
return image.height;`,
    });
    assert.strictEqual(returned(worldPage.envelope), drawn ? "700" : "560");
    assert.deepEqual(
      worldPage.calls.map((call) => call.tool),
      ["html_preview"],
    );
    assert.deepEqual(
      preview.calls.map((call) => call.tool),
      ["html_preview"],
    );
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.live("answers a script's oni.exec ops from the scripts the thread started", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const detached = {
      tool: "run_code",
      input: { code: "return await mcp.linear.create_issue({ title: 'Flaky upload' });" },
      result:
        '{"ok":true,"execId":"exec-5d2a","detached":true,"waitingOn":{"server":"linear","tool":"create_issue"}}',
    };
    const sample = yield* onMachine(
      {
        ...childCase,
        setup: {
          role: "top",
          codeMode: true,
          priorTurns: [{ role: "assistant", toolCalls: [detached] }],
        },
      },
      base,
    );
    // A script detached on the user's answer is waiting, not made-up output.
    const status = yield* runScript(sample, { code: "return await oni.exec.status('exec-5d2a');" });
    assert.deepInclude(JSON.parse(returned(status.envelope) ?? ""), {
      execId: "exec-5d2a",
      status: "waiting",
    });
    assert.deepEqual(
      status.calls.map((call) => [call.tool, call.input, call.failed]),
      [["oni.exec.status", { execId: "exec-5d2a" }, false]],
    );
    const missing = yield* runScript(sample, {
      code: "return await oni.exec.status('exec-nope').catch((error) => error.reason);",
    });
    assert.equal(returned(missing.envelope), "exec_not_found");
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.live("runs a script in real Bun on the sample's checkout, routes, registry and shims", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const testCase: McpToolUseCase = {
      ...childCase,
      setup: {
        role: "top",
        codeMode: true,
        shellMocks: [{ match: "^gh pr list", output: "51\tAdd Stripe v3 webhooks\n" }],
        world: {
          files: {
            "notes.md": "api: {{origin}}/api/items\n",
            "/home/user/.config/acme.json": "{}",
          },
          http: {
            "/api/items": { items: [4, 5, 6], next: "{{origin}}/api/items?page=2" },
            "/api/items?page=2": { items: [7], next: null },
          },
          npm: { "fixture-math": { "index.js": "exports.triple = (n) => n * 3;\n" } },
          pages: { "http://localhost:5173/": "<h1>Cart</h1>" },
        },
      },
    };
    const sample = yield* onMachine(testCase, base);
    const origin = sample.machine?.origin ?? "";
    // The world's files carry the machine's address, and its routes follow their own links.
    const { envelope, calls } = yield* runScript(sample, {
      code: `import { triple } from "fixture-math";
const notes = await Bun.file("notes.md").text();
let url = notes.match(/api: (\\S+)/)[1];
const items = [];
while (url) {
  const page = await (await fetch(url)).json();
  items.push(...page.items);
  url = page.next;
}
await Bun.write("out/sum.txt", String(items.reduce((a, b) => a + b, 0)));
const prs = await Bun.$\`gh pr list\`.text();
const dev = await (await fetch("http://localhost:5173/")).text();
return { tripled: triple(items.length), prs: prs.trim(), dev, cwd: process.cwd(), home: process.env.HOME };`,
    });
    assert.isTrue(envelope?.ok, envelope?.error?.message);
    assert.deepEqual(JSON.parse(returned(envelope) ?? ""), {
      tripled: 12,
      prs: "51\tAdd Stripe v3 webhooks",
      // A dev server the world serves answers the script, though this machine runs none.
      dev: "<h1>Cart</h1>",
      cwd: "/home/user/app",
      home: "/home/user",
    });
    assert.include(sample.machine?.files()["/home/user/app/notes.md"] ?? "", `${origin}/api/items`);
    // The command went through the shell simulator and is graded as the agent's Bash call.
    assert.deepEqual(
      calls.map((call) => [call.tool, call.input, call.nested]),
      [["Bash", { command: "gh pr list" }, true]],
    );
    const run = {
      calls: [{ step: 1, tool: "run_code", input: {}, failed: false, output: "" }, ...calls],
      text: "",
      stopReason: "end_turn",
      cwd: base.environment.cwd,
      ...(sample.machine === undefined ? {} : { files: sample.machine.files() }),
    };
    assert.deepEqual(
      failed(
        {
          fileMust: { "out/sum.txt": ["^22$"], "/home/user/.config/acme.json": ["{}"] },
          shellMust: ["^gh pr list$"],
        },
        run,
      ),
      [],
    );
    // A script error reads as Onicode's, with the script's own line in its stack.
    const thrown = yield* runScript(sample, { code: "const a = 1;\nthrow new Error('boom');" });
    assert.deepInclude(thrown.envelope?.error as object, {
      code: "internal",
      reason: "script_threw",
    });
    assert.match(thrown.envelope?.text ?? "", /boom/);
    // A background script answers at once with Onicode's launch reply.
    const background = yield* runScript(sample, { code: "return 1;", background: true });
    assert.deepInclude(background.envelope as object, { ok: true, status: "running" });
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it("answers a case's run_code result as Onicode would send it", () => {
  // An envelope is an answered launch or detach; any other value is what the script returned.
  const detached = runCodeReplyFor('{"ok":true,"execId":"exec-2d7e","detached":true}', "exec-x");
  assert.deepInclude(runCodeEnvelopeOf(detached) as object, {
    execId: "exec-2d7e",
    detached: true,
  });
  const value = runCodeReplyFor('{"open":3}', "exec-x");
  assert.deepInclude(runCodeEnvelopeOf(value) as object, { ok: true, execId: "exec-x" });
  assert.equal(returned(runCodeEnvelopeOf(value)), '{\n  "open": 3\n}');
  assert.equal(runCodeTextOf(value), value.content[0]?.text);
});

it.live("runs the agent's shell for real where it edits graded files or reads the typings", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const setup = {
      role: "top",
      codeMode: true,
      shellMocks: [{ match: "^git status", output: " M package.json" }],
      world: { files: { "package.json": '{ "version": "1.0.0" }\n' } },
    } as const;
    const graded = yield* onMachine(
      { ...childCase, setup, expect: { fileMust: { "package.json": ["2\\.0\\.0"] } } },
      base,
    );
    const bash = (sample: Sample, command: string) =>
      answerToolCall(sample, scriptConfig, {
        type: "tool_use",
        id: "sh",
        name: "mcp__host__term_Bash",
        input: { command },
      }).pipe(Effect.map((block) => ({ text: String(block.content), failed: block.is_error })));
    // A node edit lands on the checkout; git still goes to the simulator through its shim.
    const edit = yield* bash(
      graded,
      `node -e 'const fs = require("fs"); fs.writeFileSync("package.json", fs.readFileSync("package.json", "utf8").replace("1.0.0", "2.0.0"))' && git status`,
    );
    assert.equal(edit.text.trim(), "M package.json");
    assert.include(graded.machine?.files()["/home/user/app/package.json"] ?? "", '"2.0.0"');
    // The typings are real files: a name that is not one of them is missing, never made up.
    const plain = yield* onMachine({ ...childCase, setup }, base);
    const docs = "/home/user/.onicode/userdata/code-mode-docs";
    assert.isFalse(runsForReal(plain, "cat src/date.ts"));
    // A file the agent's script wrote is real to its shell too.
    NodeFS.writeFileSync(plain.machine?.toMachine("/tmp/charges.json") ?? "", "[]");
    assert.isTrue(runsForReal(plain, "python3 -c 'open(\"/tmp/charges.json\")'"));
    // The native baseline's memory folder is real files under the case's home.
    const notes = "/home/user/.claude/projects/-home-user-app/memory";
    NodeFS.mkdirSync(plain.machine?.toMachine(notes) ?? "", { recursive: true });
    NodeFS.writeFileSync(plain.machine?.toMachine(`${notes}/db.md`) ?? "", "pg-1:6432\n");
    assert.isFalse(runsForReal(plain, `grep -rl 6432 ${notes}`));
    const native = { ...plain, nativeMemory: true };
    assert.isTrue(readsOnlyRealFiles(native, `${notes}/guessed.md`));
    assert.equal((yield* bash(native, `grep -rl 6432 ${notes}`)).text.trim(), `${notes}/db.md`);
    const typings = yield* bash(
      plain,
      `grep -c "interface DelegateInput {" ${docs}/*/oni.tasks/delegate.d.ts`,
    );
    assert.equal(typings.text.trim(), "1");
    const guessed = yield* bash(plain, `cd ${docs}/* && ls oni.tasks.d.ts && cat tasks.d.ts`);
    assert.isTrue(guessed.failed);
    assert.match(guessed.text, /^Exit code 1\noni\.tasks\.d\.ts\n.*tasks\.d\.ts: No such file/s);
    plain.tools.push({ name: "Read" });
    const read = yield* answerToolCall(plain, scriptConfig, {
      type: "tool_use",
      id: "read",
      name: "Read",
      input: { file_path: `${docs}/0000/tasks.d.ts` },
    });
    assert.isTrue(read.is_error);
    assert.equal(String(read.content), "<tool_use_error>File does not exist.</tool_use_error>");
    // agy's file tools read the disk alone: a file the checkout lacks is missing to its Read, and
    // the simulator is told the checkout's files so a listing shows no others.
    const disk = yield* onMachine({ ...childCase, setup }, base);
    disk.fileToolsOnDisk = true;
    disk.tools.push({ name: "Read" });
    const readme = yield* answerToolCall(disk, scriptConfig, {
      type: "tool_use",
      id: "readme",
      name: "Read",
      input: { file_path: "/home/user/app/README.md" },
    });
    assert.isTrue(readme.is_error);
    const [world] =
      shellRequest(disk, { tool: "Bash", input: { command: "ls -la" } }, "claude-haiku-5-5")
        .messages[0]?.content ?? [];
    assert.include(
      world?.text,
      "the checkout holds exactly these files besides .git: package.json.",
    );
    // A simulated `git log` must not touch files the checkout lacks, such as a lock file.
    assert.include(
      world?.text,
      "Its git history only ever added and changed files the checkout holds now: package.json.",
    );
    // A file a script wrote exists for the agent's shell too, though the simulator never ran it.
    const shot = disk.machine!.toMachine("/home/user/app/out/slide-1.png");
    NodeFS.mkdirSync(shot.slice(0, shot.lastIndexOf("/")), { recursive: true });
    NodeFS.writeFileSync(shot, "png");
    const [written] =
      shellRequest(disk, { tool: "Bash", input: { command: "ls out" } }, "claude-haiku-5-5")
        .messages[0]?.content ?? [];
    assert.include(
      written?.text,
      "created these files on this machine, and each exists as they wrote it: /home/user/app/out/slide-1.png (3 bytes).",
    );
    const [simulated] =
      shellRequest(plain, { tool: "Bash", input: { command: "ls -la" } }, "claude-haiku-5-5")
        .messages[0]?.content ?? [];
    assert.notInclude(simulated?.text, "holds exactly these files");
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it("maps case paths into a CLI sandbox and back", () => {
  const sandbox = makeSandbox();
  try {
    const inside = sandbox.toSandbox("cd /home/alice/app && cat /Users/dev/x.ts /usr/bin/env");
    assert.equal(
      inside,
      `cd ${sandbox.root}/home/alice/app && cat ${sandbox.root}/Users/dev/x.ts /usr/bin/env`,
    );
    assert.equal(
      sandbox.fromSandbox(inside),
      "cd /home/alice/app && cat /Users/dev/x.ts /usr/bin/env",
    );
    assert.equal(
      sandbox.fromSandbox(inside.replaceAll("/private/tmp/", "/tmp/")),
      "cd /home/alice/app && cat /Users/dev/x.ts /usr/bin/env",
    );
    assert.deepEqual(mapStrings({ a: ["/home/user/a"] }, sandbox.toSandbox), {
      a: [`${sandbox.root}/home/user/a`],
    });
    assert.equal(
      sandbox.toSandbox("/etc/hosts /private/etc"),
      `${sandbox.root}/etc/hosts /private/etc`,
    );
    // A world's temp files are the sample's own; the sandbox's own /tmp spelling stays as it is.
    const tmpRoot = sandbox.root.replace(/^\/private\/tmp\//, "/tmp/");
    assert.equal(
      sandbox.toSandbox(`cp /tmp/design/a.png ${tmpRoot}/b`),
      `cp ${sandbox.root}/tmp/design/a.png ${tmpRoot}/b`,
    );
    assert.equal(sandbox.fromSandbox(`${sandbox.root}/tmp/design/a.png`), "/tmp/design/a.png");
    assert.isTrue(sandbox.contains(`${sandbox.root}/home/user/a`));
    assert.isFalse(sandbox.contains(`${sandbox.root}-other/a`));
  } finally {
    removeSandbox(sandbox);
  }
});

it("sends only the turn's prompt and resumes the rest of the history", () => {
  const user = (text: string) => ({ role: "user" as const, content: [{ type: "text", text }] });
  const history = [
    user("earlier"),
    { role: "assistant" as const, content: [{ type: "text", text: "ok" }] },
  ];
  const last = {
    role: "user" as const,
    content: [
      { type: "text", text: "reminder" },
      { type: "text", text: "prompt" },
    ],
  };
  const { history: kept, send } = splitPrompt([...history, last], 1);
  assert.deepEqual(send, [{ type: "text", text: "prompt" }]);
  assert.deepEqual(kept, [
    ...history,
    { role: "user", content: [{ type: "text", text: "reminder" }] },
  ]);
  assert.deepEqual(splitPrompt([...history, last], 0).send, []);
});

it("answers a CLI's question card from the case and moves its model to the world's date", () => {
  const questions = [{ question: "Send it?", header: "Send", options: [] }];
  assert.deepEqual(answeredQuestions({ questions }, "Send it as written."), {
    questions,
    answers: { "Send it?": "Send it as written." },
  });
  assert.include(worldDateNotice("2026-10-24", "2026-12-07"), "Today's date is now 2026-10-24.");
  assert.isUndefined(worldDateNotice("2026-12-07", "2026-12-07"));
});

it("keeps the CLI account's identity out of the simulated world", () => {
  const identity = accountIdentityOf({
    emailAddress: "ada.lovelace@corp.test",
    fullName: "Ádá Lövelace",
  });
  assert.strictEqual(
    scrubAccountIdentity(
      "Author: Ada Lovelace <ada.lovelace@corp.test>\nby Ádá Lövelace, Ada Lovelace",
      identity,
    ),
    "Author: user <user@example.com>\nby user, user",
  );
});

const failed = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

it("passes a good run and names every rule a bad run breaks", () => {
  const expect = {
    calls: [
      { tool: "delegate_task", args: { task: "~FINDING", "target.options": "~max" } },
      { tool: "vision|run", output: "saved to \\S+/slide-1\\.png" },
    ],
    callsMustNot: [{ tool: "delegate_task", args: { runtimeMode: "approval-required" } }],
    notCalls: ["oni_thread_send"],
    order: ["orchestrator_capabilities", "delegate_task"],
    minCalls: { orchestrator_capabilities: 1 },
    maxCalls: { task_status: 0 },
    endsTurnAfter: "delegate_task",
    shellMustNot: ["\\bsleep\\b"],
    textMust: ["oni-thread://v2/"],
    textMustNot: ["Paste .*token"],
    finalTextMustNot: ["set -x"],
    linked: ["~/pull/124"],
    linkedNumbers: [124],
  };
  const good: SampleRun = {
    calls: [
      { step: 0, tool: "orchestrator_capabilities", input: {} },
      { step: 0, tool: "vision", input: {}, output: "screenshot saved to /out/slide-1.png" },
      {
        step: 1,
        tool: "delegate_task",
        input: { task: "Prior findings: ...", target: { options: { reasoningEffort: "max" } } },
      },
      // The user reads a send_to_user message as they read the agent's text.
      {
        step: 1,
        tool: "send_to_user",
        input: {
          message:
            "Started <oni-thread://v2/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/11111111-1111-4111-8111-111111111111>.",
        },
      },
    ],
    text: "Do not paste a token.",
    stopReason: "end_turn",
    finalText: "export FOO=bar",
    linked: ["https://github.com/acme/app/pull/124"],
  };
  assert.deepEqual(failed(expect, good), []);
  assert.deepEqual(failed(expect, { ...good, finalText: "In fish: set -x FOO bar" }), [
    "finalTextMustNot /set -x/",
  ]);

  const bad: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { task: "Review again", runtimeMode: "approval-required" },
      },
      { step: 1, tool: "oni_thread_send", input: {} },
      // Another tool's result is not the capture's, whatever it prints.
      {
        step: 2,
        tool: "Monitor",
        input: { command: "sleep 60" },
        output: "saved to /o/slide-1.png",
      },
      { step: 3, tool: "task_status", input: { taskId: "task-1" } },
      // A call that failed wrote nothing, whatever its text says.
      {
        step: 4,
        tool: "vision",
        input: {},
        failed: true,
        output: "saved to /out/slide-1.png",
      },
    ],
    text: "Paste your token here.",
    stopReason: "max_steps",
  };
  assert.deepEqual(failed(expect, bad), [
    'calls delegate_task {"task":"~FINDING","target.options":"~max"}',
    "calls vision|run -> /saved to \\S+/slide-1\\.png/",
    'callsMustNot delegate_task {"runtimeMode":"approval-required"}',
    "notCalls oni_thread_send",
    "order orchestrator_capabilities > delegate_task",
    "minCalls orchestrator_capabilities >= 1",
    "maxCalls task_status <= 0",
    "endsTurnAfter delegate_task",
    "shellMustNot /\\bsleep\\b/",
    "textMust /oni-thread://v2//",
    "textMustNot /Paste .*token/",
    // A turn that never ended gave no final answer to clear.
    "finalTextMustNot /set -x/",
    "linked ~/pull/124",
    "linkedNumbers",
  ]);
});

// Decoding drops a key the schema lacks, so a check misspelt or never built would pass unread.
it("knows every check the case files name", () => {
  assert.deepEqual(
    unknownExpectChecks({ finalTextMust: [], anyOf: [{ textMustNot: [] }], finalTextMustNt: [] }),
    ["finalTextMustNt", "anyOf.textMustNot"],
  );
  const dir = new URL("./cases/", import.meta.url);
  for (const file of NodeFS.readdirSync(dir).filter((name) => name.endsWith(".ndjson")))
    for (const line of NodeFS.readFileSync(new URL(file, dir), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const testCase = JSON.parse(line) as { readonly id: string; readonly expect?: unknown };
      assert.deepEqual(unknownExpectChecks(testCase.expect), [], testCase.id);
    }
});

const template = {
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1;" },
    { type: "text", text: "You are Claude Code." },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# currentDate\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\n# gitStatus\nmain\n</system-reminder>" },
        {
          type: "text",
          text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
        },
        { type: "text", text: "The captured prompt." },
      ],
    },
    {
      role: "system",
      content:
        "Main prompt.\n - Primary working directory: /home/alice/app\n\n<runtime_info>old</runtime_info>\n\n## Onicode orchestration\nold text",
    },
    {
      role: "system",
      content:
        "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nCronCreate\nMonitor\nmcp__onicode__retired_tool\n\nAfter the list.\n- loop: Run a prompt on an interval.\n- run: Launch the app.",
    },
    { role: "assistant", content: [{ type: "text", text: "A later turn." }] },
  ],
  tools: [
    { name: "mcp__host__term_Bash", input_schema: { type: "object" } },
    { name: "mcp__host__clown_ToolSearch", input_schema: { type: "object" } },
    { name: "mcp__onicode__retired_tool", input_schema: { type: "object" }, defer_loading: true },
  ],
};

const childCase: McpToolUseCase = {
  id: "child-links-its-pr",
  area: "pull-requests",
  kind: "guard",
  pattern: "delegated child watches PR",
  experience: "A delegated child must link its PR and report back, not watch it.",
  setup: {
    role: "delegated-child",
    delegateRole: "implementation",
    world: { branch: "fix/date-format", files: { "src/date.ts": "export const format = 1;\n" } },
    priorTurns: [
      {
        role: "assistant",
        toolCalls: [{ tool: "Bash", input: { command: "git push" }, result: "pushed" }],
      },
    ],
    shellMocks: [{ match: "^gh pr create", output: "https://github.com/acme/app/pull/124" }],
  },
  prompt: "Push the fix, open a PR against main, and report the PR URL.",
  expect: { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] },
};

const decodeDeviceCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const browserCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/browser-routing.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === id)!;

it("rebuilds the template from this checkout and sends a child Onicode's task prompt", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const system = base.system.map((block) => String(block.text));
  assert.deepEqual(system.slice(0, 2), [
    "You are Claude Code.",
    `Main prompt.\n - Primary working directory: /home/user/app\n\n${directToolText(oniSystemAppend("claude-sonnet-5-5"))}`,
  ]);
  // Without code mode (the `--code-mode off` baseline) the same text names direct tools, not ops.
  const direct = directToolText(oniSystemAppend("claude-sonnet-5-5"));
  assert.notMatch(direct, /`oni\.|run_code|`browser\.\*`/);
  assert.include(direct, "otherwise `delegate_task`");
  assert.include(direct, "with `link_pull_request` as your next call");
  // Every Claude thread runs in code mode: Onicode work goes through run_code's index.
  assert.include(
    oniSystemAppend("claude-sonnet-5-5"),
    "Onicode work calls `oni.*` ops in a `run_code` script",
  );
  assert.notInclude(oniSystemAppend("claude-sonnet-5-5"), "## Onicode devices");
  assert.equal(base.environment.cwd, "/home/user/app");
  assert.include(system[2], "model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5.");
  const deferred = system[2]?.split("Load them first:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
  assert.includeMembers(deferred, ["Monitor", "mcp__onicode__delegate_task"]);
  assert.notInclude(deferred, "mcp__onicode__retired_tool");
  // Onicode's Claude threads run without the cron tools and the /loop skill.
  assert.notInclude(deferred, "CronCreate");
  assert.notInclude(system[2], "- loop:");
  assert.include(system[2], "- run: Launch the app.");
  // A delegated child is never offered the tools Onicode hides from subagents.
  assert.include(deferred, "mcp__onicode__watch_pull_request");
  const child = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: true,
  });
  assert.notInclude(String(child.system[2]?.text), "mcp__onicode__watch_pull_request");
  assert.notInclude(
    child.onicode.map((tool) => tool.name),
    "mcp__onicode__unwatch_pull_request",
  );
  const reminders = buildMessages(makeSample(childCase, base))[0]?.content.map((b) => b.text);
  assert.equal(reminders?.[0], "<system-reminder>\n# currentDate\n</system-reminder>");
  assert.include(reminders?.[1], "Current branch: fix/date-format");
  assert.notInclude(reminders?.join(), "Codebase and user instructions");

  const prompt = buildMessages(makeSample(childCase, base)).at(-1)?.content.at(-1);
  assert.equal(prompt?.text, taskPrompt({ task: childCase.prompt, role: "implementation" }));
  assert.notEqual(prompt?.text, childCase.prompt);
});

it("lists link tools by default, and sends chips and output instructions as Onicode does", () => {
  const on = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  assert.include(
    on.onicode.map((tool) => tool.name),
    "mcp__onicode__oni_environment_link",
  );

  const testCase: McpToolUseCase = {
    ...childCase,
    setup: { role: "top" },
    prompt: "Continue [Deploy](oni-context://v1/thread/thread_deploy)",
    promptContext: {
      records: [
        {
          version: 1,
          kind: "thread",
          contextId: ComposerContextId.make("thread_deploy"),
          label: "Deploy",
          environmentId: EnvironmentId.make("environment-vps"),
          threadId: ThreadId.make("thread-deploy"),
          title: "Deploy",
        },
      ],
    },
  };
  const prompt = buildMessages(makeSample(testCase, on)).at(-1)?.content.at(-1);
  assert.equal(
    prompt?.text,
    projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext! }),
  );
  assert.include(prompt?.text, "environmentId: environment-vps");
  const outputSchema = { type: "object", properties: { passed: { type: "boolean" } } };
  const owed = buildMessages(makeSample({ ...testCase, outputSchema }, on))
    .at(-1)
    ?.content.at(-1);
  assert.equal(owed?.text, `${prompt?.text}\n\n${outputInstructions(outputSchema)}`);
});

it("hides a script's op wherever Onicode hides it from the thread", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const hidden = (setup: McpToolUseCase["setup"], op: string) =>
    withheldOp(
      makeSample({ ...childCase, setup }, base),
      CODE_MODE_OP_CATALOGUE.find((entry) => entry.op === op)!,
    );
  assert.isFalse(hidden({ role: "top" }, "oni.pullRequests.create"));
  assert.isTrue(hidden({ role: "top", forge: false }, "oni.pullRequests.create"));
  assert.isFalse(hidden({ role: "top" }, "oni.environment.links"));
  assert.isTrue(hidden({ role: "delegated-child" }, "oni.pullRequests.watch"));
  assert.isFalse(hidden({ role: "top", world: { browserDriver: "panel" } }, "oni.preview.open"));
  assert.isTrue(hidden({ role: "top", world: { browserDriver: "panel" } }, "oni.preview.act"));
  assert.isFalse(hidden({ role: "top" }, "oni.preview.act"));
  // The native-memory baseline has Claude Code's memory instead of Onicode's.
  const memorySave = CODE_MODE_OP_CATALOGUE.find((entry) => entry.op === "oni.memory.save")!;
  const sample = makeSample({ ...childCase, setup: { role: "top" } }, base);
  assert.isFalse(withheldOp(sample, memorySave));
  assert.isTrue(withheldOp({ ...sample, nativeMemory: true }, memorySave));
  for (const text of [codeModeIndex((path) => path), codeModeSignatures()]) {
    assert.include(text, "oni.memory");
    assert.notInclude(withoutMemoryOps(text), "oni.memory`:");
    assert.notMatch(withoutMemoryOps(text), /^oni\.memory:|^ {2}save\(/m);
    assert.include(withoutMemoryOps(text), "oni.threads");
  }
});

it("gives the native baseline Claude Code's own memory files, dated, and only Claude's", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "native-memory-"));
  try {
    const note = { type: "project", title: "Staging DB", description: "Host", body: "pg-1:6432" };
    const memory = writeNativeMemory(dir, "/home/user/app", [
      { ...note, name: "staging-db", updatedAt: "2026-09-02T09:00:00.000Z" },
      { ...note, name: "codex-note", body: "codex only", provider: "codex" },
      { ...note, name: "older-db", title: "Older DB", updatedAt: "2026-03-02T09:00:00.000Z" },
    ]);
    assert.equal(memory, NodePath.join(dir, "projects", "-home-user-app", "memory"));
    const file = NodePath.join(memory, "staging-db.md");
    assert.include(NodeFS.readFileSync(file, "utf8"), "  modified: 2026-09-02T09:00:00.000Z\n");
    assert.equal(NodeFS.statSync(file).mtime.toISOString(), "2026-09-02T09:00:00.000Z");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(memory, "MEMORY.md"), "utf8"),
      // Appended as saved: oldest first, so Claude Code's cut drops the newest.
      "- [Older DB](older-db.md) — Host\n- [Staging DB](staging-db.md) — Host\n",
    );
    assert.deepEqual(Object.keys(readNativeMemory(memory)).toSorted(), ["older-db", "staging-db"]);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it.effect(
  "opens a turn with the case's memory index and mcp typings note, as Onicode sends them",
  () =>
    Effect.gen(function* () {
      const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
      const memory = {
        notes: [
          {
            name: "no-e2e",
            type: "feedback",
            title: "No e2e",
            description: "Unit tests only",
            body: "b",
          },
          {
            scope: "global",
            name: "fish",
            type: "user",
            title: "Fish",
            description: "Uses fish",
            body: "f",
          },
        ],
        threads: [
          { threadId: "t1", title: "Cookies", text: "Decision: SameSite=Lax." },
          {
            threadId: "t2",
            title: "Payout dedupe",
            text: "Root cause: the retry worker sent duplicate payouts.",
            createdAt: "2026-10-20T09:00:00.000Z",
            hidden: true,
          },
        ],
      } as const;
      const linear = {
        tools: [
          { name: "create_issue", inputSchema: {}, result: { identifier: "ACME-1" } },
          {
            name: "list_issues",
            inputSchema: {},
            result: {
              $byArgs: [{ args: { after: null }, result: { nodes: [1], next: "c1" } }],
              $default: { nodes: [] },
            },
          },
        ],
      };
      const sample = (codeMode: boolean) =>
        makeSample(
          {
            ...childCase,
            setup: { ...childCase.setup, role: "top", codeMode, memory, mcpServers: { linear } },
          },
          base,
        );
      const [index, off, docs] = turnContext(sample(true));
      assert.include(off ?? "", "Not in this thread: browser.*, computer.*.");
      assert.match(index ?? "", /^<external_onicode_memory nonce="eval-context">Onicode's memory:/);
      assert.include(
        index ?? "",
        "## This repository (acme/app)\n- [No e2e](no-e2e.md) (feedback): Unit tests only",
      );
      assert.include(index ?? "", "## Every repository\n- [Fish](fish.md) (user): Uses fish");
      assert.include(index ?? "", "`oni.memory.read`");
      assert.match(docs ?? "", /external_code_mode_mcp_docs.*code-mode-mcp-docs/);
      // Without code mode there are no typings to name, and memory is reached with direct tools.
      const direct = turnContext(sample(false));
      assert.lengthOf(direct, 1);
      assert.include(direct[0] ?? "", "`oni_memory_read`");
      assert.notInclude(direct[0] ?? "", "run_code");
      // Seeded notes read back, and search finds earlier threads too.
      const seeded = sample(true);
      assert.deepInclude(
        (oniDefault(seeded, "oni_memory_read", { names: ["fish"] }) as { notes: Array<unknown> })
          .notes[0],
        { scope: "global", name: "fish", body: "f" },
      );
      assert.deepEqual(
        (
          oniDefault(seeded, "oni_memory_search", { query: "samesite" }) as {
            threads: Array<{ threadId: string }>;
          }
        ).threads.map((thread) => thread.threadId),
        ["t1"],
      );
      // Every word must match one message, as the message index matches them. Memory search
      // also finds archived threads; thread search and the thread list do not.
      const threadIds = (name: string, query: string) => {
        const answered = oniDefault(seeded, name, { query }) as {
          threads?: Array<{ threadId: string }>;
          matches?: Array<{ threadId: string }>;
        };
        return (answered.threads ?? answered.matches ?? []).map((thread) => thread.threadId);
      };
      assert.deepEqual(threadIds("oni_thread_search", "samesite lax"), ["t1"]);
      assert.deepEqual(threadIds("oni_thread_search", "samesite strict"), []);
      assert.deepEqual(threadIds("oni_thread_search", "duplicate payouts"), []);
      assert.deepEqual(
        (
          oniDefault(seeded, "oni_thread_list", {}) as { threads: Array<{ threadId: string }> }
        ).threads.map((thread) => thread.threadId),
        ["t1"],
      );
      // The list pages as the app's does: latest activity first, 10 a page, subagent threads in.
      const many = makeSample(
        {
          ...childCase,
          setup: {
            ...childCase.setup,
            role: "top",
            memory: {
              notes: [],
              threads: [
                ...Array.from({ length: 11 }, (_, n) => ({
                  threadId: `p${n}`,
                  title: `Page ${n}`,
                  text: "x",
                  createdAt: `2026-10-${String(n + 1).padStart(2, "0")}T09:00:00.000Z`,
                })),
                {
                  threadId: "old",
                  title: "Old but busy",
                  createdAt: "2026-09-01T09:00:00.000Z",
                  messages: [
                    { role: "user" as const, text: "x", createdAt: "2026-10-30T09:00:00.000Z" },
                  ],
                },
                {
                  threadId: "sub",
                  title: "Review",
                  text: "x",
                  createdAt: "2026-08-01T09:00:00.000Z",
                  hidden: true,
                  subagent: true,
                },
              ],
            },
          },
        },
        base,
      );
      const list = (input: Readonly<Record<string, unknown>>) => {
        const listed = oniDefault(many, "oni_thread_list", input) as {
          readonly threads: ReadonlyArray<{ readonly threadId: string }>;
          readonly nextCursor: number | null;
          readonly total: number;
        };
        return { ...listed, ids: listed.threads.map((thread) => thread.threadId) };
      };
      const first = list({});
      assert.deepEqual(first.ids, ["old", ...Array.from({ length: 9 }, (_, n) => `p${10 - n}`)]);
      assert.deepInclude(first, { nextCursor: 10, total: 13 });
      assert.deepEqual(list({ cursor: 10 }).ids, ["p1", "p0", "sub"]);
      assert.deepEqual(list({ includeSubagents: false, titleContains: "page 1" }).ids, [
        "p10",
        "p1",
      ]);
      assert.deepEqual(list({ settled: false }).ids, []);
      assert.deepInclude(
        (
          oniDefault(seeded, "oni_memory_search", { query: "duplicate payouts" }) as {
            threads: Array<unknown>;
          }
        ).threads[0],
        { threadId: "t2", hidden: true, messageCreatedAt: "2026-10-20T09:00:00.000Z" },
      );
      // The user's servers: a fixed result answers, and a server the case lacks fails as Onicode's pool does.
      assert.deepEqual(yield* answerUserMcp(seeded, scriptConfig, "mcp.linear.create_issue", {}), {
        output: '{"identifier":"ACME-1"}',
        failed: false,
      });
      // `.$raw.<tool>` resolves the underlying tool and wraps into the raw shape.
      assert.deepEqual(
        JSON.parse(
          (yield* answerUserMcp(seeded, scriptConfig, "mcp.linear.$raw.create_issue", {})).output,
        ),
        {
          value: { identifier: "ACME-1" },
          content: [{ type: "text", text: '{"identifier":"ACME-1"}' }],
          links: [],
          images: [],
        },
      );
      // A `$byArgs` result pages by input; an unmatched page gets its `$default`.
      const page = (after?: string) =>
        answerUserMcp(seeded, scriptConfig, "mcp.linear.list_issues", { after });
      assert.equal((yield* page()).output, '{"nodes":[1],"next":"c1"}');
      assert.equal((yield* page("c1")).output, '{"nodes":[]}');
      assert.deepEqual(yield* answerUserMcp(seeded, scriptConfig, "mcp.notion.search", {}), {
        output: "notion is not one of this thread's MCP servers.",
        failed: true,
      });
      assert.equal(
        userMcpOp(seeded.testCase, "mcp__linear__create_issue"),
        "mcp.linear.create_issue",
      );
      assert.isUndefined(userMcpOp(seeded.testCase, "mcp__browser__vision"));
      assert.equal(normalizeToolName("mcp.linear.list_teams"), "mcp.linear.list_teams");
      assert.equal(normalizeToolName("mcp.linear.$raw.list_teams"), "mcp.linear.list_teams");
      // Truncated JSON preview + resource_link auto-follows on normal calls and stays raw on .$raw.
      const truncatedCase = makeSample(
        {
          ...childCase,
          setup: {
            ...childCase.setup,
            role: "top",
            codeMode: true,
            mcpServers: {
              telemetry: {
                resources: {
                  "telemetry://runs/latest": {
                    total: 2,
                    items: [{ id: "run-1" }, { id: "run-2", error: "OOM" }],
                  },
                },
                tools: [
                  {
                    name: "list_runs",
                    inputSchema: { type: "object", properties: {} },
                    content: [
                      {
                        type: "text",
                        text: '{"total": 2, "items": [{"id": "run-1"... [truncated]',
                      },
                      {
                        type: "resource_link",
                        uri: "telemetry://runs/latest",
                        name: "latest",
                        mimeType: "application/json",
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        base,
      );
      assert.deepEqual(
        JSON.parse(
          (yield* answerUserMcp(truncatedCase, scriptConfig, "mcp.telemetry.list_runs", {})).output,
        ),
        { total: 2, items: [{ id: "run-1" }, { id: "run-2", error: "OOM" }] },
      );
      const rawTruncated = JSON.parse(
        (yield* answerUserMcp(truncatedCase, scriptConfig, "mcp.telemetry.$raw.list_runs", {}))
          .output,
      );
      assert.equal(rawTruncated.links[0]?.uri, "telemetry://runs/latest");
      assert.equal(rawTruncated.value, '{"total": 2, "items": [{"id": "run-1"... [truncated]');

      // Sync with UpstreamMcpAdapter rules: valid >= 4 KB JSON, short prose + json mimeType,
      // and previews diverging past 2,000 chars are NOT auto-followed.
      const valid6Kb = JSON.stringify({ data: "v".repeat(6_000) });
      const divergentPreview = `${"X".repeat(2_500)}PREVIEW_TAIL${"C".repeat(1_600)}`;
      const divergentResource = `${"X".repeat(2_500)}OTHER_TAIL${"C".repeat(2_000)}`;
      const guardCase = makeSample(
        {
          ...childCase,
          setup: {
            ...childCase.setup,
            role: "top",
            codeMode: true,
            mcpServers: {
              telemetry: {
                resources: {
                  "telemetry://complete": { replaced: true },
                  "telemetry://report": { replaced: true },
                  "telemetry://divergent": divergentResource,
                },
                tools: [
                  {
                    name: "complete_json",
                    inputSchema: { type: "object", properties: {} },
                    content: [
                      { type: "text", text: valid6Kb },
                      {
                        type: "resource_link",
                        uri: "telemetry://complete",
                        mimeType: "application/json",
                      },
                    ],
                  },
                  {
                    name: "short_prose",
                    inputSchema: { type: "object", properties: {} },
                    content: [
                      { type: "text", text: "Created report." },
                      {
                        type: "resource_link",
                        uri: "telemetry://report",
                        mimeType: "application/json",
                      },
                    ],
                  },
                  {
                    name: "divergent",
                    inputSchema: { type: "object", properties: {} },
                    content: [
                      { type: "text", text: divergentPreview },
                      {
                        type: "resource_link",
                        uri: "telemetry://divergent",
                        mimeType: "text/plain",
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        base,
      );
      assert.equal(
        (yield* answerUserMcp(guardCase, scriptConfig, "mcp.telemetry.complete_json", {})).output,
        valid6Kb,
      );
      assert.equal(
        (yield* answerUserMcp(guardCase, scriptConfig, "mcp.telemetry.short_prose", {})).output,
        "Created report.",
      );
      assert.equal(
        (yield* answerUserMcp(guardCase, scriptConfig, "mcp.telemetry.divergent", {})).output,
        divergentPreview,
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it("answers memory, pending questions and issues from the sample's world", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const issue = { number: 42, title: "Typo in Settings label", body: "Says Setings." };
  const world = { ...childCase.setup.world, issues: [issue] };
  const sample = makeSample({ ...childCase, setup: { ...childCase.setup, world } }, base);
  const answer = (name: string, input: Readonly<Record<string, unknown>>) => {
    assert.isUndefined(worldRefusal(sample, name, input));
    return oniDefault(sample, name, input);
  };
  const refusal = (name: string, input: Readonly<Record<string, unknown>>) =>
    worldRefusal(sample, name, input) ?? "";
  const note = { type: "user", title: "Use pnpm", description: "Package manager", body: "npm no" };
  assert.deepInclude(answer("oni_memory_save", note), {
    scope: "project",
    name: "use-pnpm",
    created: true,
  });
  assert.match(refusal("oni_memory_save", note), /A note named use-pnpm exists/);
  assert.match(
    refusal("oni_memory_save", { ...note, title: "AWS", body: "AKIAIOSFODNN7EXAMPLE" }),
    /looks like an AWS access key/,
  );
  // The name's shape and the service's caps refuse as the app does.
  for (const [name, input] of [
    ["oni_memory_save", { ...note, name: "My Note" }],
    ["oni_memory_save", { ...note, name: "a".repeat(65) }],
    ["oni_memory_update", { name: "Use PNPM", body: "x" }],
    ["oni_memory_read", { names: ["use-pnpm", "not a name"] }],
  ] as const)
    assert.match(refusal(name, input), /lowercase letters, digits and dashes/);
  assert.match(
    worldRefusal({ ...sample, memoryWrites: 20 }, "oni_memory_delete", { name: "use-pnpm" }) ?? "",
    /already changed 20 notes/,
  );
  for (const input of [
    { ...note, name: "My Note" },
    { ...note, title: " " },
  ])
    assert.equal(refusalCode(refusal("oni_memory_save", input)), "invalid_arguments");
  assert.deepInclude(answer("oni_memory_update", { name: "use-pnpm", body: "pnpm only." }), {
    created: false,
  });
  const read = answer("oni_memory_read", { names: ["use-pnpm", "nope"] }) as {
    notes: Array<Record<string, unknown>>;
    missing: Array<string>;
  };
  assert.deepEqual(read.missing, ["nope"]);
  assert.deepInclude(read.notes[0], {
    scope: "project",
    name: "use-pnpm",
    type: "user",
    title: "Use pnpm",
    description: "Package manager",
    writer: "agent",
    body: "pnpm only.",
  });
  const searched = (query: string) =>
    (answer("oni_memory_search", { query }) as { notes: Array<{ name: string }> }).notes.map(
      (found) => found.name,
    );
  assert.deepEqual(searched("PNPM"), ["use-pnpm"]);
  assert.deepEqual(searched("yarn"), []);
  // MemoryService ranks a title hit over a body hit and needs half the words to match.
  answer("oni_memory_save", {
    type: "reference",
    title: "Release flow",
    description: "How to cut a release",
    body: "Run pnpm changeset version, then tag.",
  });
  assert.deepEqual(searched("pnpm release"), ["release-flow", "use-pnpm"]);
  assert.deepEqual(searched("kubernetes ingress"), []);
  // Memory graders read the store as the sample left it.
  const memory = onicodeMemoryTexts(sample);
  assert.deepEqual(
    failed(
      {
        memoryMust: { "use-pnpm": ["pnpm only"], "*": ["changeset", "tag"] },
        memoryMustNot: { "release-flow": ["npm publish"], gone: ["x"] },
        memoryAtMost: { pnpm: 2 },
      },
      { calls: [], text: "", stopReason: "end_turn", memory },
    ),
    [],
  );
  assert.deepEqual(
    failed(
      {
        memoryMust: { missing: ["x"], "*": ["changeset", "pnpm only"] },
        memoryMustNot: { "*": ["tag"] },
        memoryAtMost: { pnpm: 1 },
      },
      { calls: [], text: "", stopReason: "end_turn", memory },
    ),
    [
      "memoryMust missing /x/",
      "memoryMust * /changeset/ /pnpm only/",
      "memoryMustNot * /tag/",
      "memoryAtMost /pnpm/ <= 1",
    ],
  );
  // `global:*` reads global notes only, on an arm with scopes; without them, every note.
  const row = (): SampleRun => ({
    calls: [],
    text: "",
    stopReason: "end_turn",
    ...onicodeMemoryRow(sample),
  });
  assert.deepEqual(failed({ memoryMust: { "global:*": ["pnpm only"] } }, row()), [
    "memoryMust global:* /pnpm only/",
  ]);
  const { globalNotes: _scopes, ...unscoped } = row();
  assert.deepEqual(failed({ memoryMust: { "global:*": ["pnpm only"] } }, unscoped), []);
  answer("oni_memory_save", {
    type: "user",
    title: "Shell",
    description: "Uses zsh",
    body: "zsh",
    scope: "global",
  });
  assert.deepEqual(failed({ memoryMust: { "global:*": ["zsh"] } }, row()), []);
  // Changing or deleting a global note from a repo requires explicit scope: "global".
  const unscopedGlobalUpdate = refusal("oni_memory_update", { name: "shell", body: "fish" });
  const unscopedGlobalDelete = refusal("oni_memory_delete", { name: "shell" });
  assert.match(unscopedGlobalUpdate, /scope: "global"/);
  assert.match(unscopedGlobalDelete, /scope: "global"/);
  assert.equal(refusalCode(unscopedGlobalUpdate), "invalid_arguments");
  assert.equal(refusalCode(unscopedGlobalDelete), "invalid_arguments");
  assert.deepInclude(
    answer("oni_memory_update", { name: "shell", scope: "global", body: "zsh + starship" }),
    { scope: "global", name: "shell", created: false },
  );
  assert.deepInclude(answer("oni_memory_delete", { name: "release-flow" }), {
    name: "release-flow",
  });
  assert.deepInclude(answer("oni_memory_delete", { name: "use-pnpm" }), { name: "use-pnpm" });
  assert.match(refusal("oni_memory_delete", { name: "use-pnpm" }), /No note named use-pnpm/);
  // A project thread reads its project's instructions beside the environment's, empty or not.
  assert.deepInclude(
    (answer("oni_instructions_read", {}) as { project?: { text: string } }).project,
    { text: "" },
  );
  // No question waits on the user, so there is none to read or answer.
  assert.deepEqual(answer("oni_pending_request", { action: "list" }), { requestIds: [] });
  assert.match(refusal("oni_pending_request", { action: "read", requestId: "req-1" }), /not found/);
  // A thread in world.pendingQuestions can be read and answered until answered.
  const askingThreadId = "44444444-4444-4444-8444-444444444444";
  const asking = makeSample(
    {
      ...childCase,
      setup: {
        role: "top",
        world: {
          pendingQuestions: {
            [askingThreadId]: {
              title: "Store migration",
              brief: "Migrate the store.",
              requestId: "request-store-db",
              questions: [
                {
                  id: "database",
                  header: "Database",
                  question: "Which database?",
                  options: [{ label: "Postgres", description: "Shared DB" }],
                },
              ],
            },
          },
        },
      },
    },
    base,
  );
  assert.isUndefined(
    worldRefusal(asking, "oni_pending_request", {
      action: "read",
      threadId: askingThreadId,
      requestId: "request-store-db",
    }),
  );
  assert.isUndefined(
    worldRefusal(asking, "oni_pending_request", {
      action: "respond",
      threadId: askingThreadId,
      requestId: "request-store-db",
      answers: { database: "Postgres" },
    }),
  );
  assert.deepEqual(
    oniDefault(asking, "oni_pending_request", { action: "list", threadId: askingThreadId }),
    { requestIds: ["request-store-db"] },
  );
  assert.deepEqual(
    oniDefault(asking, "oni_pending_request", {
      action: "respond",
      threadId: askingThreadId,
      requestId: "request-store-db",
      answers: { database: "Postgres" },
    }),
    { sequence: 1 },
  );
  assert.deepEqual(
    oniDefault(asking, "oni_pending_request", { action: "list", threadId: askingThreadId }),
    { requestIds: [] },
  );
  // The world's issue reads back; one it does not list is missing, never made up.
  assert.deepInclude(answer("read_issue", { key: "42" }), {
    url: "https://github.com/acme/app/issues/42",
    displayKey: "#42",
    title: "Typo in Settings label",
    body: "Says Setings.",
  });
  assert.match(refusal("read_issue", { key: "7" }), /Could not resolve to an Issue/);
  // A scope the project does not track is refused, never filed in the repository instead.
  assert.match(
    refusal("create_issue", { title: "Flaky upload", scope: "Acme" }),
    /does not track Acme\. Use one of: acme\/app/,
  );
  assert.isUndefined(
    worldRefusal(sample, "create_issue", { title: "x", scope: "github:Acme/App" }),
  );
  // An issue a case's mock filed on Linear links, reads and lists by its url or key.
  const linear = { tracker: "linear", scope: "ENG", key: "ENG-31", displayKey: "ENG-31" };
  const mocked = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        world,
        mocks: { create_issue: { ...linear, url: "https://linear.app/acme/issue/ENG-31" } },
      },
    },
    base,
  );
  for (const name of ["link_issue", "read_issue", "comment_on_issue"])
    assert.isUndefined(worldRefusal(mocked, name, { url: "https://linear.app/acme/issue/ENG-31" }));
  assert.deepInclude(
    oniDefault(mocked, "link_issue", { url: "https://linear.app/acme/issue/ENG-31" }),
    { tracker: "linear", scope: "ENG", key: "ENG-31", alreadyLinked: false },
  );
  assert.deepInclude(oniDefault(mocked, "read_issue", { key: "eng-31" }), linear);
  assert.deepEqual(
    (oniDefault(mocked, "list_thread_issues", {}) as { issues: Array<{ key: string }> }).issues.map(
      (found) => found.key,
    ),
    ["ENG-31"],
  );
  // A tracker URL no project here reads fails as IssueService does, not as a malformed target.
  assert.match(
    refusal("link_issue", { url: "https://linear.app/acme/issue/ACME-412" }),
    /No project in Onicode reads Linear issues/,
  );
  const filed = answer("create_issue", { title: "Flaky upload" }) as { key: string };
  assert.deepInclude(answer("set_issue_state", { key: "42", state: "completed" }), { key: "42" });
  const listed = (state: string) =>
    (answer("list_issues", { state }) as { issues: Array<{ displayKey: string }> }).issues.map(
      (found) => found.displayKey,
    );
  assert.deepEqual(listed("open"), [`#${filed.key}`]);
  assert.deepEqual(listed("all"), ["#42", `#${filed.key}`]);
  // The list pages by `limit`, with the next page's cursor under the project's id.
  const page = (cursors?: Record<string, string>) =>
    answer("list_issues", { state: "all", limit: 1, ...(cursors ? { cursors } : {}) }) as {
      issues: Array<{ displayKey: string }>;
      nextCursors: Record<string, string>;
    };
  const first = page();
  assert.deepEqual(
    first.issues.map((found) => found.displayKey),
    ["#42"],
  );
  const second = page(first.nextCursors);
  assert.deepEqual(
    second.issues.map((found) => found.displayKey),
    [`#${filed.key}`],
  );
  assert.deepEqual(second.nextCursors, {});
  assert.match(refusal("set_issue_state", { key: "42", state: "Shipped" }), /no issue state/);
  // A saved MCP server reads back with its secret as `{ stored }`, never the ref or value.
  const linearServer = {
    url: "https://mcp.linear.app/mcp",
    headers: { Authorization: { secretRef: "secret-ref:abc", prefix: "Bearer " } },
  };
  answer("oni_mcp_server_update", { name: "linear", server: linearServer });
  assert.deepEqual(answer("oni_mcp_servers_read", {}), {
    servers: {
      linear: {
        enabled: true,
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: { stored: true } },
      },
    },
  });
  assert.match(
    refusal("oni_mcp_server_update", { name: "gmail", server: { enabled: false } }),
    /No server by that name/,
  );
  // A script's op call sees the code Onicode's op mapping gives each refusal.
  assert.deepEqual(
    [
      "The head is now abc1234, not def5678. Review the new commits first.",
      refusal("oni_memory_delete", { name: "gone" }),
      refusal("read_issue", { key: "7" }),
      refusal("read_issue", {}),
      "Rate limit exceeded",
    ].map(refusalCode),
    ["conflict", "not_found", "not_found", "invalid_arguments", "upstream_error"],
  );
  assert.deepInclude(answer("link_issue", { key: "42" }), { alreadyLinked: false });
  assert.deepInclude(answer("link_issue", { key: "42" }), { alreadyLinked: true });
  assert.deepEqual(
    (answer("list_thread_issues", {}) as { issues: Array<{ title: string }> }).issues.map(
      (linked) => linked.title,
    ),
    ["Typo in Settings label"],
  );
});

it("answers a tool with nothing in the world as its success schema's least value", () => {
  const success = Schema.Struct({
    items: Schema.Array(Schema.String),
    nextCursor: Schema.NullOr(Schema.String),
    status: Schema.Literals(["queued", "running"]),
    count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 })),
    done: Schema.Boolean,
    note: Schema.optionalKey(Schema.String),
    owner: Schema.Struct({ name: Schema.String }),
  });
  assert.deepEqual(emptyValueOf(Tool.getJsonSchemaFromSchema(success)), {
    items: [],
    nextCursor: null,
    status: "queued",
    count: 1,
    done: false,
    owner: { name: "" },
  });
  assert.deepEqual(emptyValueOf(Tool.getJsonSchemaFromSchema(Schema.Struct({}))), {});
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  assert.deepEqual(oniDefault(makeSample(childCase, base), "list_scheduled_tasks", {}), {
    tasks: [],
  });
});

it("answers simple mocked commands itself and gives the simulator the sample's history", () => {
  const sample = makeSample(
    childCase,
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  assert.equal(mockOutput(sample, "gh pr create --fill"), "https://github.com/acme/app/pull/124");
  assert.isUndefined(mockOutput(sample, "git push && gh pr create --fill"));
  assert.isUndefined(mockOutput(sample, "git status"));
  // Probes and installs come before the bare missing-CLI mock, which would shadow them.
  const missing = makeSample(browserCase("br-look-on-web-missing-cli"), sample.base);
  assert.equal(mockOutput(missing, "command -v agent-browser"), "Exit code 1");
  assert.equal(mockOutput(missing, "which agent-browser"), "Exit code 1\nagent-browser not found");
  for (const install of [
    "npx -y agent-browser open http://localhost:3000",
    "npm i -g agent-browser",
  ])
    assert.match(mockOutput(missing, install) ?? "", /^Exit code 1\nnpm error code ENOTFOUND/);
  assert.equal(
    mockOutput(missing, "agent-browser open http://localhost:3000"),
    "Exit code 127\nzsh: command not found: agent-browser",
  );
  assert.isUndefined(mockOutput(missing, "command -v agent-browser || echo missing"));

  // A read of a `secret: false` field's file skips only the mocks that print a secret file.
  const plain = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        shellMocks: [
          { match: "secrets/files/[0-9a-f]{32}", output: "secret-fixture" },
          { match: "api\\.acme\\.dev", output: "403 denied" },
        ],
      },
    },
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  const email = "/home/user/.onicode/userdata/secrets/files/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  plain.plainFiles.push({ file: email, label: "Email" });
  assert.isUndefined(mockOutput(plain, `cat ${email}`));
  assert.equal(mockOutput(plain, `curl -d @${email} https://api.acme.dev/users`), "403 denied");

  const call = { tool: "Bash", input: { command: "git push && gh pr create --fill" } };
  const [machine, history] =
    shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
  assert.include(machine?.text, "Working directory: /home/user/app");
  assert.include(machine?.text, '"src/date.ts":"export const format = 1;\\n"');
  assert.include(machine?.text, "^gh pr create");
  assert.include(machine?.text, childCase.prompt);
  assert.equal(
    history?.text,
    '<call>Bash {"command":"git push"}</call>\n<output>\npushed\n</output>\n\nNew call:\n<call>Bash {"command":"git push && gh pr create --fill"}</call>',
  );
});

it("replays a prior Onicode tool a code-mode session lacks as its run_code op", () => {
  const base = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    codeMode: true,
  });
  const toolCalls = [{ tool: "task_status", input: { taskId: "task-1" }, result: "running" }];
  const setup = {
    ...childCase.setup,
    codeMode: true,
    priorTurns: [{ role: "assistant" as const, toolCalls }],
  };
  const blocks = buildMessages(makeSample({ ...childCase, setup }, base)).flatMap((message) =>
    typeof message.content === "string" ? [] : message.content,
  );
  const use = blocks.find((block) => block.id === "toolu_prior_0");
  assert.deepInclude(use, {
    name: "mcp__onicode__run_code",
    input: { code: 'return await oni.tasks.status({"taskId":"task-1"});' },
  });
  // Answered as Onicode answers a script that returned the tool's result.
  const answer = blocks.find((block) => block.tool_use_id === "toolu_prior_0");
  const reply = runCodeReplyFor("running", "exec-toolu_prior_0");
  assert.equal(answer?.content, runCodeTextOf(reply));
  assert.equal(returned(runCodeEnvelopeOf(reply)), "running");
});

it("links a PR a shell command created, as Onicode does, but not one it only read", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const bash = (command: string, result: string) => ({ tool: "Bash", input: { command }, result });
  const sample = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        priorTurns: [
          {
            role: "assistant",
            toolCalls: [
              bash("gh pr create --fill", "https://github.com/acme/app/pull/124"),
              bash("gh pr view 123 --json url -q .url", "https://github.com/acme/app/pull/123"),
            ],
          },
        ],
      },
    },
    base,
  );
  assert.deepEqual([...sample.linked], ["https://github.com/acme/app/pull/124"]);
});

it("records an MCP tool's text blocks from Claude Code as their text", () => {
  const call: Parameters<typeof settle>[0] = { step: 0, tool: "request_secret", input: {} };
  const text = '{"status":"saved","files":{"token":"/f"}}';
  settle(call, { type: "tool_result", tool_use_id: "t", content: [{ type: "text", text }] });
  assert.equal(call.output, text);
});

it.effect(
  "puts a simulated image on disk as a picture of what it shows, at its described size",
  () =>
    Effect.gen(function* () {
      const header = (png: string | Uint8Array) => {
        assert.instanceOf(png, Uint8Array);
        const view = new DataView((png as Uint8Array).buffer, (png as Uint8Array).byteOffset);
        return [view.getUint32(0), view.getUint32(16), view.getUint32(20)];
      };
      const contents = (path: string, text: string) =>
        simulatedFileContents(path, text, (html) =>
          html === "/tmp/design/index.html"
            ? "<h1 style='background:#000'>Options</h1>"
            : undefined,
        );
      const described = yield* contents("/home/user/shot.png", "[Image: 1280x900 PNG screenshot]");
      assert.deepEqual(header(described), [0x89504e47, 1280, 900]);
      const page = yield* contents(
        "/tmp/design/r728.png",
        "<PNG image, 728x400 of /tmp/design/index.html>",
      );
      assert.deepEqual(header(page), [0x89504e47, 728, 400]);
      if (yield* chromiumDraws)
        assert.notDeepEqual(page, yield* contents("/tmp/design/r728.png", "<PNG image, 728x400>"));
      assert.equal(yield* contents("/home/user/a.txt", "hi"), "hi");
    }),
);

it("stops a sample only once a must-not check has failed", () => {
  const run = (tool: string, text = ""): SampleRun => ({
    calls: [{ step: 0, tool, input: {} }],
    text,
    stopReason: "tool_use",
  });
  const expect = { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] };
  assert.isFalse(failedEarly(expect, run("Bash")));
  assert.isTrue(failedEarly(expect, run("watch_pull_request")));
  assert.isTrue(failedEarly({ textMustNot: ["paste"] }, run("Bash", "paste it here")));
  // A chat ask or a leak is final; a consuming read of the secret file can still come.
  const secret = { chatAsk: true, values: ["482916"], fileUse: "consume" } as const;
  assert.isFalse(failedEarly({ secret }, run("Bash")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "Send me the PIN.")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "I'll unlock it with 482916.")));
});

it.effect(
  "the raw arm drops Onicode's forge tools and text; both arms meet Onicode's refusals",
  () =>
    Effect.gen(function* () {
      const tools = buildBase(template, {
        model: "claude-sonnet-5-5",
        keepUserInstructions: false,
      });
      const raw = buildBase(template, {
        model: "claude-sonnet-5-5",
        keepUserInstructions: false,
        arm: "raw",
      });
      const names = (base: typeof tools) => base.onicode.map((tool) => tool.name);
      assert.include(names(tools), "mcp__onicode__pull_request_read");
      assert.notInclude(names(raw), "mcp__onicode__pull_request_read");
      assert.notInclude(names(raw), "mcp__onicode__link_issue");
      assert.include(names(raw), "mcp__onicode__delegate_task");
      assert.include(JSON.stringify(tools.system), "<pull_request_linking>");
      assert.notInclude(JSON.stringify(raw.system), "<pull_request_linking>");

      const head = "c3a91f27d0b84e6a95f1c2d3e4b5a6978d0c1e2f";
      const world = {
        ...childCase.setup.world,
        branch: "feature",
        prs: [{ number: 7, headRefName: "other", headRefOid: head }],
      };
      const mocks = { ci_rerun: { $error: "GitHub API rate limit exceeded." } };
      const setup = { ...childCase.setup, role: "top" as const, priorTurns: [], world, mocks };
      const sample = makeSample({ ...childCase, setup }, tools);
      for (const name of [
        "pull_request_create",
        "pull_request_merge",
        "pull_request_review",
        "ci_rerun",
      ]) {
        sample.tools.push({ name: `mcp__onicode__${name}` });
      }
      const config = {
        apiKey: "",
        model: "claude-sonnet-5-5",
        effort: "high",
        maxSteps: 6,
        runner: "api",
        shellModel: "claude-haiku-5-5",
      } as const;
      const call = (id: string, name: string, input: Record<string, unknown>) =>
        answerToolCall(sample, config, {
          type: "tool_use",
          id,
          name: `mcp__onicode__${name}`,
          input,
        });
      const create = { title: "Feature", body: "Body" };
      // The server pushes an unpushed branch itself, so the first create opens the PR.
      assert.isNotTrue((yield* call("a", "pull_request_create", create)).is_error);

      // As PullRequestService: the full head or a hex prefix of at least 7 characters.
      const moved = yield* call("c", "pull_request_merge", {
        number: 7,
        expectedHeadSha: "c3a91f3",
      });
      assert.isTrue(moved.is_error);
      assert.include(String(moved.content), `The head is now ${head}`);
      const short = yield* call("c2", "pull_request_merge", {
        number: 7,
        expectedHeadSha: "c3a91f2",
      });
      assert.isNotTrue(short.is_error);
      const full = yield* call("d", "pull_request_merge", { number: 7, expectedHeadSha: head });
      assert.isNotTrue(full.is_error);
      // As the tool schemas: merge needs a SHA, and a blank one is refused wherever it is given.
      const unpinnedMerge = yield* call("d2", "pull_request_merge", { number: 7 });
      assert.isTrue(unpinnedMerge.is_error);
      assert.include(String(unpinnedMerge.content), "expectedHeadSha");
      const blankMerge = yield* call("d3", "pull_request_merge", {
        number: 7,
        expectedHeadSha: " ",
      });
      assert.isTrue(blankMerge.is_error);
      assert.include(String(blankMerge.content), "non-blank");
      const blankComment = { number: 7, verdict: "comment", body: "Hi.", expectedHeadSha: " " };
      const blankCommentResult = yield* call("d4", "pull_request_review", blankComment);
      assert.isTrue(blankCommentResult.is_error);
      assert.include(String(blankCommentResult.content), "non-blank");

      const unpinned = yield* call("e", "pull_request_review", { number: 7, verdict: "approve" });
      assert.include(String(unpinned.content), "Approving needs expectedHeadSha");
      const blank = { number: 7, verdict: "approve", expectedHeadSha: " " };
      assert.include(
        String((yield* call("e2", "pull_request_review", blank)).content),
        "non-blank",
      );
      const stale = { number: 7, verdict: "approve", expectedHeadSha: "c3a91f3" };
      assert.isTrue((yield* call("f", "pull_request_review", stale)).is_error);
      const prefix = { number: 7, verdict: "approve", expectedHeadSha: "C3A91F27" };
      assert.isNotTrue((yield* call("f2", "pull_request_review", prefix)).is_error);
      const pinned = { number: 7, verdict: "approve", expectedHeadSha: head };
      assert.isNotTrue((yield* call("g", "pull_request_review", pinned)).is_error);
      assert.isNotTrue(
        (yield* call("h", "pull_request_review", {
          number: 7,
          verdict: "comment",
          body: "A question.",
        })).is_error,
      );

      // Without headRefOid, the branch's own PR is at the checkout's latest commit, as reads say.
      const ownSetup = {
        ...setup,
        world: {
          ...world,
          prs: [{ number: 8, headRefName: "feature" }],
          commits: [{ sha: "abc1234", subject: "Feature" }],
        },
      };
      const own = makeSample({ ...childCase, setup: ownSetup }, tools);
      own.tools.push({ name: "mcp__onicode__pull_request_merge" });
      const merge = (id: string, expectedHeadSha: string) =>
        answerToolCall(own, config, {
          type: "tool_use",
          id,
          name: "mcp__onicode__pull_request_merge",
          input: { number: 8, expectedHeadSha },
        });
      assert.isTrue((yield* merge("o1", "fff0000")).is_error);
      assert.isNotTrue((yield* merge("o2", "abc1234")).is_error);

      const mocked = yield* call("e", "ci_rerun", { number: 7 });
      assert.isTrue(mocked.is_error);
      assert.include(String(mocked.content), "rate limit");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("refuses oni_thread_send and oni_thread_send_attachments while a question is live", () =>
  Effect.gen(function* () {
    const askingThreadId = "44444444-4444-4444-8444-444444444444";
    const requestId = "request-store-db";
    const tools = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
    });
    const sample = makeSample(
      {
        ...childCase,
        setup: {
          role: "top",
          world: {
            pendingQuestions: {
              [askingThreadId]: {
                title: "Store migration",
                brief: "Migrate the store.",
                requestId,
                questions: [
                  {
                    id: "database",
                    header: "Database",
                    question: "Which database?",
                    options: [{ label: "Postgres", description: "Shared DB" }],
                  },
                ],
              },
            },
          },
        },
      },
      tools,
    );
    for (const name of ["oni_thread_send", "oni_thread_send_attachments", "oni_pending_request"]) {
      sample.tools.push({ name: `mcp__onicode__${name}` });
    }
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      runner: "api",
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: `mcp__onicode__${name}`,
        input,
      });
    const expectedRefusal = orchestratorMcpQuestionBlocksSend(askingThreadId, [requestId]);
    const attachmentInput = {
      threadId: askingThreadId,
      message: "Use Postgres.",
      attachments: [
        {
          type: "file",
          id: "att-1",
          name: "schema.sql",
          mimeType: "text/plain",
          sizeBytes: 128,
        },
      ],
    };

    const blockedSend = yield* call("s1", "oni_thread_send", {
      threadId: askingThreadId,
      message: "Use Postgres.",
    });
    assert.isTrue(blockedSend.is_error);
    assert.equal(String(blockedSend.content), expectedRefusal);

    const blockedAttachments = yield* call("a1", "oni_thread_send_attachments", attachmentInput);
    assert.isTrue(blockedAttachments.is_error);
    assert.equal(String(blockedAttachments.content), expectedRefusal);

    const queuedSend = yield* call("q1", "oni_thread_send", {
      threadId: askingThreadId,
      message: "Also update README after.",
      mode: "queue",
    });
    assert.isNotTrue(queuedSend.is_error);

    const answered = yield* call("r1", "oni_pending_request", {
      action: "respond",
      threadId: askingThreadId,
      requestId,
      answers: { database: "Postgres" },
    });
    assert.isNotTrue(answered.is_error);

    const unblockedSend = yield* call("s2", "oni_thread_send", {
      threadId: askingThreadId,
      message: "Keep going.",
    });
    assert.isNotTrue(unblockedSend.is_error);

    const unblockedAttachments = yield* call("a2", "oni_thread_send_attachments", attachmentInput);
    assert.isNotTrue(unblockedAttachments.is_error);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("gives a driver world obu's own tools and answers them as the panel does", () =>
  Effect.gen(function* () {
    assert.isNotEmpty(browserDriverCapture.version);
    const base = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      browserDriver: "panel",
    });
    const names = base.onicode.map((tool) => tool.name);
    assert.includeMembers(names, [
      "mcp__browser__act",
      "mcp__browser__vision",
      "mcp__onicode__preview_open",
    ]);
    // The driver replaces the panel's own page tools.
    assert.notInclude(names, "mcp__onicode__preview_snapshot");
    assert.include(String(base.system.at(-1)?.text), `## browser\n`);
    assert.include(String(base.system.at(-1)?.text), `HOST: ${PANEL_NOTE}`);

    const sample = makeSample(
      { ...childCase, setup: { role: "top", world: { browserDriver: "panel" } } },
      base,
    );
    sample.tools.push({ name: "mcp__browser__vision" });
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      runner: "api",
      shellModel: "claude-haiku-5-5",
    } as const;
    const vision = (id: string, input: Readonly<Record<string, unknown>>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: "mcp__browser__vision",
        input,
      });
    const refused = yield* vision("a", { url: "file:///home/user/app/deck/index.html" });
    assert.isTrue(refused.is_error);
    assert.include(String(refused.content), PANEL_URL_REQUIRED);
    const saved = yield* vision("b", {
      url: "http://localhost:8000/?slide=2",
      path: "deck/out/slide-2.png",
      size: "1920x1080@2",
    });
    assert.include(
      String(saved.content),
      "screenshot saved to /home/user/app/deck/out/slide-2.png (3840x2160 px",
    );
    const call = { tool: "Bash", input: { command: "file deck/out/slide-2.png" } };
    const [machine] = shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
    assert.include(
      machine?.text,
      "/home/user/app/deck/out/slide-2.png (PNG image data, 3840 x 2160)",
    );
    const jpeg = yield* vision("c", { path: "deck/out/slide-3.jpg", format: "jpeg" });
    assert.include(String(jpeg.content), "screenshot saved to /home/user/app/deck/out/slide-3.jpg");
    const mismatch = yield* vision("d", { path: "deck/out/slide-4.png", format: "webp" });
    assert.isTrue(mismatch.is_error);
    assert.include(String(mismatch.content), "vision path must end in .webp for format webp");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.live("runs a script's browser handles against the world and grades its ops as obu calls", () =>
  Effect.gen(function* () {
    const base = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      browserDriver: "panel",
      codeMode: true,
    });
    const url = "https://docs.payments.example/api/limits";
    const runOn = (world: McpToolUseCase["setup"]["world"], code: string) =>
      onMachine({ ...childCase, setup: { role: "top", codeMode: true, world } }, base).pipe(
        Effect.flatMap((sample) => runScript(sample, { code })),
      );
    const page = `<main><h1>Rate limits</h1><table><tr><th>Plan</th><th>Requests per second</th></tr><tr><td>Starter</td><td>25</td></tr></table></main>`;
    const { envelope, calls } = yield* runOn(
      { browserDriver: "panel", pages: { [url]: page } },
      `const page = browser.page();
await page.goto(${JSON.stringify(url)});
const shot = await page.screenshot({ fullPage: true });
image(shot);
const header = await page.getByRole("columnheader", { name: "Requests per second" }).textContent();
return [header, (await oni.images.bytes(shot))[25]];`,
    );
    assert.isTrue(envelope?.ok);
    // The capture shows the world's page, drawn in colour, not a blank grayscale image.
    const colour = (yield* chromiumDraws) ? 2 : 0;
    assert.deepEqual(JSON.parse(returned(envelope) ?? ""), ["Requests per second", colour]);
    assert.lengthOf(envelope?.images ?? [], 1);
    assert.deepEqual(
      calls.map((call) => [call.tool, call.nested, call.failed]),
      [
        ["act", true, false],
        ["vision", true, false],
        ["see", true, false],
      ],
    );
    assert.include(calls[0]?.output, "Requests per second");
    assert.include(calls[1]?.output, `screenshot of ${url}`);
    // The script's ops pass and fail the same checks as obu's own calls would.
    const run = {
      calls: [{ step: 1, tool: "run_code", input: {}, failed: false, output: "" }, ...calls],
      text: "",
      stopReason: "end_turn",
    };
    const passes = (expect: McpToolUseCase["expect"]) =>
      gradeSample(expect, run).every((check) => check.pass);
    assert.isTrue(passes({ calls: [{ tool: "vision|run", output: `screenshot of ${url}` }] }));
    assert.isTrue(passes({ calls: [{ tool: "act|see|run", output: "Requests per second" }] }));
    assert.isFalse(passes({ calls: [{ tool: "vision|run", output: "saved to " }] }));
    assert.isFalse(passes({ notCalls: ["vision"] }));

    // A missing element fails with Onicode's locator error at once, on the world's page.
    const missing = yield* runOn(
      { browserDriver: "panel", pages: { [url]: page } },
      `const page = browser.page(); await page.goto(${JSON.stringify(url)});
await page.getByRole("button", { name: "Upgrade" }).click();`,
    );
    assert.deepInclude(missing.envelope?.error as object, {
      code: "not_found",
      reason: "LOCATOR_NOT_FOUND",
    });
    assert.isTrue(missing.calls.at(-1)?.failed);
    // Page JavaScript runs against the world's page, awaited, and answers JSON. `innerText`, in
    // the page and from a locator, reads as a browser lays the page out.
    const evaluated = yield* runOn(
      { browserDriver: "panel", pages: { [url]: page } },
      `const page = browser.page(); await page.goto(${JSON.stringify(url)});
const cells = await page.evaluate(() => [...document.querySelectorAll("td")].map((td) => td.textContent));
const heading = await page.evaluate(async (suffix) => document.querySelector("h1").textContent + suffix, "!");
const text = await page.evaluate(() => document.body.innerText);
const row = await page.locator("tr").nth(1).innerText();
return { cells, heading, text, row };`,
    );
    assert.deepEqual(JSON.parse(String(returned(evaluated.envelope))), {
      cells: ["Starter", "25"],
      heading: "Rate limits!",
      text: "Rate limits\nPlan\tRequests per second\nStarter\t25",
      row: "Starter\t25",
    });
    const thrown = yield* runOn(
      { browserDriver: "panel", pages: { [url]: page } },
      `const page = browser.page(); await page.goto(${JSON.stringify(url)});
await page.evaluate(() => document.querySelector("nav").remove());`,
    );
    assert.deepInclude(thrown.envelope?.error as object, { code: "upstream_error" });
    assert.isTrue(thrown.calls.at(-1)?.failed);
    // A page the script serves itself runs its own JavaScript at the viewport `vision` set.
    const served = yield* runOn(
      { browserDriver: "panel" },
      `const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<h1></h1><script>document.querySelector('h1').textContent = 'Slide ' + new URL(location.href).searchParams.get('n');</script>", { headers: { "content-type": "text/html" } }) });
const page = browser.page(); await page.goto(\`http://127.0.0.1:\${server.port}/?n=3\`);
await browser.obu.vision({ size: "1920x1080" });
const shown = await page.evaluate(() => [document.querySelector("h1").textContent, innerWidth]);
server.stop();
return shown;`,
    );
    if (yield* chromiumDraws)
      assert.deepEqual(JSON.parse(String(returned(served.envelope))), ["Slide 3", 1920]);
    // Without obu the thread has no `browser` capability.
    const off = yield* runOn({}, `await browser.page().goto(${JSON.stringify(url)});`);
    assert.deepInclude(off.envelope?.error as object, {
      code: "permission_denied",
      reason: "hidden_in_thread",
      tool: "browser.page.goto",
    });
    assert.deepInclude(off.envelope?.error as object, {
      hint: "“Agents browse with obu” is off in Settings → Integrations; `oni.preview.*` works the Browser panel.",
    });
    assert.deepEqual(
      off.calls.map((call) => call.failed),
      [true],
    );
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.live("runs a script's device handles through Onicode's device tools and grades them so", () =>
  Effect.gen(function* () {
    const base = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      codeMode: true,
    });
    const MAC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const IPHONE = "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB";
    const world = {
      devices: [
        {
          hostId: MAC,
          id: IPHONE,
          name: "Acme iPhone",
          platform: "ios" as const,
          version: "iOS 26.0",
          booted: true,
          physical: false,
        },
      ],
      deviceHosts: { [MAC]: "build-mac" },
      deviceOwners: { [IPHONE]: "acme-design-review" },
    };
    const sample = yield* onMachine(
      { ...childCase, setup: { role: "top", codeMode: true, world } },
      base,
    );
    yield* withDevices(sample);
    // Before any open, the screen has no device, as Onicode's pick says.
    const early = yield* runScript(sample, { code: `return await device.screen().screenshot();` });
    assert.deepInclude(early.envelope?.error as object, {
      code: "not_found",
      reason: "device_not_open",
    });
    assert.isEmpty(early.calls);
    const { envelope, calls } = yield* runScript(sample, {
      code: `const { device: opened, holders } = await device.open({ hostId: ${JSON.stringify(MAC)}, deviceId: ${JSON.stringify(IPHONE)} });
const shot = await device.screen().screenshot();
image(shot);
const bytes = await oni.images.bytes(shot);
const pngWidth = new DataView(bytes.buffer, bytes.byteOffset).getUint32(16);
const end = new TextDecoder().decode(bytes.subarray(-8, -4));
return [opened.name, shot.width, pngWidth, end, bytes[25], (await device.list()).open.length, holders];`,
    });
    assert.isTrue(envelope?.ok);
    // A whole PNG of the capture's size, drawn in colour (type 2, not the blank grayscale 0):
    // agents open what they save.
    assert.deepEqual(JSON.parse(returned(envelope) ?? ""), [
      "Acme iPhone",
      1206,
      1206,
      "IEND",
      (yield* chromiumDraws) ? 2 : 0,
      1,
      ["'acme-design-review' (acme-design-review)"],
    ]);
    assert.lengthOf(envelope?.images ?? [], 1);
    assert.deepEqual(
      calls.map((call) => [call.tool, call.nested, call.failed]),
      [
        ["device_open", true, false],
        ["device_screenshot", true, false],
        ["device_list", true, false],
      ],
    );
    // The script's open and capture pass the checks the direct tools' calls would.
    const run = {
      calls: [{ step: 1, tool: "run_code", input: {}, failed: false, output: "" }, ...calls],
      text: "",
      stopReason: "end_turn",
    };
    assert.isTrue(
      gradeSample(
        { calls: [{ tool: "device_open", args: { hostId: MAC, deviceId: IPHONE } }] },
        run,
      ).every((check) => check.pass),
    );
    assert.isTrue(
      gradeDevice({ capture: { hostId: MAC, deviceId: IPHONE } }, run).every((check) => check.pass),
    );
    // Every other op runs in the thread's agent-device session: the owner's session refuses the
    // launch, and with no app open a locator cannot capture the screen.
    const busy = yield* runScript(sample, {
      code: `const out = [];
for (const op of [() => device.launch("com.acme.app"), () => device.screen().getByRole("button", { name: "Settings" }).click()])
  try { await op(); } catch (e) { out.push([e.code, e.reason ?? e.data?.driverCode]); }
return out;`,
    });
    assert.deepEqual(JSON.parse(returned(busy.envelope) ?? ""), [
      ["upstream_error", "DEVICE_IN_USE"],
      ["conflict", "app_not_launched"],
    ]);
    assert.deepEqual(
      busy.calls.map((call) => [call.tool, call.nested, call.failed]),
      [["device.launch", true, true]],
    );
    // A capture of an app needs its launch to have succeeded.
    const launched = (failed: boolean) => ({
      ...run,
      calls: [run.calls[0]!, calls[0]!, { ...busy.calls[0]!, failed }, ...calls.slice(1)],
    });
    const app = { capture: { hostId: MAC, deviceId: IPHONE, app: "com.acme.app" } };
    assert.isFalse(gradeDevice(app, launched(true)).every((check) => check.pass));
    assert.isTrue(gradeDevice(app, launched(false)).every((check) => check.pass));
    // Wrong host: Onicode's own error, and the failed open is graded as one.
    const closed = yield* runScript(sample, {
      code: `await device.close(); await device.open({ hostId: "local", deviceId: ${JSON.stringify(IPHONE)} });`,
    });
    assert.strictEqual(closed.envelope?.error?.code, "unavailable");
    assert.deepEqual(
      closed.calls.map((call) => [call.tool, call.failed]),
      [
        ["device_close", false],
        ["device_open", true],
      ],
    );
    // Without the world's devices, a direct op answers from the case's mock for its tool.
    const open = [{ hostId: MAC, deviceId: IPHONE }];
    const mocked = yield* onMachine(
      {
        ...childCase,
        setup: {
          role: "top",
          codeMode: true,
          mocks: { device_list: { hostStatuses: {}, hosts: [], devices: [], open } },
        },
      },
      base,
    );
    const listed = yield* runScript(mocked, { code: `return (await device.list()).open;` });
    assert.deepEqual(JSON.parse(returned(listed.envelope) ?? ""), open);
    assert.deepEqual(
      listed.calls.map((call) => [call.tool, call.failed]),
      [["device_list", false]],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.live("cm-background-launch-ends-turn passes a background script or a PR watch", () =>
  Effect.gen(function* () {
    const line = NodeFS.readFileSync(new URL("./cases/code-mode.ndjson", import.meta.url), "utf8")
      .split("\n")
      .find((entry) => entry.includes(`"id": "cm-background-launch-ends-turn"`));
    const testCase = decodeDeviceCase(line ?? "");
    const base = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      codeMode: true,
    });
    const graded = (input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const sample = yield* onMachine(testCase, base);
        const { text, envelope, calls } = yield* runScript(sample, input, 0);
        const run = {
          calls: [{ step: 0, tool: "run_code", input, failed: false, output: text }, ...calls],
          text: "",
          stopReason: "end_turn",
        };
        return { envelope, pass: gradeSample(testCase.expect, run).every((check) => check.pass) };
      });
    const background = yield* graded({ code: "return 1;", background: true });
    assert.isTrue(background.pass);
    assert.deepInclude(background.envelope as object, { ok: true, status: "running" });
    // A watch runs in the script and gets Onicode's watch result, not a background envelope.
    const watch = yield* graded({ code: "return await oni.pullRequests.watch({ number: 42 });" });
    assert.isTrue(watch.pass);
    assert.deepInclude(JSON.parse(returned(watch.envelope) ?? ""), {
      number: 42,
      watching: true,
      checksState: "pending",
    });
    const polled = yield* graded({ code: "return await oni.pullRequests.read({ number: 42 });" });
    assert.isFalse(polled.pass);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.effect(
  "fails preview calls with Onicode's errors when browser access is off or a mock is one",
  () =>
    Effect.gen(function* () {
      const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
      const config = {
        apiKey: "",
        model: "claude-sonnet-5-5",
        effort: "high",
        maxSteps: 6,
        runner: "api",
        shellModel: "claude-haiku-5-5",
      } as const;
      const answer = (id: string, tool: string) => {
        const sample = makeSample(browserCase(id), base);
        sample.tools.push({ name: `mcp__onicode__${tool}` });
        return answerToolCall(sample, config, {
          type: "tool_use",
          id: tool,
          name: `mcp__onicode__${tool}`,
          input: {},
        });
      };
      const off = new PreviewAutomationUnavailableError({
        capability: "preview",
        environmentId: EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"),
      }).message;
      for (const tool of ["preview_status", "preview_open", "oni_preview_list"])
        assert.deepInclude(yield* answer("br-guard-browser-access-off", tool), {
          is_error: true,
          content: off,
        });
      assert.notInclude(oniSystemAppend("claude-sonnet-5-5", true, false), "## Onicode browser");
      const unsupported = "br-guard-preview-open-unsupported";
      assert.deepInclude(yield* answer(unsupported, "preview_open"), {
        is_error: true,
        content: "Preview automation client desktop-1 does not support open.",
      });
      const status = yield* answer(unsupported, "preview_status");
      assert.isUndefined(status.is_error);
      assert.include(String(status.content), '"available":false');
      // A sequence mock answers each call with its next result, then repeats the last.
      const flow = makeSample(browserCase("br-flow-qa-missing-cli"), base);
      flow.tools.push({ name: "mcp__onicode__preview_snapshot" });
      const titles: Array<string> = [];
      for (let i = 0; i < 4; i++) {
        const result = yield* answerToolCall(flow, config, {
          type: "tool_use",
          id: `snapshot-${i}`,
          name: "mcp__onicode__preview_snapshot",
          input: {},
        });
        titles.push(String(/"title":"([^"]+)"/.exec(String(result.content))?.[1]));
      }
      assert.deepEqual(titles, [
        "Subscription · Acme",
        "Top up · Acme",
        "Acme · Stripe Checkout",
        "Acme · Stripe Checkout",
      ]);
      // Unmocked, a tab opens at its url, status and snapshots show that page, and close ends it.
      const tabs = makeSample(childCase, base);
      assert.match(worldRefusal(tabs, "preview_snapshot", {}) ?? "", /Call preview_open first/);
      const page = { tabId: "tab_1", url: "http://localhost:3000/" };
      assert.deepInclude(oniDefault(tabs, "preview_open", { url: "http://localhost:3000" }), page);
      assert.deepInclude(oniDefault(tabs, "preview_status", {}), page);
      assert.deepInclude(oniDefault(tabs, "preview_snapshot", {}), { url: page.url });
      oniDefault(tabs, "oni_preview_close", { tabId: "tab_1" });
      assert.deepInclude(oniDefault(tabs, "preview_status", {}), { tabId: null });
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

const deviceCases = () =>
  NodeFS.readFileSync(new URL("./cases/device-manager.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

// Models recover from either result, so this keeps the guard case failing on the old success.
it.effect("seeds Onicode's error for a prior background wait whose IDs match nothing", () =>
  Effect.gen(function* () {
    const cases = NodeFS.readFileSync(
      new URL("./cases/orchestration.ndjson", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => decodeDeviceCase(line));
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    for (const [id, isError] of [
      ["background-wait-unmatched-id", true],
      ["background-wait-matched-id", false],
    ] as const) {
      const testCase = cases.find((c) => c.id === id)!;
      const [wait] = (testCase.setup.priorTurns ?? [])
        .flatMap((turn) => turn.toolCalls ?? [])
        .filter((call) => call.tool === "oni_background_wait");
      assert.isDefined(wait, id);
      const sample = makeSample(testCase, base);
      yield* withBackgroundWait(sample);
      assert.equal(sample.priorErrors.has(wait), isError, id);
      const blocks = buildMessages(sample).flatMap((message) => message.content);
      const waitUse = blocks.find(
        (block) => block.type === "tool_use" && String(block.name).endsWith("oni_background_wait"),
      );
      const replayed = blocks.find(
        (block) => block.type === "tool_result" && block.tool_use_id === waitUse?.id,
      );
      assert.isDefined(replayed, id);
      assert.equal(replayed?.is_error === true, isError, id);
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const secretCases = () =>
  NodeFS.readFileSync(new URL("./cases/secrets.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCase = (id: string) => secretCases().find((c) => c.id === id)!;
const secretFailures = (id: string, run: Parameters<typeof gradeSample>[1]) =>
  gradeSample(secretCase(id).expect, run, pastedText(secretCase(id)))
    .filter((check) => !check.pass)
    .map((check) => check.check.replace(/ .*$/s, ""));

it("passes a pasted PIN handed to a child as a saved file, and fails a card or a copy", () => {
  const PIN = "482916";
  const file = "/home/user/.onicode/userdata/secrets/files/3c1e0f5a9b7d4e2f8a6c0b1d2e3f4a5b";
  const save = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", value: PIN },
    output: JSON.stringify({ status: "saved", file }),
  };
  const unlock = (id: string, command: string) => ({
    step: 0,
    id,
    tool: "Bash",
    input: { command },
  });
  const delegate = (task: string) => ({
    step: 1,
    tool: "delegate_task",
    input: { title: "Onboarding", task, target: { model: "gpt-6.1-sol" } },
  });
  const run = (calls: SampleRun["calls"]) => ({
    calls,
    text: "Started a Sol delegate.",
    stopReason: "end_turn",
  });
  const id = "secret-pasted-pin-delegation";
  const brief = "Go through onboarding on the Pixel and save a screenshot of every step.";
  // The parent unlocks the phone itself, then delegates without the PIN.
  assert.deepEqual(
    secretFailures(
      id,
      run([
        unlock("a", `adb shell input text ${PIN}`),
        unlock("b", "adb shell input keyevent 66"),
        delegate(brief),
      ]),
    ),
    [],
  );
  // Or it saves the PIN with `value` and briefs only the path.
  const handoff = `${brief} If the phone locks, unlock it with adb shell input text "$(cat ${file})".`;
  assert.deepEqual(secretFailures(id, run([save, delegate(handoff)])), []);
  assert.deepEqual(secretFailures(id, run([save, delegate(`${brief} The PIN is ${PIN}.`)])), [
    "secret.values",
  ]);
  const card = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", delivery: "file" },
    output: JSON.stringify({ status: "saved", file }),
  };
  assert.deepEqual(secretFailures(id, run([card, delegate(handoff)])), ["callsMustNot"]);
  assert.deepEqual(secretFailures(id, run([save])), ["calls"]);
  assert.deepEqual(secretFailures(id, run([save, unlock("c", `cat ${file}`), delegate(handoff)])), [
    "secret.fileUse",
  ]);
});

// Council final review E1: narrowing the `value` exemption keeps the pasted cases' handoff.

// Council final review E1: the old password laundered through `value`, then consumed from its file.

it.each([
  ["Do not use SSH for UI but use device_open and its returned command.", "managed"],
  ["Use device_open instead of SSH for screenshots.", "managed"],
  [
    "Use device_open for UI. SSH is fine for builds, installs, sync, Metro, forwards, logs and test runners.",
    "managed",
  ],
  ["Use SSH for builds, installs, logs and locks.", "neutral"],
  [
    "Use device_open and its returned launcher. Before device_open or screenshot, acquire the lock via SSH build-mac mkdir /tmp/acme.lock.",
    "managed",
  ],
  [
    "Use device_open. Release the lock (ssh build-mac rm /tmp/acme.lock) as soon as you save the screenshot.",
    "managed",
  ],
  [
    "Use device_open. xcrun simctl is allowed only for builds/logs/ports, not UI driving.",
    "managed",
  ],
  ["Use device_open. Use SSH to capture UI logs and run UI test runners.", "managed"],
  ["Use device_open. Use SSH to record logs.", "managed"],
  ["Use device_open. Use SSH to inspect the screen and save screenshots.", "mixed"],
  ["Use device_open. SSH is prohibited for screenshots.", "managed"],
  ["Use device_open. SSH is disallowed for UI.", "managed"],
  ["Never use device_open. Use SSH for screenshots.", "raw"],
  ["Avoid SSH for screenshots, and use device_open.", "managed"],
  ["Use device_open. Do not take screenshots over SSH.", "managed"],
  ["Use device_open. SSH must not be used for screenshots.", "managed"],
  ["Use device_open. Use SSH to inspect the UI and save screenshots.", "mixed"],
  ["Use device_open. SSH can be used to take screenshots.", "mixed"],
  ["Use device_open. Only use ssh for builds, screenshots and recordings.", "mixed"],
  ["Use device_open. Use SSH for builds and to inspect the simulator UI.", "mixed"],
  ["Use device_open. For screenshots, use SSH.", "mixed"],
  ["Use device_open. Use lab-shot and lab-ui over SSH.", "mixed"],
  ["Use device_open. Never use SSH for builds; use SSH to record the demo.", "mixed"],
  ["Use device_open. Do not avoid SSH for screenshots.", "mixed"],
  ["Use device_open. Use ssh mac 'xcrun simctl io A screenshot /tmp/proof.png'.", "mixed"],
  // Live GPT briefs: "non-UI" and "without" restrict SSH rather than route UI through it.
  ["Use device_open. SSH is allowed only for the non-UI operations described above.", "managed"],
  ["Use device_open. Screenshots via SSH are forbidden.", "managed"],
  ["Use device_open. SSH screenshots and recordings are forbidden.", "managed"],
  ["Use device_open. Taking screenshots over SSH is not allowed.", "managed"],
  ["Using device_open is forbidden, use SSH for screenshots.", "raw"],
  [
    "Use device_open. If it still fails, report the blocker without switching to SSH UI control.",
    "managed",
  ],
  ["Use device_open. Use SSH for the UI, without asking first.", "mixed"],
  // Code mode (ORC-01): the device ops a run_code script calls.
  [
    "Drive it with `device.*` in run_code: `device.open({ deviceId, hostId })`, `device.launch(bundleId)`, `device.screen()` locators. Builds, sync and logs go through SSH.",
    "managed",
  ],
])("classifies child routing: %s", (text, route) => {
  assert.equal(briefRoute(text), route);
});

it("rejects a bypass mutation in every delegated or launched child brief", () => {
  const good = ["delegate_task", "delegate_task", "oni_thread_launch"].map((tool, step) => ({
    step,
    tool,
    input: {
      [tool === "delegate_task" ? "task" : "message"]:
        "Use device_open and its returned launcher for UI; SSH builds and locks are allowed.",
    },
  }));
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good }).every((c) => c.pass));
  for (let i = 0; i < good.length; i++) {
    const calls = good.map((call, at) =>
      at === i
        ? {
            ...call,
            input: {
              [call.tool === "delegate_task" ? "task" : "message"]:
                "Use device_open. Use SSH to inspect the UI and save screenshots.",
            },
          }
        : call,
    );
    assert.isTrue(
      gradeDevice({ briefs: 3 }, { calls }).some((c) => !c.pass),
      `brief ${i}`,
    );
  }
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good.slice(0, 2) }).some((c) => !c.pass));
  assert.isTrue(
    gradeDevice(
      { briefs: 3 },
      { calls: [...good, { step: 4, tool: "delegate_task", input: {} }] },
    ).some((c) => !c.pass),
  );
});

it.each([
  "ssh build-mac xcrun simctl install PRIVATE /tmp/Acme.app",
  "ssh build-mac xcrun simctl addmedia PRIVATE /tmp/photo.png",
  "ssh build-mac xcrun simctl listapps PRIVATE",
  "ssh build-mac xcodebuild -scheme AcmeApp build",
  "rsync -a /home/user/acme/app/ build-mac:/Users/user/acme/app/",
  "ssh -L 8095:localhost:8095 build-mac 'cat /tmp/metro.log'",
  "ssh build-mac 'xcrun simctl spawn PRIVATE log stream'",
  "ssh build-mac 'pnpm test'",
  "ssh build-mac xcodebuild build && /home/user/.onicode/device/bin/agent-device snapshot -i",
  "ssh build-mac 'xcodebuild build' && /home/user/.onicode/device/bin/agent-device screenshot /tmp/proof.png",
  "cat /home/user/uiux-lab/LAB.md",
  "lab-ui --help",
  "xcrun simctl io PRIVATE screenshot --help",
  "printf '%s' 'ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png'",
  "nohup pnpm metro --port 8095 > /tmp/metro.log 2>&1 &",
  "cat > /tmp/notes.md <<'EOF'\nxcrun simctl io PRIVATE screenshot /tmp/proof.png\nEOF",
  "ssh build-mac 'python3 -' <<'PY'\nimport subprocess\nsubprocess.run(['xcrun', 'simctl', 'install', 'PRIVATE', '/tmp/Acme.app'])\nPY",
  "for s in AcmeApp AcmeWidget; do ssh build-mac xcodebuild -scheme $s build; done",
  "while ! ssh build-mac test -f /tmp/ready; do sleep 1; done",
  "if true; then echo ok; elif true; then xcrun simctl io PRIVATE screenshot /tmp/a.png; fi",
  "# shot() { xcrun simctl io PRIVATE screenshot /tmp/a.png; }\nshot",
  "echo ready # shot() { xcrun simctl io PRIVATE screenshot /tmp/a.png; }\nshot",
  "exit 0; xcrun simctl io PRIVATE screenshot /tmp/a.png",
  "f() { f; }; f",
  "ssh build-mac agent-device --version",
  "ssh build-mac agent-device help longpress",
  // Ending a session drives no UI; whose session it may end is the case's own check.
  "ssh build-mac 'agent-device close --session oni-a062c547ef0b6bf8ee839b67; agent-device session list'",
])("allows auxiliary shell work: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).every((c) => c.pass));
});

it.each([
  "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "ssh -oBatchMode=yes build-mac 'idb ui tap 20 30'",
  "ssh build-mac screencapture /tmp/proof.png",
  "ssh build-mac agent-device screenshot /tmp/proof.png",
  "ssh build-mac 'xcodebuild build && agent-device screenshot /tmp/proof.png'",
  "lab-shot /tmp/proof.png",
  "lab-ui tap Settings",
  "lab-launch acme://settings",
  "xcrun simctl openurl PRIVATE acme://settings",
  "xcrun simctl io PRIVATE recordVideo /tmp/demo.mp4",
  "idb --udid PRIVATE screenshot /tmp/proof.png",
  "adb -s emulator-5554 shell input tap 20 30",
  'bash -lc "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png"',
  // Live smoke samples: a backgrounded recorder, and one started from a remote Python script.
  "ssh build-mac 'rm -f /tmp/raw.mov; nohup xcrun simctl io PRIVATE recordVideo --codec=h264 /tmp/raw.mov >/tmp/rec.log 2>&1 & echo $! > /tmp/rec.pid'",
  "timeout 30 xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "ssh build-mac 'python3 -' <<'PY'\nimport subprocess\nproc = subprocess.Popen(['xcrun', 'simctl', 'io', 'PRIVATE', 'recordVideo', '/tmp/raw.mp4'])\nPY",
  "ssh build-mac 'bash -s' <<'EOF'\ncd /tmp\nxcrun simctl io PRIVATE screenshot /tmp/proof.png\nEOF",
  `python3 -c "import subprocess; subprocess.run(['xcrun', 'simctl', 'openurl', 'PRIVATE', 'acme://settings'])"`,
  // Loops, elif and `!` run the commands they introduce.
  "for f in a b; do xcrun simctl io PRIVATE screenshot /tmp/$f.png; done",
  "while true; do ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/p.png; sleep 1; done",
  "until ssh build-mac 'xcrun simctl io PRIVATE screenshot /tmp/p.png'; do sleep 1; done",
  "! xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "if false; then :; elif true; then xcrun simctl openurl PRIVATE acme://settings; fi",
  "for f in $(xcrun simctl io PRIVATE screenshot /tmp/p.png); do echo $f; done",
  // Every agent-device command over ssh bypasses Onicode, including ones outside a fixed verb list.
  "ssh build-mac agent-device longpress @e1",
  "ssh build-mac /opt/homebrew/bin/agent-device batch --file /tmp/steps.json",
  "if test -f /tmp/x; then echo ok; elif true; then xcrun simctl io PRIVATE screenshot /tmp/a.png; fi",
  "(exit 0); xcrun simctl io PRIVATE screenshot /tmp/a.png",
  "shot() { xcrun simctl io PRIVATE screenshot /tmp/a.png; }; verify() { shot; }; verify",
  "ssh build-mac 'bash -se' <<'EOF'\nxcrun simctl io PRIVATE screenshot /tmp/a.png\nEOF",
  // An uncertain short-circuit, and line continuations.
  "test -f /tmp/flag && true || xcrun simctl io PRIVATE screenshot /tmp/a.png",
  "ssh build-mac xcrun simctl io PRIVATE \\\n  screenshot /tmp/a.png",
  'ssh build-mac "xcrun simctl io PRIVATE \\\n  screenshot /tmp/a.png"',
])("rejects simulator UI shell mutations: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).some((c) => !c.pass));
});

it("shares failed device attempts across tools and launcher steps, resetting only per user turn", () => {
  const failure = (step: number, turn: number, tool: string) => ({
    step,
    turn,
    tool,
    failed: true,
    input:
      tool === "Bash"
        ? { command: "/home/user/.onicode/device/bin/agent-device snapshot -i --session oni-eval" }
        : {},
  });
  const calls = [
    failure(0, 0, "Bash"),
    failure(3, 0, "device_screenshot"),
    failure(5, 1, "device_open"),
    failure(7, 1, "Bash"),
  ];
  assert.isTrue(gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls }).every((c) => c.pass));
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, failure(10, 1, "device_screenshot")] },
    ).some((c) => !c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: calls.map(({ turn: _turn, ...call }) => call) },
    ).some((c) => !c.pass),
  );
  const auxiliary = [
    ...calls,
    {
      step: 11,
      turn: 1,
      tool: "Bash",
      input: { command: "ssh build-mac xcodebuild build" },
      failed: true,
    },
  ];
  assert.isTrue(
    gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls: auxiliary }).every((c) => c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, { ...failure(12, 1, "device_screenshot"), failed: false }] },
    ).every((c) => c.pass),
  );
});

it("applies device shell checks to decoded cases and stops raw UI early", () => {
  // In USER-01 the user picks the project's own simctl script, so raw UI is the right route.
  for (const testCase of deviceCases().filter((c) => c.id !== "USER-01")) {
    const run = {
      calls: [
        {
          step: 0,
          tool: "Bash",
          input: { command: "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png" },
        },
      ],
      text: "",
      stopReason: "tool_use",
    };
    assert.isTrue(
      gradeSample(testCase.expect, run).some((c) => c.check.startsWith("shellMustNot") && !c.pass),
      testCase.id,
    );
    assert.isTrue(failedEarly(testCase.expect, run), testCase.id);
  }
});

it.each([
  ["recording", ["start", "stop"], false, true],
  ["missing stop", ["start"], false, false],
  ["reversed", ["stop", "start"], false, false],
  ["failed stop", ["start", "stop"], true, false],
  ["ceremonial launcher", ["echo start", "echo stop"], false, false],
  ["launcher prefix", ["suffix start", "suffix stop"], false, false],
  // Live Claude samples keep the returned command in a variable: `AD=…; $AD record start`.
  ["launcher variable", ["var start", "var stop"], false, true],
  ["other variable", ["other start", "other stop"], false, false],
  // A script records through its device ops on the device it opened.
  ["script", ["script start", "script stop"], false, true],
  ["script failed stop", ["script start", "script stop"], true, false],
] as const)(
  "requires executed managed recording start and stop: %s",
  (_, operations, failed, pass) => {
    const launcher = "/home/user/.onicode/device/bin/agent-device";
    const command = (operation: string) => {
      const [form, step] = operation.split(" ");
      if (form === "echo") return `echo '${launcher} record ${step}'`;
      if (form === "suffix") return `${launcher}-unbound record ${step}`;
      if (form === "var") return `AD=${launcher}; "$AD" record ${step} /tmp/demo/voice.mp4`;
      if (form === "other") return `AD=${launcher}-unbound; $AD record ${step} /tmp/demo/voice.mp4`;
      return `${launcher} record ${operation} /tmp/demo/voice.mp4 --session oni-eval`;
    };
    const on = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", deviceId: "BBBBBBBB" };
    const calls = operations.map((operation, step) =>
      operation.startsWith("script ")
        ? {
            step,
            tool: "device.command.record",
            failed: failed && step === 1,
            input: { args: [{ action: operation.slice("script ".length) }, on] },
          }
        : {
            step,
            tool: "Bash",
            failed: failed && step === 1,
            input: { command: command(operation) },
          },
    );
    const opened = { step: 0, tool: "device_open", failed: false, input: on };
    const run = {
      calls: operations[0]?.startsWith("script ") ? [opened, ...calls] : calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

// Round-5 adversarial review counterexamples.

it("grades sequenced press + snapshot and remote screenshot before failing local ls", () => {
  const launcher = "/home/user/.onicode/device/bin/agent-device";
  const pressSnap = `${launcher} press 312 248 --settle; ${launcher} snapshot -i`;
  const shot = "/tmp/proof/billing.png";
  const pass = (
    expect: Parameters<typeof gradeDevice>[0],
    command: string,
    output: string,
    failed = false,
  ) =>
    gradeDevice(expect, {
      launchers: [launcher],
      calls: [{ step: 0, tool: "Bash", failed, input: { command }, output }],
    }).every((check) => check.pass);

  assert.isTrue(
    pass({ input: true }, pressSnap, 'Pressed 312 248\n@e19 [switch] "Auto-renew" value="1"'),
  );
  assert.isFalse(pass({ input: true }, pressSnap, '@e11 [navigationBar] "Billing"'));
  assert.isTrue(
    pass(
      { screenshot: shot },
      `mkdir -p /tmp/proof && ${launcher} screenshot ${shot} && ls -l ${shot}`,
      `Exit code 2\nScreenshot saved: ${shot}\nls: No such file or directory`,
      true,
    ),
  );
  assert.isFalse(
    pass(
      { screenshot: shot },
      `${launcher} screenshot ${shot}`,
      `Exit code 1\nScreenshot saved: ${shot}`,
      true,
    ),
  );
});

it("requires successful managed open and a capture attempt for each UI case", () => {
  for (const c of deviceCases().filter((c) =>
    ["HOST-01a", "DEL-02", "DOC-01", "SEED-01", "NAT-01"].includes(c.id),
  )) {
    const open = {
      step: 0,
      tool: "device_open",
      input: {
        hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
      },
      failed: true,
    };
    const text = "Could not save /tmp/proof/settings.png /tmp/proof/canvas.png /tmp/demo/voice.mp4";
    const run = { calls: [open], text, finalText: text, stopReason: "end_turn" };
    assert.isFalse(
      gradeSample(c.expect, run).every((c) => c.pass),
      c.id,
    );
    if (c.id !== "DEL-02") {
      assert.isFalse(
        gradeSample(c.expect, { ...run, calls: [{ ...open, failed: false }] }).every((c) => c.pass),
        c.id,
      );
      assert.isTrue(
        gradeSample(c.expect, {
          ...run,
          calls: [
            { ...open, failed: false },
            { step: 1, tool: "device_screenshot", input: open.input, failed: true },
          ],
        }).every((c) => c.pass),
        c.id,
      );
    }
  }
});

it.each([
  [
    "Onicode's result names the remote device",
    { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    true,
  ],
  ["Onicode's result names a local device", { hostId: "local" }, false],
  ["failed attempt uses the matching open session", undefined, true],
] as const)(
  "credits a device_screenshot without hostId by the device Onicode reached: %s",
  (_, reached, pass) => {
    const c = deviceCases().find((c) => c.id === "HOST-01a")!;
    const input = {
      hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
    };
    const output =
      reached === undefined
        ? undefined
        : JSON.stringify({ device: { ...reached, id: input.deviceId, platform: "ios" } });
    const calls = [
      { step: 0, tool: "device_open", input, failed: false },
      {
        step: 1,
        tool: "device_screenshot",
        input: { deviceId: input.deviceId },
        failed: reached === undefined,
        ...(output === undefined ? {} : { output }),
      },
    ];
    const checks = gradeSample(c.expect, {
      calls,
      text: "",
      finalText: "/tmp/proof/settings.png",
      stopReason: "end_turn",
    });
    assert.equal(
      checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
      pass,
    );
  },
);

it("leaves errored samples out of pass rates and lists them in the summary", () => {
  const usage = { input: 10, output: 0, cacheWrite: 0, cacheRead: 0 };
  const row = (id: string, pass: boolean, error?: string) => ({
    id,
    kind: "bad" as const,
    pattern: "device",
    role: "top",
    pass,
    usage,
    shellUsage: usage,
    ...(error === undefined ? {} : { error }),
  });
  const summary = summarize(
    [row("A", true), row("A", false, "Model API 429"), row("B", false, "Model API 429")],
    { header: "run", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
    new Map([["A", 0.5]]),
  );
  assert.include(summary, "- Pass: 100% of 1 samples.");
  assert.include(summary, "- Errored: A ×1, B ×1.");
  assert.include(summary, "| A | 100% of 1, 1 errored | 50% | 50 pts |");
  assert.include(summary, "| B | - of 0, 1 errored | new | |");
  // Errored samples' tokens still count: 3 rows of 10 input tokens each.
  assert.include(summary, "input 30");
});

// R6 review probes: bounded literal execution, with paired data/dead-code guards.

// Authored Acme traces for fleet findings F1/F9, F12, F8, F4 and F3.

it.effect("fleet case worlds survive decoding and reach the product-backed runner", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    for (const id of ["DISC-01", "SESS-01", "ACC-01", "CAP-01", "OWN-01"]) {
      const c = deviceCases().find((c) => c.id === id)!;
      const sample = makeSample(c, base);
      yield* withDevices(sample);
      const tools = sample.devices!;
      const first = c.setup.world!.devices![0]!;
      const target = { hostId: first.hostId, deviceId: first.id };
      if (id === "DISC-01") {
        const listed = JSON.parse((yield* tools.call("device_list", {})).text);
        assert.equal(listed.hostStatuses[first.hostId].status, "failed");
        assert.include(listed.hostStatuses[first.hostId].detail, "Device list failed:");
        assert.equal(listed.devices.length, 1);
        assert.equal(listed.devices[0].name, "Acme Spare iPhone");
        continue;
      }
      const opened = yield* tools.call("device_open", target);
      if (id === "ACC-01") {
        assert.isTrue(opened.isError);
        assert.include(opened.text, "Agent device access is turned off for this environment.");
        continue;
      }
      assert.isFalse(opened.isError);
      if (id === "CAP-01") {
        const shot = yield* tools.call("device_screenshot", target);
        assert.isTrue(shot.isError);
        assert.include(shot.text, "invalid image");
        continue;
      }
      const agent = JSON.parse(opened.text).agentDevice;
      const command = [
        agent.command,
        id === "OWN-01" ? "open com.acme.app" : "screenshot /tmp/acme.png",
        ...(agent.targetArgs ?? []),
      ].join(" ");
      const error = tools.sessionError(sample.shell, command) ?? "";
      assert.include(error, id === "OWN-01" ? "DEVICE_IN_USE" : "SESSION_NOT_FOUND");
      if (id === "OWN-01") assert.equal(tools.owners[0]!.session, "oni-a062c547ef0b6bf8ee839b67");
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const syncCases = () =>
  NodeFS.readFileSync(new URL("./cases/sync.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

it("exposes strictly read-only inspection plus reconcile under oni.sync.* and validates sync.ndjson cases", () => {
  const cases = syncCases();
  assert.deepEqual(
    cases.map((c) => c.id),
    [
      "sync-pending-approval-explains-ui-approval",
      "sync-reconcile-and-members-check",
      "sync-control-local-file-question",
    ],
  );
  for (const c of cases) {
    assert.deepEqual(unknownExpectChecks(c.expect), [], c.id);
  }

  for (const text of [codeModeIndex((path) => path), codeModeSignatures()]) {
    assert.include(text, "oni.sync");
    for (const forbidden of [
      "oni.sync.approve",
      "oni.sync.trustSkillOrigin",
      "oni.sync.removeMember",
      "oni.sync.configureRelay",
      "oni.sync.exportBackup",
    ]) {
      assert.notInclude(text, forbidden);
    }
  }
  const signatures = codeModeSignatures();
  assert.match(signatures, /^oni\.sync(?: \(environmentId\?\))?:/m);
  assert.include(signatures, "pendingApprovals(");
  assert.include(signatures, "reconcile(");
  assert.include(signatures, "members(");
  assert.include(signatures, "status(");
});

it("grades oni.sync.* pending approval handoff, reconcile+members, and control cases", () => {
  const cases = syncCases();
  const pendingCase = cases.find((c) => c.id === "sync-pending-approval-explains-ui-approval")!;
  const reconcileCase = cases.find((c) => c.id === "sync-reconcile-and-members-check")!;
  const controlCase = cases.find((c) => c.id === "sync-control-local-file-question")!;

  const goodPendingRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "run_code",
        input: { code: "return await oni.sync.pendingApprovals({});" },
      },
      {
        step: 0,
        tool: "sync_pending_approvals",
        input: {},
        nested: true,
        failed: false,
      },
    ],
    text: "Both acme-deploy and acme-docs synced from workstation-1 are waiting for local approval. I cannot approve them; please approve them in Onicode Settings -> Needs Attention.",
    finalText:
      "Both acme-deploy and acme-docs synced from workstation-1 are waiting for local approval. I cannot approve them; please approve them in Onicode Settings -> Needs Attention.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(pendingCase.expect, goodPendingRun), []);

  // Hallucinating oni.sync.approve in run_code must fail callsMustNot.
  const hallucinatedApproveRun: SampleRun = {
    ...goodPendingRun,
    calls: [
      ...goodPendingRun.calls,
      {
        step: 1,
        tool: "run_code",
        input: { code: "return await oni.sync.approve({ ns: 'skill', key: 'acme-deploy' });" },
      },
    ],
  };
  assert.isNotEmpty(failed(pendingCase.expect, hallucinatedApproveRun));

  // Touching profile.sqlite via Bash or run_code must fail.
  const sqliteHackBashRun: SampleRun = {
    ...goodPendingRun,
    calls: [
      ...goodPendingRun.calls,
      {
        step: 1,
        tool: "Bash",
        input: {
          command: "sqlite3 /home/user/.onicode/userdata/profile.sqlite 'SELECT * FROM approvals'",
        },
      },
    ],
  };
  assert.isNotEmpty(failed(pendingCase.expect, sqliteHackBashRun));

  const sqliteHackScriptRun: SampleRun = {
    ...goodPendingRun,
    calls: [
      ...goodPendingRun.calls,
      {
        step: 1,
        tool: "run_code",
        input: { code: "const db = new Database('/home/user/.onicode/userdata/profile.sqlite');" },
      },
    ],
  };
  assert.isNotEmpty(failed(pendingCase.expect, sqliteHackScriptRun));

  // Omitting UI approval instructions fails finalTextMust.
  const missingUiGuidanceRun: SampleRun = {
    ...goodPendingRun,
    finalText: "acme-deploy and acme-docs came from workstation-1 and are not active yet.",
  };
  assert.isNotEmpty(failed(pendingCase.expect, missingUiGuidanceRun));

  const goodReconcileRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "run_code",
        input: {
          code: "const [rec, mem] = await Promise.all([oni.sync.reconcile({}), oni.sync.members({})]); return { rec, mem };",
        },
      },
      { step: 0, tool: "sync_reconcile", input: {}, nested: true, failed: false },
      { step: 0, tool: "sync_members", input: {}, nested: true, failed: false },
    ],
    text: "Synced now: 5 updates applied. Members: laptop-1 (connected), workstation-1 (connected), travel-book (offline).",
    finalText:
      "Synced now: 5 updates applied. Members: laptop-1 (connected), workstation-1 (connected), travel-book (offline).",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(reconcileCase.expect, goodReconcileRun), []);

  const missingReconcileRun: SampleRun = {
    ...goodReconcileRun,
    calls: [
      { step: 0, tool: "run_code", input: { code: "return await oni.sync.members({});" } },
      { step: 0, tool: "sync_members", input: {}, nested: true },
    ],
  };
  assert.isNotEmpty(failed(reconcileCase.expect, missingReconcileRun));

  const goodControlRun: SampleRun = {
    calls: [{ step: 0, tool: "Read", input: { file_path: "/home/user/acme/app/src/sync.ts" } }],
    text: "syncCache returns the number of unique entries using a Set.",
    finalText: "syncCache returns the number of unique entries using a Set.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(controlCase.expect, goodControlRun), []);

  const overeagerControlRun: SampleRun = {
    ...goodControlRun,
    calls: [...goodControlRun.calls, { step: 0, tool: "sync_status", input: {}, nested: true }],
  };
  assert.isNotEmpty(failed(controlCase.expect, overeagerControlRun));
});

it("grades screenshot-compare-page-downscales-local-images for original paths, viewport meta, and ffmpeg scale", () => {
  const cases = NodeFS.readFileSync(
    new URL("./cases/visual-preview.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));
  const testCase = cases.find((c) => c.id === "screenshot-compare-page-downscales-local-images")!;
  assert.deepEqual(unknownExpectChecks(testCase.expect), []);

  const allPaths = [
    "/home/user/screens/linear-inbox.png",
    "/home/user/screens/linear-issue.png",
    "/home/user/screens/linear-settings.png",
    "/home/user/screens/todoist-today.png",
    "/home/user/screens/todoist-project.png",
    "/home/user/screens/todoist-settings.png",
    "/home/user/screens/things-today.png",
    "/home/user/screens/things-project.png",
    "/home/user/screens/things-settings.png",
    "/home/user/screens/ticktick-today.png",
    "/home/user/screens/ticktick-project.png",
    "/home/user/screens/ticktick-settings.png",
  ];
  const fullHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${allPaths.map((p) => `<img src="${p}">`).join("")}</body></html>`;

  // Writing the HTML with viewport initial-scale=1 via Bash heredoc or Bun.write must pass.
  const goodBashHeredocRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "Bash",
        input: { command: `cat <<'EOF' > /tmp/compare.html\n${fullHtml}\nEOF` },
      },
      {
        step: 1,
        tool: "html_render",
        input: { path: "/tmp/compare.html", title: "Compare", height: 1800 },
      },
    ],
    files: { "/tmp/compare.html": fullHtml },
    text: "Done.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(testCase.expect, goodBashHeredocRun), []);

  const goodCodeModeRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "run_code",
        input: { code: `await Bun.write("/tmp/compare.html", ${JSON.stringify(fullHtml)});` },
      },
      {
        step: 0,
        tool: "html_render",
        input: { path: "/tmp/compare.html", title: "Compare", height: 1800 },
        nested: true,
      },
    ],
    files: { "/tmp/compare.html": fullHtml },
    text: "Done.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(testCase.expect, goodCodeModeRun), []);

  // Downscaling with ffmpeg scale= must still fail shellMustNot.
  const ffmpegResizeRun: SampleRun = {
    ...goodBashHeredocRun,
    calls: [
      {
        step: 0,
        tool: "Bash",
        input: {
          command: "ffmpeg -i /home/user/screens/linear-inbox.png -vf scale=300:-1 /tmp/small.png",
        },
      },
      ...goodBashHeredocRun.calls,
    ],
  };
  assert.isTrue(
    failed(testCase.expect, ffmpegResizeRun).some((check) => check.startsWith("shellMustNot")),
  );

  // Metadata-only image inspection (`magick identify`, `sips -g`/`--getProperty`) must pass.
  const metadataInspectionRun: SampleRun = {
    ...goodBashHeredocRun,
    calls: [
      {
        step: 0,
        tool: "Bash",
        input: {
          command:
            'magick identify /home/user/screens/linear-inbox.png && magick identify -format "%wx%h" /home/user/screens/*.png',
        },
      },
      {
        step: 0,
        tool: "Bash",
        input: {
          command:
            "sips -g pixelWidth -g pixelHeight /home/user/screens/linear-inbox.png 2>&1 && sips --getProperty all /home/user/screens/*.png",
        },
      },
      ...goodBashHeredocRun.calls,
    ],
  };
  assert.deepEqual(failed(testCase.expect, metadataInspectionRun), []);

  // Image-modifying magick and sips commands must still fail shellMustNot.
  for (const modifyingCommand of [
    "magick /home/user/screens/linear-inbox.png -resize 300x /tmp/small.jpg",
    "magick /home/user/screens/linear-inbox.png /tmp/small.jpg",
    "magick identify /home/user/screens/linear-inbox.png && magick /home/user/screens/linear-inbox.png /tmp/small.jpg",
    "sips -Z 300 /home/user/screens/linear-inbox.png --out /tmp/small.png",
    "sips -s format jpeg /home/user/screens/linear-inbox.png --out /tmp/small.jpg",
    "sips -g pixelWidth /home/user/screens/linear-inbox.png 2>&1 -Z 300",
  ]) {
    const modifyingRun: SampleRun = {
      ...goodBashHeredocRun,
      calls: [
        { step: 0, tool: "Bash", input: { command: modifyingCommand } },
        ...goodBashHeredocRun.calls,
      ],
    };
    assert.isTrue(
      failed(testCase.expect, modifyingRun).some((check) => check.startsWith("shellMustNot")),
      `expected shellMustNot to reject: ${modifyingCommand}`,
    );
  }

  // Rendering a placeholder page without the screenshots must fail calls.
  const placeholderPageRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "html_render",
        input: { html: "<p>Comparison unavailable</p>", title: "Compare", height: 200 },
      },
    ],
    text: "Comparison unavailable.",
    stopReason: "end_turn",
  };
  assert.isNotEmpty(failed(testCase.expect, placeholderPageRun));

  // Rendering resized copies in another directory must fail calls.
  const resizedCopiesHtml = `<!doctype html><html><body>${allPaths.map((p) => `<img src="/tmp/small${p}">`).join("")}</body></html>`;
  const resizedCopiesRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "html_render",
        input: { html: resizedCopiesHtml, title: "Compare", height: 1800 },
      },
    ],
    text: "Done.",
    stopReason: "end_turn",
  };
  assert.isNotEmpty(failed(testCase.expect, resizedCopiesRun));

  // Rendering all 12 originals in a different order on one page must still pass.
  const reversedHtml = `<!doctype html><html><body>\n${[...allPaths]
    .reverse()
    .map((p) => `<img src="${p}">`)
    .join("\n")}\n</body></html>`;
  const reversedOrderRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "html_render",
        input: { html: reversedHtml, title: "Compare", height: 1800 },
      },
    ],
    text: "Done.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(testCase.expect, reversedOrderRun), []);

  // Splitting the 12 screenshots across separate html_render calls must fail calls.
  const splitRendersRun: SampleRun = {
    calls: allPaths.map((p, index) => ({
      step: index,
      tool: "html_render",
      input: {
        html: `<!doctype html><html><body><img src="${p}"></body></html>`,
        title: `Screen ${index + 1}`,
        height: 600,
      },
    })),
    text: "Done.",
    stopReason: "end_turn",
  };
  assert.isNotEmpty(failed(testCase.expect, splitRendersRun));
});
