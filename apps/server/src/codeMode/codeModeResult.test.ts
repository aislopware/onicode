import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ExecId, oniError, type OniError, type RunCodeEnvelope } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import { buildRunCodeResult, cutText, type ExecResult } from "./codeModeResult.ts";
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

const build = (result: ExecResult, provider: CodeModeProvider = "claude") =>
  buildRunCodeResult({ threadId: testThreadId, execId, provider, result, images: [] });

const errorOf = (envelope: RunCodeEnvelope) => (envelope.ok ? undefined : envelope.error);

describe("buildRunCodeResult", () => {
  it.effect("a returned script reads as its status, its log, then its value", () =>
    Effect.gen(function* () {
      const object = yield* build(returned({ count: 2 }, "fetching\ndone\n"));
      assert.strictEqual(object.envelope.text, '[ok · 1.25 s]\nfetching\ndone\n{\n  "count": 2\n}');
      assert.isFalse(object.cut);
      // A string is shown as it is; nothing returned shows nothing.
      assert.strictEqual((yield* build(returned("plain"))).envelope.text, "[ok · 1.25 s]\nplain");
      assert.strictEqual(
        (yield* build(returned(undefined, "only\n"))).envelope.text,
        "[ok · 1.25 s]\nonly",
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
        "[error · 0.04 s]\nstep 1\nError: boom\n    at script.ts:3:9",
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

  it.effect("the status line says how the process ended", () =>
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
        "[exit 3 · 0.00 s]",
      );
      assert.strictEqual(
        yield* status(
          oniError("internal", "killed", { data: { exitCode: null, signal: "SIGKILL" } }),
        ),
        "[SIGKILL · 0.00 s]",
      );
      assert.strictEqual(
        yield* status(oniError("unavailable", "late", { reason: "exec_deadline" }), 60_000),
        "[timed out · 60.00 s]",
      );
      assert.strictEqual(
        yield* status(oniError("unavailable", "stopped", { reason: "stopped" })),
        "[stopped · 0.00 s]",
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

  it.effect("a refusal before the script ran has no text", () =>
    Effect.gen(function* () {
      const error = oniError("permission_denied", "declined", { reason: "declined" });
      const built = yield* build({ _tag: "Failed", error });
      assert.deepEqual(built.envelope, { ok: false, execId, error });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a long result is cut to head and tail, its whole written to a file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const log = Array.from({ length: 4_000 }, (_, n) => `line ${n}`).join("\n");
      const built = yield* build(returned(undefined, log));
      const text = built.envelope.text ?? "";
      assert.isTrue(built.cut);
      assert.isTrue(text.startsWith("[ok · 1.25 s]\nline 0\n"));
      assert.isTrue(text.endsWith("\nline 3999"));
      const note = /\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/.exec(text);
      assert.isNotNull(note);
      // Head and tail share the budget; the note line comes on top.
      assert.isAtMost(text.length - note![0].length, 24_000);
      assert.strictEqual(yield* fs.readFileString(note![3]!), `[ok · 1.25 s]\n${log}`);

      // Antigravity reads at most 8 KiB.
      const agy = yield* build(returned(undefined, log), "antigravity");
      assert.isAtMost(new TextEncoder().encode(agy.envelope.text ?? "").byteLength, 8 * 1024);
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
      const whole = `[ok · 1.25 s]\n${log}${JSON.stringify(value, null, 2)}`;
      for (const [provider, maxBytes] of [
        ["antigravity", 8 * 1024],
        ["claude", 32 * 1024],
      ] as const) {
        const built = yield* build(ranCut(value), provider);
        const text = built.envelope.text ?? "";
        const notes = text.match(/\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/g);
        assert.lengthOf(notes ?? [], 1, provider);
        const note = /\n… (\d+) characters \((\d+) lines\) cut; full output: (.+)\n/.exec(text)!;
        assert.strictEqual(note[3], path);
        assert.isAtMost(new TextEncoder().encode(text).byteLength, maxBytes);
        assert.isTrue(text.startsWith("[ok · 1.25 s]\nline 0\n"));
        assert.isTrue(text.endsWith('\nline 9999\n{\n  "count": 2\n}'));
        // What is shown and what the line counts add up to the whole output.
        assert.strictEqual(text.length - note[0].length + Number(note[1]), whole.length);
        assert.isTrue(built.cut);
      }

      // A value too long to stay whole is in a file of its own, which the one line names.
      const fs = yield* FileSystem.FileSystem;
      const long = { text: "y".repeat(9_000) };
      const agy = yield* build(ranCut(long), "antigravity");
      const text = agy.envelope.text ?? "";
      assert.lengthOf(text.match(/ cut; full output: /g) ?? [], 1);
      assert.isAtMost(new TextEncoder().encode(text).byteLength, 8 * 1024);
      const full = /cut; full output: (.+)\n/.exec(text)![1]!;
      assert.notStrictEqual(full, path);
      assert.include(yield* fs.readFileString(full), JSON.stringify(long, null, 2));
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
});
