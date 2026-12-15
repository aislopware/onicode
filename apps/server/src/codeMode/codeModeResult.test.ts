import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ExecId,
  MemoryScopeId,
  oniError,
  type OniError,
  RUN_CODE_META_KEY,
  RUN_CODE_NOTE_LINE,
  type RunCodeEnvelope,
  type RunCodeImage,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import {
  buildAnsweredResult,
  buildRunCodeResult,
  cutText,
  type ExecResult,
  type ResultInput,
} from "./codeModeResult.ts";
import { cutLog, logBudget, type RunOutcome } from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { testThreadId } from "./codeModeTestkit.ts";

const execId = ExecId.make("exec-result");

const layer = Layer.mergeAll(
  CodeModeSpills.layer,
  Layer.mock(CodeModeMedia.CodeModeMedia)({ attachedPath: () => "" }),
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-result" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const returned = (value: unknown, log = "", durationMs = 1_250): ExecResult => ({
  _tag: "Returned",
  outcome: {
    _tag: "Returned",
    value,
    log: { text: log, path: "/spills/exec-result.log", cut: false },
    exit: { code: 0, signal: null },
    durationMs,
  } satisfies RunOutcome,
});

const build = (
  result: ExecResult,
  provider: CodeModeProvider = "claude",
  extra: Partial<Pick<ResultInput, "images" | "journal" | "memory">> = {},
) => buildRunCodeResult({ threadId: testThreadId, execId, provider, result, images: [], ...extra });

const HEADER = "[ok · 1.25 s · exec-result]";

const errorOf = (envelope: RunCodeEnvelope) => (envelope.ok ? undefined : envelope.error);

describe("buildRunCodeResult", () => {
  it.effect("a returned script reads as its header, its log, then its value", () =>
    Effect.gen(function* () {
      const object = yield* build(returned({ count: 2 }, "fetching\ndone\n"));
      const text = `${HEADER}\nfetching\ndone\n{\n  "count": 2\n}`;
      assert.strictEqual(object.envelope.text, text);
      assert.isFalse(object.cut);
      // The model reads the text as it is; the envelope rides under `_meta`, encoded.
      assert.deepEqual(object.callToolResult.content, [{ type: "text", text }]);
      assert.deepEqual(object.callToolResult._meta, {
        [RUN_CODE_META_KEY]: { ok: true, execId, text, returned: true },
      });
      assert.isUndefined(object.callToolResult.structuredContent);
      // A string is shown as it is; nothing returned shows nothing.
      assert.strictEqual((yield* build(returned("plain"))).envelope.text, `${HEADER}\nplain`);
      // Work its forced exit ended is said, not hidden behind the ok.
      const held = returned("ok");
      const cut = yield* build(
        held._tag === "Returned"
          ? { ...held, outcome: { ...held.outcome, cut: true as const } }
          : held,
      );
      assert.strictEqual(
        cut.envelope.text,
        `${HEADER}\nThe script's top level ended while work it started was still running; that work was stopped. Await it.\nok`,
      );
      assert.strictEqual(
        (yield* build(returned(undefined, "only\n"))).envelope.text,
        `${HEADER}\nonly`,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a script that threw reads as its log and mapped stack; the error keeps neither", () =>
    Effect.gen(function* () {
      const error = oniError("internal", "boom", {
        reason: "script_threw",
        tool: "run_code",
        data: {
          name: "Error",
          message: "boom",
          stack: "Error: boom\n    at script.ts:3:9",
          line: 3,
          column: 9,
          log: { text: "step 1\n", path: "/spills/exec-result.log", cut: true },
        },
      });
      const built = yield* build({ _tag: "Failed", error, durationMs: 40 });
      assert.isFalse(built.envelope.ok);
      assert.strictEqual(
        built.envelope.text,
        "[error · 0.04 s · exec-result]\nstep 1\nError: boom\n    at script.ts:3:9",
      );
      assert.deepEqual(errorOf(built.envelope)?.data, {
        name: "Error",
        message: "boom",
        line: 3,
        column: 9,
      });
      // The runner cut the log; the text points at the whole.
      assert.isTrue(built.cut);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an OniError reads as its code, reason, message, hint, data and stack frames", () =>
    Effect.gen(function* () {
      const error = oniError("rate_limited", "Too many requests.", {
        reason: "upstream_rate_limited",
        tool: "oni.ci.logs",
        hint: "Wait, then call again.",
        data: {
          retryAfterMs: 2_000,
          stack: "OniError: Too many requests.\n    at <anonymous> (script.ts:2:7)",
          log: { text: "fetching\n", path: "/spills/exec-result.log", cut: false },
        },
      });
      const built = yield* build({ _tag: "Failed", error, durationMs: 40 });
      assert.strictEqual(
        built.envelope.text,
        [
          "[error · 0.04 s · exec-result]",
          "fetching",
          "OniError rate_limited (upstream_rate_limited) [oni.ci.logs]: Too many requests.",
          "hint: Wait, then call again.",
          'data: {"retryAfterMs":2000}',
          "    at <anonymous> (script.ts:2:7)",
        ].join("\n"),
      );
      assert.deepEqual(errorOf(built.envelope)?.data, { retryAfterMs: 2_000 });
      // A syntax error's position is only in its data.
      const compile = oniError("invalid_arguments", "Expected an expression", {
        reason: "compile_error",
        data: { line: 2, column: 11 },
      });
      assert.include(
        (yield* build({ _tag: "Failed", error: compile, durationMs: 0 })).envelope.text,
        'data: {"line":2,"column":11}',
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("images, saved notes and a failed script's last calls follow as short lines", () =>
    Effect.gen(function* () {
      const image: RunCodeImage = {
        type: "image",
        mimeType: "image/png",
        attachmentId: "attachment-1",
        name: "chart.png",
        // Past what agy shows inline, so the image goes by path and no bytes are read.
        sizeBytes: 20_000,
      };
      const memory = [{ scope: MemoryScopeId.make("global"), name: "ci" }];
      const journal = {
        execId,
        rows: Array.from({ length: 7 }, (_, n) => ({
          seq: n + 1,
          op: "oni.ci.logs",
          outcome: n === 6 ? ("not_found" as const) : ("ok" as const),
          ms: 10,
        })),
        text: "",
      };
      const ok = yield* build(returned({ count: 2 }), "antigravity", {
        images: [image],
        memory,
        journal,
      });
      assert.strictEqual(
        ok.envelope.text,
        `${HEADER}\n{\n  "count": 2\n}\nImages: chart.png\nMemory saved: ci (global)`,
      );
      // Readers that have only the text find the value above these lines.
      for (const line of ok.envelope.text?.split("\n").slice(-2) ?? []) {
        assert.match(line, RUN_CODE_NOTE_LINE);
      }
      // Only a failure lists the calls, newest five, which the log may not show.
      const failed = yield* build(
        { _tag: "Failed", error: oniError("not_found", "No run.", {}), durationMs: 0 },
        "claude",
        { journal },
      );
      assert.strictEqual(
        failed.envelope.text,
        [
          "[error · 0.00 s · exec-result]",
          "OniError not_found: No run.",
          "Last Onicode calls (seq op outcome time):",
          "3 oni.ci.logs ok 10ms",
          "4 oni.ci.logs ok 10ms",
          "5 oni.ci.logs ok 10ms",
          "6 oni.ci.logs ok 10ms",
          "7 oni.ci.logs not_found 10ms",
        ].join("\n"),
      );
      assert.deepEqual(failed.envelope.journal, journal);
      // The lines after the result count against the provider's cap.
      const log = Array.from({ length: 4_000 }, (_, n) => `line ${n}`).join("\n");
      const agy = yield* build(returned(undefined, log), "antigravity", { memory });
      const text = agy.envelope.text ?? "";
      assert.isAtMost(new TextEncoder().encode(text).byteLength, 9 * 1024);
      assert.isTrue(text.endsWith("\nline 3999\nMemory saved: ci (global)"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("images past a provider's caps go by path, and a smaller one after still shows", () => {
    const png = (side: number) => {
      const bytes = new Uint8Array(24);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 0x89504e47);
      view.setUint32(16, side);
      view.setUint32(20, side);
      return bytes;
    };
    const image = (name: string): RunCodeImage => ({
      type: "image",
      mimeType: "image/png",
      attachmentId: name,
      name: `${name}.png`,
      sizeBytes: 24,
    });
    const sides = new Map<string, number>();
    const media = Layer.mergeAll(
      CodeModeSpills.layer,
      Layer.mock(CodeModeMedia.CodeModeMedia)({
        attachedPath: (ref) => `/attachments/${ref.name}`,
        attachedBytes: (ref) => Effect.succeed(png(sides.get(ref.attachmentId) ?? 28)),
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-result-images" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
    const shown = (built: {
      readonly callToolResult: { readonly content: ReadonlyArray<unknown> };
    }) => {
      const content = built.callToolResult.content as ReadonlyArray<{
        readonly type: string;
        readonly text?: string;
      }>;
      return {
        inline: content.filter((part) => part.type === "image").length,
        byPath: content[1]?.type === "text" ? content[1].text : undefined,
      };
    };
    return Effect.gen(function* () {
      // Claude: five full-size shots pass its token budget; the small one after still fits.
      const large = ["l1", "l2", "l3", "l4", "l5"];
      for (const name of large) sides.set(name, 2_000);
      const claude = yield* build(returned(undefined), "claude", {
        images: [...large, "small"].map(image),
      });
      assert.deepEqual(shown(claude), {
        inline: 5,
        byPath: "Images too large to show here; open each file:\n- /attachments/l5.png",
      });
      // Every provider shows at most eight inline.
      const nine = Array.from({ length: 9 }, (_, n) => image(`s${n}`));
      for (const provider of ["claude", "antigravity", "generic"] as const) {
        const built = yield* build(returned(undefined), provider, { images: nine });
        assert.strictEqual(shown(built).inline, 8, provider);
        assert.include(shown(built).byPath, "/attachments/s8.png", provider);
      }
    }).pipe(Effect.provide(media));
  });

  it.effect("a script that runs on answers with its header, and a detach with its calls", () =>
    Effect.gen(function* () {
      const launched = yield* buildAnsweredResult({ ok: true, execId, status: "queued" });
      assert.strictEqual(launched.envelope.text, "[queued · exec-result · background]");
      assert.deepEqual(launched.callToolResult.content, [
        { type: "text", text: "[queued · exec-result · background]" },
      ]);
      assert.deepEqual(launched.callToolResult._meta, {
        [RUN_CODE_META_KEY]: launched.encoded,
      });
      const unapproved = yield* buildAnsweredResult({
        ok: true,
        execId,
        status: "running",
        awaitingApproval: true,
      });
      assert.strictEqual(
        unapproved.envelope.text,
        [
          "[running · exec-result · background · waiting on approval]",
          "The script has not started: it is waiting for the user to approve it. Its result, or the decline, arrives as a new message.",
        ].join("\n"),
      );
      const detached = yield* buildAnsweredResult({
        ok: true,
        execId,
        detached: true,
        waitingOn: { server: "github", tool: "create_issue" },
        journal: {
          execId,
          rows: [{ seq: 1, op: "mcp.github.create_issue", outcome: "ok", ms: 0 }],
          text: "",
        },
      });
      assert.strictEqual(
        detached.envelope.text,
        [
          "[running · exec-result · detached · waiting on github.create_issue]",
          "The script runs on in the background. Its result arrives as a new message when it ends: end your turn now rather than waiting on it.",
          "Onicode calls so far (seq op outcome time):",
          "1 mcp.github.create_issue ok 0ms",
        ].join("\n"),
      );
    }),
  );

  it.effect("the header says how the process ended", () =>
    Effect.gen(function* () {
      const status = (error: OniError, durationMs = 0) =>
        build({ _tag: "Failed", error, durationMs }).pipe(
          Effect.map((built) => built.envelope.text?.split("\n")[0]),
        );
      assert.strictEqual(
        yield* status(
          oniError("internal", "exited", {
            reason: "worker_crashed",
            data: { exitCode: 3, signal: null, log: { text: "", cut: false } },
          }),
        ),
        "[exit 3 · 0.00 s · exec-result]",
      );
      assert.strictEqual(
        yield* status(
          oniError("internal", "killed", { data: { exitCode: null, signal: "SIGKILL" } }),
        ),
        "[SIGKILL · 0.00 s · exec-result]",
      );
      assert.strictEqual(
        yield* status(oniError("unavailable", "late", { reason: "exec_deadline" }), 60_000),
        "[timed out · 60.00 s · exec-result]",
      );
      assert.strictEqual(
        yield* status(oniError("unavailable", "stopped", { reason: "stopped" })),
        "[stopped · 0.00 s · exec-result]",
      );
      // A crash's log tail is in the log the text already shows.
      const crashed = yield* build({
        _tag: "Failed",
        error: oniError("internal", "exited", {
          reason: "worker_crashed",
          data: { exitCode: 3, signal: null, logTail: "x" },
        }),
        durationMs: 0,
      });
      assert.deepEqual(errorOf(crashed.envelope)?.data, { exitCode: 3, signal: null });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a refusal before the script ran reads as its header and error, no duration", () =>
    Effect.gen(function* () {
      const error = oniError("permission_denied", "declined", { reason: "declined" });
      const built = yield* build({ _tag: "Failed", error });
      assert.deepEqual(built.envelope, {
        ok: false,
        execId,
        text: "[error · exec-result]\nOniError permission_denied (declined): declined",
        error,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a long result is cut to head and tail, its whole written to a file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const log = Array.from({ length: 4_000 }, (_, n) => `line ${n}`).join("\n");
      const built = yield* build(returned(undefined, log));
      const text = built.envelope.text ?? "";
      assert.isTrue(built.cut);
      assert.isTrue(text.startsWith(`${HEADER}\nline 0\n`));
      assert.isTrue(text.endsWith("\nline 3999"));
      const note = /\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/.exec(text);
      assert.isNotNull(note);
      // Head and tail share the budget; the note line comes on top.
      assert.isAtMost(text.length - note![0].length, 24_000);
      assert.strictEqual(yield* fs.readFileString(note![3]!), `${HEADER}\n${log}`);

      // Antigravity keeps inline results up to 9 KiB (leaves JSON-escape margin under agy 1.5.29's
      // 10-12 KB spill threshold); an 8_500-byte payload stays inline without spilling.
      const inlinePayload = "a".repeat(8_500);
      const agyInline = yield* build(returned(inlinePayload), "antigravity");
      assert.isFalse(agyInline.cut);
      const agy = yield* build(returned(undefined, log), "antigravity");
      assert.isAtMost(new TextEncoder().encode(agy.envelope.text ?? "").byteLength, 9 * 1024);
      assert.isTrue(agy.cut);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a log the runner cut is cut once more around that cut, which names the log", () =>
    Effect.gen(function* () {
      const log = `${Array.from({ length: 10_000 }, (_, n) => `line ${n}`).join("\n")}\n`;
      const value = { count: 2 };
      const path = "/spills/exec-result.log";
      const runnerCut = (budget: number) =>
        cutLog({
          head: log.slice(0, 24_000),
          tail: log.slice(-48_000),
          total: log.length,
          lines: 10_000,
          budget,
          path,
        });
      const ranCut = (text: unknown): ExecResult => ({
        _tag: "Returned",
        outcome: {
          _tag: "Returned",
          value: text,
          log: { ...runnerCut(logBudget(JSON.stringify(text, null, 2).length)), path },
          exit: { code: 0, signal: null },
          durationMs: 1_250,
        },
      });
      const whole = `${HEADER}\n${log}${JSON.stringify(value, null, 2)}`;
      for (const [provider, maxBytes] of [
        ["antigravity", 9 * 1024],
        ["claude", 32 * 1024],
      ] as const) {
        const built = yield* build(ranCut(value), provider);
        const text = built.envelope.text ?? "";
        const notes = text.match(/\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/g);
        assert.lengthOf(notes ?? [], 1, provider);
        const note = /\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/.exec(text)!;
        assert.strictEqual(note[3], path);
        assert.isAtMost(new TextEncoder().encode(text).byteLength, maxBytes);
        assert.isTrue(text.startsWith(`${HEADER}\nline 0\n`));
        assert.isTrue(text.endsWith('\nline 9999\n{\n  "count": 2\n}'));
        // What is shown and what the line counts add up to the whole output.
        assert.strictEqual(text.length - note[0].length + Number(note[1]), whole.length);
        assert.isTrue(built.cut);
      }

      // A value too long to stay whole is in a file of its own, plus a raw value sidecar.
      const fs = yield* FileSystem.FileSystem;
      const long = { text: "y".repeat(12_000) };
      const agy = yield* build(ranCut(long), "antigravity");
      const text = agy.envelope.text ?? "";
      assert.lengthOf(text.match(/ cut; full output: /g) ?? [], 1);
      assert.isAtMost(new TextEncoder().encode(text).byteLength, 9 * 1024);
      const match = /cut; full output: ([^;\n]+); value: ([^\n]+)\n/.exec(text);
      assert.isNotNull(match);
      const full = match![1]!;
      const valueFile = match![2]!;
      assert.notStrictEqual(full, path);
      assert.isTrue(valueFile.endsWith(".value.json"));
      assert.include(yield* fs.readFileString(full), JSON.stringify(long, null, 2));
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(valueFile)), long);

      // String returns write a `.value.txt` sidecar with the raw string (no header line).
      const longStr = "s".repeat(12_000);
      const strResult = yield* build(returned(longStr), "antigravity");
      const strMatch = /cut; full output: ([^;\n]+); value: ([^\n]+)\n/.exec(
        strResult.envelope.text ?? "",
      );
      assert.isNotNull(strMatch);
      assert.isTrue(strMatch![2]!.endsWith(".value.txt"));
      assert.strictEqual(yield* fs.readFileString(strMatch![2]!), longStr);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "renders compile_error codeframe raw and deduplicates ShellError stderr against log",
    () =>
      Effect.gen(function* () {
        const compiled = yield* build({
          _tag: "Failed",
          error: oniError("invalid_arguments", "Expected `,` or `}`", {
            reason: "compile_error",
            tool: "run_code",
            data: { line: 2, column: 3, codeframe: "script.ts:2:3\n2 |   baz: 1\n  |   ^" },
          }),
        });
        assert.include(compiled.envelope.text, "\nscript.ts:2:3\n2 |   baz: 1\n  |   ^");
        assert.notInclude(compiled.envelope.text, '"codeframe"');

        // Quiet ShellError: log is empty, so stderr appears in result text.
        const quietShell = yield* build({
          _tag: "Failed",
          durationMs: 25,
          error: oniError("internal", "Failed with exit code 1", {
            reason: "script_threw",
            tool: "run_code",
            data: {
              name: "ShellError",
              message: "Failed with exit code 1",
              stack: "ShellError: Failed with exit code 1\n    at <anonymous> (script.ts:1:1)",
              stderr: "fatal: not a git repository",
              log: { text: "", path: "/spills/1.log", cut: false },
            },
          }),
        });
        assert.include(quietShell.envelope.text, "stderr:\nfatal: not a git repository");

        // Non-quiet ShellError: stderr is already in log, so it is not duplicated.
        const loudShell = yield* build({
          _tag: "Failed",
          durationMs: 25,
          error: oniError("internal", "Failed with exit code 1", {
            reason: "script_threw",
            tool: "run_code",
            data: {
              name: "ShellError",
              message: "Failed with exit code 1",
              stack: "ShellError: Failed with exit code 1\n    at <anonymous> (script.ts:1:1)",
              stderr: "fatal: not a git repository",
              log: { text: "fatal: not a git repository\n", path: "/spills/2.log", cut: false },
            },
          }),
        });
        assert.notInclude(loudShell.envelope.text, "stderr:\nfatal: not a git repository");

        // Non-script_threw OniErrors (e.g. browser_closed) keep their stderr in data and text.
        const browserClosed = yield* build({
          _tag: "Failed",
          durationMs: 25,
          error: oniError("unavailable", "Browser worker exited.", {
            reason: "browser_closed",
            tool: "browser.page",
            data: { stderr: "chromium crash detail" },
          }),
        });
        assert.include(browserClosed.envelope.text, "chromium crash detail");
        assert.strictEqual(
          (browserClosed.envelope.error?.data as { stderr?: string } | undefined)?.stderr,
          "chromium crash detail",
        );
      }).pipe(Effect.provide(layer)),
  );
});

describe("cutText", () => {
  it("keeps whole lines at both ends and counts what it cut", () => {
    const text = ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(30)].join("\n");
    const cut = cutText(text, 70, 1_000, "/full.txt").text;
    assert.strictEqual(
      cut,
      `${"a".repeat(30)}\n… 63 characters (3 lines) cut; full output: /full.txt\n${"d".repeat(30)}`,
    );
  });

  it("never cuts an emoji in half where no line break is near", () => {
    const text = "😀".repeat(100);
    assert.isTrue(cutText(text, 71, 1_000, "/full.txt").text.isWellFormed());
    const log = cutLog({ head: text, tail: text, total: 200, lines: 0, budget: 71, path: "/l" });
    assert.isTrue(log.text.isWellFormed());
  });

  it("terminates immediately when marker overhead exceeds maxBytes", () => {
    const text = "x".repeat(5_000);
    const longPath = `/very/long/${"nested/".repeat(20)}output.txt`;
    const cut = cutText(text, 400, 100, longPath, undefined, `${longPath}.value.json`);
    assert.include(cut.text, longPath);
  });
});
