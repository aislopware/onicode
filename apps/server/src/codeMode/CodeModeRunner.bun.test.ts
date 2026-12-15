// oxlint-disable effecttsgo/node-builtin-import -- a local npm registry, IPC disconnect test, and a socket a grandchild holds.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ExecId, type OniError, oniError, ThreadId } from "@onicode/contracts";
import { childProcessEnv } from "@onicode/shared/childProcessEnv";
import { cliArchiveTarCommand } from "@onicode/shared/cliRelease";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { devBunBinary } from "./bunBinary.ts";
import { codeModeThreadDirs, MCP_TOOLS_FILE } from "./codeModePaths.ts";
import { makeCodeModePreload } from "./codeModePreload.ts";
import { isCodeModeProcess } from "./codeModeProcesses.ts";
import * as CodeModeRunner from "./CodeModeRunner.ts";
import type { GateMessage, GateReply } from "./CodeModeRunner.ts";
import { spillTombstone } from "./CodeModeSpills.ts";

const platform = HostProcess.Platform.defaultValue();
const bunPath = devBunBinary(platform, HostProcess.Architecture.defaultValue());

const layer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-runner-bun" }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("the dev Bun is used; nothing is downloaded")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

type Gate = (message: GateMessage) => Effect.Effect<GateReply, OniError>;
const json = (value: unknown): GateReply => ({ _tag: "Json", value });
const echoGate: Gate = (message) => Effect.succeed(json({ op: message.op, args: message.args }));

/** One script run against the dev `bun` package, in `cwd` (a fresh folder by default). */
const run = Effect.fn("test.runBun")(function* (
  source: string,
  options: {
    readonly gate?: Gate;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    /** Milliseconds from now. */
    readonly endAt?: number;
    readonly threadId?: ThreadId;
  } = {},
) {
  if (bunPath === undefined) return yield* Effect.die("the bun devDependency is not installed");
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* CodeModeRunner.makeProcessRunner({
    bun: { executable: Effect.succeed(bunPath) },
  });
  const cwd =
    options.cwd ??
    (yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-run-" }).pipe(Effect.orDie));
  const now = yield* Clock.currentTimeMillis;
  return yield* runner
    .run({
      execId: ExecId.make(`exec-bun-${NodeCrypto.randomUUID()}`),
      threadId: options.threadId ?? ThreadId.make("thread-bun"),
      source,
      cwd,
      env: options.env ?? childProcessEnv(process.env),
      endAt: now + (options.endAt ?? 120_000),
      gate: options.gate ?? echoGate,
    })
    .pipe(Effect.scoped);
});

const failure = <A, R>(effect: Effect.Effect<A, OniError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => ({
      ...error,
      message: error.message,
      data: error.data as Readonly<Record<string, unknown>>,
    })),
  );

it.layer(layer, { excludeTestServices: true })("CodeModeRunner with real Bun", (it) => {
  it.effect("answers calls over IPC with JSON and with bytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-bun-listed");
      const docs = codeModeThreadDirs(config.stateDir, threadId).mcpDocs;
      yield* fs.makeDirectory(docs, { recursive: true }).pipe(Effect.orDie);
      yield* fs
        .writeFileString(path.join(docs, MCP_TOOLS_FILE), JSON.stringify({ t: ["echo", "bytes"] }))
        .pipe(Effect.orDie);
      const outcome = yield* run(
        `
        const echoed = await mcp.t.echo({ a: 1 });
        const bytes = await mcp.t.bytes();
        const fromModule = (await import("onicode")).mcp === mcp;
        const execs = [await oni.exec.status("exec-1"), await oni.exec.status({ execId: "exec-1" })];
        const hidden = [typeof oni.secrets?.request, typeof oni.messages];
        const listed = [Object.keys(mcp), Object.keys(mcp.t), typeof process.env.ONICODE_MCP_TOOLS];
        return { echoed, bytes: [...bytes], isBytes: bytes instanceof Uint8Array, fromModule, execs, hidden, listed };
        `,
        {
          threadId,
          gate: (message) =>
            message.op === "mcp.t.bytes"
              ? Effect.succeed({ _tag: "Bytes", value: new Uint8Array([1, 2, 255]) })
              : echoGate(message),
        },
      );
      assert.deepEqual(outcome.value, {
        echoed: { op: "mcp.t.echo", args: { a: 1 } },
        bytes: [1, 2, 255],
        isBytes: true,
        fromModule: true,
        // An exec op takes the id or, like every other op, one input object.
        execs: [
          { op: "oni.exec.status", args: { execId: "exec-1" } },
          { op: "oni.exec.status", args: { execId: "exec-1" } },
        ],
        // Direct-only ops, such as request_secret's, are not on `oni`.
        hidden: ["undefined", "undefined"],
        // The thread's listed tools; the variable naming their file stays out of the script's env.
        listed: [["t"], ["echo", "bytes"], "undefined"],
      });
      assert.deepEqual(outcome.exit, { code: 0, signal: null });
    }),
  );

  it.effect("an aborted call interrupts its gate fiber", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const outcome = yield* run(
        `
        const controller = new AbortController();
        const pending = mcp.t.hang({}, { signal: controller.signal });
        await mcp.t.started();
        controller.abort();
        try { await pending; return "settled"; } catch (error) { return error.name; }
        `,
        {
          gate: (message) =>
            message.op === "mcp.t.hang"
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                )
              : Deferred.await(started).pipe(Effect.as(json(null))),
        },
      );
      assert.strictEqual(outcome.value, "AbortError");
      yield* Deferred.await(interrupted);
    }),
  );

  it.effect("returns a top-level return or the trailing expression", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const returned = yield* run("if (true) return 5;\n1");
      assert.strictEqual(returned.value, 5);
      const printed = yield* run('console.log("hi");\nconst n: number = 1;\n({ n: n + 1 })');
      assert.deepEqual(printed.value, { n: 2 });
      assert.strictEqual(printed.log.text, "hi\n");
      // A log the result shows whole, or an empty one, leaves no file behind.
      assert.isFalse(yield* fs.exists(returned.log.path));
      assert.isFalse(yield* fs.exists(printed.log.path));
      assert.isUndefined(returned.cut);
      // Work still holding the process when the top level settles is ended, and says so.
      const held = yield* run('setInterval(() => {}, 1_000);\n"ok"');
      assert.deepEqual([held.value, held.cut], ["ok", true]);
    }),
  );

  it.effect(
    "a call's arguments or a return value past the message cap is refused in the script",
    () =>
      Effect.gen(function* () {
        const error = yield* failure(
          run(
            `
          const big = "x".repeat(13 * 1024 * 1024);
          let code;
          try { await mcp.t.echo({ big }); } catch (e) { code = e.code; }
          console.log("call:", code);
          return big;
          `,
          ),
        );
        assert.include(error, { code: "result_too_large", tool: "run_code" });
        assert.include(
          String((error.data.log as { readonly text: string }).text),
          "call: result_too_large",
        );
      }),
  );

  it.effect(
    "refuses call arguments whose escaped JSON length exceeds the message cap while allowing unescaped payloads of equal length",
    () =>
      Effect.gen(function* () {
        const outcome = yield* run(
          `
          const controlChunk = "\\u0000".repeat(10);
          const escapedArray = Array.from({ length: 220_000 }, () => controlChunk);
          let arrayCode;
          try { await mcp.t.sink(escapedArray); } catch (e) { arrayCode = e.code; }

          const escapedKeys: Record<string, number> = {};
          const keyPrefix = "\\u0000".repeat(12);
          for (let i = 0; i < 160_000; i++) escapedKeys[keyPrefix + i] = 1;
          let keysCode;
          try { await mcp.t.sink(escapedKeys); } catch (e) { keysCode = e.code; }

          const plainChunk = "a".repeat(10);
          const plainArray = Array.from({ length: 220_000 }, () => plainChunk);
          const plainResult = await mcp.t.sink(plainArray);
          return { arrayCode, keysCode, plainResult };
          `,
          {
            gate: () => Effect.succeed(json("ok")),
          },
        );
        assert.deepEqual(outcome.value, {
          arrayCode: "result_too_large",
          keysCode: "result_too_large",
          plainResult: "ok",
        });
      }),
  );

  it.effect("preserves JSON argument validation and normalization without double encoding", () =>
    Effect.gen(function* () {
      const outcome = yield* run(
        `
        const shared = { x: 1 };
        const dag = await mcp.t.echo({ a: shared, b: shared, drop: undefined, fn: () => {}, num: NaN, inf: Infinity, arr: [1, undefined, NaN] });
        const fromToJson = await mcp.t.echo({ toJSON() { return { ok: true }; } });
        const fromEmpty = await mcp.t.echo();
        const fromFn = await mcp.t.echo(() => {});
        const fromNull = await mcp.t.echo(null);
        let bigIntCode, circularCode;
        try { await mcp.t.echo({ n: 1n }); } catch (e) { bigIntCode = [e.code, e.reason]; }
        const loop: Record<string, unknown> = {};
        loop.self = loop;
        try { await mcp.t.echo(loop); } catch (e) { circularCode = [e.code, e.reason]; }
        return { dag: dag.args, fromToJson: fromToJson.args, fromEmpty: fromEmpty.args, fromFn: fromFn.args, fromNull: fromNull.args, bigIntCode, circularCode };
        `,
      );
      assert.deepEqual(outcome.value, {
        dag: { a: { x: 1 }, b: { x: 1 }, num: null, inf: null, arr: [1, null, null] },
        fromToJson: { ok: true },
        fromEmpty: {},
        fromFn: {},
        fromNull: null,
        bigIntCode: ["invalid_arguments", "decode_failed"],
        circularCode: ["invalid_arguments", "decode_failed"],
      });
    }),
  );

  it.effect("runs in the checkout, importing its own files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-checkout-" });
      yield* fs.makeDirectory(path.join(cwd, "src"));
      yield* fs.writeFileString(
        path.join(cwd, "src", "math.ts"),
        "export const double = (n: number): number => n * 2;\n",
      );
      const outcome = yield* run(
        'import { double } from "./src/math.ts";\n({ value: double(21), cwd: process.cwd() })',
        { cwd },
      );
      assert.deepEqual(outcome.value, { value: 42, cwd: yield* fs.realPath(cwd) });
      // A checkout path with spaces and parentheses still maps to script.ts.
      const spaced = path.join(cwd, "My Project (v2)");
      yield* fs.makeDirectory(spaced);
      const thrown = yield* failure(run("const a = 1;\nthrow new Error('boom');", { cwd: spaced }));
      assert.include(String(thrown.data.stack), "script.ts:2:");
      assert.notInclude(String(thrown.data.stack), "My Project");
      // A checkout that is gone is named, not reported as a missing runtime.
      const gone = yield* failure(run("1", { cwd: path.join(cwd, "removed") }));
      assert.deepInclude(gone, { code: "not_found" });
      assert.include(gone.message, "removed");
    }),
  );

  it.effect("sees the environment it is given, with colour off", () =>
    Effect.gen(function* () {
      const env = {
        ...childProcessEnv({ ...process.env, ONICODE_AUTH_TOKEN: "secret" }),
        [AGENT_THREAD_ENV]: "thread-bun",
      };
      const outcome = yield* run(
        "[process.env.ONICODE_AUTH_TOKEN ?? null, process.env.ONICODE_THREAD_ID, process.env.NO_COLOR]",
        { env },
      );
      assert.deepEqual(outcome.value, [null, "thread-bun", "1"]);
    }),
  );

  it.effect("a throw is script_threw at the script's line, its stack in script.ts", () =>
    Effect.gen(function* () {
      const error = yield* failure(
        run(
          'import { join } from "node:path";\nconst a = join("a");\nthrow new Error("boom " + a);',
        ),
      );
      assert.strictEqual(error.reason, "script_threw");
      assert.strictEqual(error.message, "boom a");
      assert.include(error.data, { line: 3 });
      assert.include(String(error.data.stack), "script.ts:3:");
      assert.notInclude(String(error.data.stack), "[stdin]");
      // An import that does not resolve is the script's error too.
      const missing = yield* failure(run('import { x } from "./missing.ts";\nx'));
      assert.include(missing, { code: "internal", reason: "script_threw" });
      assert.include(missing.message, "Cannot find module './missing.ts'");
      // The script's own OniError with data JSON cannot carry still ends the run.
      const own = yield* failure(
        run(
          'const data = { n: 1 };\ndata.self = data;\nthrow new OniError({ code: "conflict", message: "taken", data });',
          {
            endAt: 20_000,
          },
        ),
      );
      assert.include(own, { code: "conflict" });
    }),
  );

  it.effect(
    "diagnoses JSON.parse, Response.json, ShellError, AggregateError, and namespace typos inside Bun",
    () =>
      Effect.gen(function* () {
        const truncated = yield* failure(run('JSON.parse(\'{"a":[{"b":"cut off\')'));
        assert.strictEqual(truncated.reason, "script_threw");
        assert.include(truncated.message, "unterminated string");
        assert.include(truncated.message, "at line 1, col");
        assert.strictEqual(truncated.data.diagnosis, "truncated");

        const htmlResp = yield* failure(
          run(
            'const r = new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }); await r.json();',
          ),
        );
        assert.include(htmlResp.message, "HTTP 404");
        assert.include(htmlResp.message, "HTML/XML");
        assert.strictEqual(htmlResp.data.diagnosis, "html");

        const shellErr = yield* failure(
          run('await Bun.$`sh -c "echo bad-err >&2; exit 2"`.quiet();'),
        );
        assert.strictEqual(shellErr.reason, "script_threw");
        assert.include(String(shellErr.data.stderr ?? ""), "bad-err");

        const aggErr = yield* failure(
          run(
            'await Promise.any([Promise.reject(new Error("first")), Promise.reject(new TypeError("second"))]);',
          ),
        );
        assert.include(String(aggErr.data.stack ?? ""), "[0] Error: first");
        assert.include(String(aggErr.data.stack ?? ""), "[1] TypeError: second");

        const typoErr = yield* failure(
          run("await (oni.pullRequests as unknown as { rd: () => Promise<void> }).rd();"),
        );
        assert.include(String(typoErr.data.stack ?? ""), "oni.pullRequests has:");
      }),
  );

  it.effect("an OniError from a call keeps its fields and its stack at the call's line", () =>
    Effect.gen(function* () {
      const error = yield* failure(
        run("const a = 1;\nawait mcp.t.missing();", {
          gate: () =>
            Effect.fail(oniError("not_found", "no such tool", { reason: "tool_not_found" })),
        }),
      );
      assert.include(error, { code: "not_found", reason: "tool_not_found" });
      assert.include(String(error.data.stack), "script.ts:2:");
      assert.notInclude(String(error.data.stack), "[stdin]");
    }),
  );

  it.effect("a syntax error is compile_error, before Bun starts", () =>
    Effect.gen(function* () {
      const error = yield* failure(run("const ok = 1;\nconst x = ;"));
      assert.include(error, { code: "invalid_arguments", reason: "compile_error" });
      assert.include(error.data, { line: 2 });
    }),
  );

  it.effect("a nonzero exit the script chose is its error; a crash is worker_crashed", () =>
    Effect.gen(function* () {
      const error = yield* failure(run('console.log("bye");\nprocess.exit(3);'));
      assert.include(error, { code: "internal", reason: "script_exited" });
      assert.include(error.message, "process.exit(3)");
      assert.include(error.data, { exitCode: 3, signal: null });
      assert.include(String(error.data.logTail), "bye");
      // A returned value keeps its value, but not an ok, when the script set a nonzero exit code.
      const returned = yield* failure(run("process.exitCode = 3;\n5"));
      assert.include(returned, { code: "internal", reason: "script_exited" });
      assert.include(returned.data, { exitCode: 3, value: 5 });
      const lingering = yield* failure(
        run("process.exitCode = 4;\nsetInterval(() => {}, 1_000);\n6"),
      );
      assert.include(lingering.data, { exitCode: 4, value: 6 });
      const crashed = yield* failure(run('process.kill(process.pid, "SIGKILL");'));
      assert.include(crashed, { reason: "worker_crashed" });
      // Windows has no signals: a killed process reports exit code 1.
      assert.include(
        crashed.data,
        platform === "win32" ? { exitCode: 1, signal: null } : { signal: "SIGKILL" },
      );
      const clean = yield* run("process.exit(0);");
      assert.isUndefined(clean.value);
    }),
  );

  it.effect("a promise nothing will settle is a deadlock, not a hang", () =>
    Effect.gen(function* () {
      const error = yield* failure(run("await new Promise(() => {});"));
      assert.include(error, { code: "unavailable", reason: "deadlock" });
    }),
  );

  it.effect("the deadline ends the run with exec_deadline", () =>
    Effect.gen(function* () {
      const error = yield* failure(
        run("await new Promise((resolve) => setTimeout(resolve, 60_000));", {
          endAt: 1_000,
        }),
      );
      assert.include(error, { code: "unavailable", reason: "exec_deadline" });
    }),
  );

  it.effect("Stop ends what the script started, too", () =>
    Effect.gen(function* () {
      const connections = yield* Queue.unbounded<NodeNet.Socket>();
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const listening = NodeNet.createServer((socket) => {
            socket.on("error", () => undefined);
            Queue.offerUnsafe(connections, socket);
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) => Effect.sync(() => listening.close()),
      );
      const port = (server.address() as NodeNet.AddressInfo).port;
      // The holder ends itself after a minute, so a regression cannot leave it behind for good.
      const holder = `require("node:net").connect(${port}, "127.0.0.1"); setTimeout(() => {}, 60_000);`;
      const scripts = [
        `
        Bun.spawn([process.execPath, "-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "ignore", "ignore"] });
        await new Promise((resolve) => setTimeout(resolve, 600_000));
        `,
        // Blocked in spawnSync, Bun cannot stop, and its detached child is outside its group.
        `
        import { spawn, spawnSync } from "node:child_process";
        spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { detached: true, stdio: "ignore" });
        spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
        `,
      ];
      for (const script of scripts) {
        const fiber = yield* run(script).pipe(Effect.forkChild);
        const socket = yield* Queue.take(connections);
        const closed = yield* Deferred.make<void>();
        socket.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        if (socket.destroyed) yield* Deferred.succeed(closed, undefined);
        yield* Fiber.interrupt(fiber);
        yield* Deferred.await(closed);
      }
    }),
  );

  it.effect("a script that returned is answered though its process will not die", () =>
    Effect.gen(function* () {
      // On Windows taskkill can fail; here a Windows host whose taskkill is missing stands in.
      // The deadline falls while the runner waits out the process: the returned value stands.
      const outcome = yield* run(
        `
        setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8_000), 200);
        "held"
        `,
        { endAt: 1_500 },
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      assert.strictEqual(outcome.value, "held");
      // Answered before the process exited: the exit is unknown. A real Windows taskkill works,
      // and its exit code 1 is the runner's kill, not the script's.
      assert.deepEqual(
        outcome.exit,
        platform === "win32" ? { code: 1, signal: null } : { code: null, signal: null },
      );
    }),
  );

  it.effect("a long log is cut to head and tail, its whole kept within the spill quota", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-bun-quota");
      // An older spill that alone fills the thread's quota (64 MiB), sparse so it costs no disk.
      const spills = codeModeThreadDirs(config.stateDir, threadId).spills;
      const older = path.join(spills, "0000000001-exec-old.json");
      const olderBytes = 65 * 1024 * 1024;
      yield* fs.makeDirectory(spills, { recursive: true });
      yield* fs.writeFileString(older, "");
      yield* fs.truncate(older, olderBytes);
      yield* fs.utimes(older, 0, 0);
      const outcome = yield* run(
        `
        for (let i = 0; i < 5000; i++) console.log("line " + String(i).padStart(5, "0"));
        console.error("to stderr");
        process.stdout.write("y".repeat(1_000_000) + "\\nlast write\\n");
        "done"
      `,
        { threadId },
      );
      assert.strictEqual(outcome.value, "done");
      assert.isTrue(outcome.log.cut);
      assert.isAtMost(
        outcome.log.text.length,
        CodeModeRunner.RESULT_TEXT_CHARS + outcome.log.path.length + 100,
      );
      assert.include(outcome.log.text, "line 00000");
      assert.match(outcome.log.text, /… \d+ characters \(\d+ lines\) cut; full output: /);
      assert.include(outcome.log.text, outcome.log.path);
      assert.isTrue(outcome.log.path.endsWith(".log"));
      const whole = yield* fs.readFileString(outcome.log.path);
      assert.include(whole, "line 02500\n");
      assert.include(whole, "line 04999\n");
      assert.include(whole, "to stderr\n");
      assert.include(whole, "last write\n");
      // Closing the log enforced the quota: the oldest spill gave way.
      assert.strictEqual(yield* fs.readFileString(older), spillTombstone(olderBytes));
    }),
  );

  it.effect("another build's runtime stays while in use and goes once idle a day", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const root = path.join(config.stateDir, "code-mode-runtime");
      const inUse = path.join(root, "other-build-in-use");
      const idle = path.join(root, "other-build-idle");
      yield* fs.makeDirectory(inUse, { recursive: true });
      yield* fs.makeDirectory(idle, { recursive: true });
      const dayAgo = ((yield* Clock.currentTimeMillis) - 25 * 60 * 60 * 1000) / 1000;
      yield* fs.utimes(idle, dayAgo, dayAgo);
      yield* run("1");
      assert.isTrue(yield* fs.exists(inUse));
      assert.isFalse(yield* fs.exists(idle));
      // A run marks this build's own runtime as in use.
      const own = (yield* fs.readDirectory(root)).filter(
        (name) => name !== "other-build-in-use" && !name.includes(".staging-"),
      );
      assert.lengthOf(own, 1);
      const ownDir = path.join(root, own[0]!);
      yield* fs.utimes(ownDir, dayAgo, dayAgo);
      yield* run("1");
      const touched = yield* fs.stat(ownDir);
      assert.isAbove(Option.getOrThrow(touched.mtime).getTime(), (dayAgo + 60 * 60) * 1000);
    }),
  );

  it.effect("the log file stops at its cap and says so", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const outcome = yield* run(`process.stdout.write("z".repeat(17 * 1024 * 1024)); "done"`);
      assert.strictEqual(outcome.value, "done");
      const whole = yield* fs.readFileString(outcome.log.path);
      assert.isBelow(whole.length, 16 * 1024 * 1024 + 200);
      assert.match(whole, /stops at 16 MiB; later output is not saved\.\n$/);
    }),
  );

  it.effect("each surface's handles reach the gate", () =>
    Effect.gen(function* () {
      const ops: Array<string> = [];
      yield* run(
        `
        await browser.page().title();
        await device.screen().getByRole("button", { name: "Save" }).click();
        await computer.app("Calculator").press("Meta+S");
        `,
        {
          gate: (message) =>
            Effect.sync(() => {
              ops.push(message.op);
              return json(null);
            }),
        },
      );
      assert.deepEqual(ops, ["browser.page.title", "device.locator.click", "computer.app.press"]);
    }),
  );

  it.effect("installs a missing package from the registry it is pointed at", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-registry-" });
      const source = path.join(root, "source");
      yield* fs.makeDirectory(path.join(source, "package"), { recursive: true });
      yield* fs.writeFileString(
        path.join(source, "package", "package.json"),
        JSON.stringify({ name: "oni-fixture-pkg", version: "1.0.0", main: "index.js" }),
      );
      yield* fs.writeFileString(
        path.join(source, "package", "index.js"),
        "exports.twice = (n) => n * 2;\n",
      );
      const tarballPath = path.join(root, "oni-fixture-pkg-1.0.0.tgz");
      const tar = yield* spawner.spawn(
        ChildProcess.make(
          cliArchiveTarCommand(platform, process.env),
          ["-czf", tarballPath, "-C", source, "package"],
          { shell: false },
        ),
      );
      assert.strictEqual(yield* tar.exitCode, 0);
      const tarball = yield* fs.readFile(tarballPath);
      const digest = NodeCrypto.createHash("sha512").update(tarball).digest("base64");
      const integrity = `sha512-${digest}`;
      const requests: Array<string> = [];
      const registry = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const server = NodeHttp.createServer((request, response) => {
            const url = request.url ?? "";
            requests.push(url);
            const base = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
            if (url === "/oni-fixture-pkg") {
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify({
                  name: "oni-fixture-pkg",
                  "dist-tags": { latest: "1.0.0" },
                  versions: {
                    "1.0.0": {
                      name: "oni-fixture-pkg",
                      version: "1.0.0",
                      main: "index.js",
                      dist: {
                        tarball: `${base}/oni-fixture-pkg/-/oni-fixture-pkg-1.0.0.tgz`,
                        integrity,
                      },
                    },
                  },
                }),
              );
              return;
            }
            if (url.endsWith(".tgz")) {
              response.end(tarball);
              return;
            }
            response.statusCode = 404;
            response.end("{}");
          });
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      const port = (registry.address() as NodeNet.AddressInfo).port;
      const outcome = yield* run('import { twice } from "oni-fixture-pkg";\ntwice(21)', {
        env: {
          ...childProcessEnv(process.env),
          BUN_CONFIG_REGISTRY: `http://127.0.0.1:${port}/`,
          BUN_INSTALL_CACHE_DIR: path.join(root, "cache"),
        },
      });
      assert.strictEqual(outcome.value, 42);
      assert.include(requests, "/oni-fixture-pkg");
    }),
  );

  it.effect("tracks the live Bun pid via isCodeModeProcess only while the script runs", () =>
    Effect.gen(function* () {
      let observedPid: number | undefined;
      let activeDuringRun = false;
      const outcome = yield* run(
        "await oni.memory.read({ names: [String(process.pid)] }); return process.pid;",
        {
          gate: (message) =>
            Effect.sync(() => {
              const pid = Number(
                (message.args as { readonly names: ReadonlyArray<string> }).names[0],
              );
              observedPid = pid;
              activeDuringRun = isCodeModeProcess(pid);
              return json({ notes: [], missing: [] });
            }),
        },
      );
      assert.strictEqual(outcome.value, observedPid);
      assert.isNumber(observedPid);
      assert.isTrue(activeDuringRun);
      assert.isFalse(isCodeModeProcess(observedPid!));
    }),
  );

  it.effect(
    "prints a gate reply note to stderr at most once per op per script while keeping primitive return values pure and wiring .$raw / $resources.read",
    () =>
      Effect.gen(function* () {
        const outcome = yield* run(
          `
          const first = await mcp.t.echo({ n: 1 });
          const second = await mcp.t.echo({ n: 2 });
          const other = await mcp.t.other({ n: 3 });
          const raw = await mcp.t.echo.$raw({ n: 4 });
          const resStr = await mcp.t.$resources.read("doc://a");
          const resObj = await mcp.t.$resources.read({ uri: "doc://b" });
          return { first, second, other, raw, resStr, resObj };
          `,
          {
            gate: (message) => {
              if (message.op === "mcp.t.echo") {
                return Effect.succeed({
                  _tag: "Json" as const,
                  value: "plain-string",
                  note: "mcp.t.echo: also returned 1 image; use mcp.t.echo.$raw(args)",
                });
              }
              if (message.op === "mcp.t.other") {
                return Effect.succeed({
                  _tag: "Json" as const,
                  value: 42,
                  note: "mcp.t.other: also returned 1 link; use mcp.t.other.$raw(args)",
                });
              }
              return echoGate(message);
            },
          },
        );
        assert.deepEqual(outcome.value, {
          first: "plain-string",
          second: "plain-string",
          other: 42,
          raw: { op: "mcp.t.$raw.echo", args: { n: 4 } },
          resStr: { op: "mcp.t.$resources.read", args: { uri: "doc://a" } },
          resObj: { op: "mcp.t.$resources.read", args: { uri: "doc://b" } },
        });
        const echoNotes = outcome.log.text
          .split("\n")
          .filter((line) => line.includes("mcp.t.echo: also returned 1 image"));
        const otherNotes = outcome.log.text
          .split("\n")
          .filter((line) => line.includes("mcp.t.other: also returned 1 link"));
        assert.lengthOf(echoNotes, 1);
        assert.lengthOf(otherNotes, 1);

        // Primitive top-level return value stays completely uncorrupted by stderr note.
        const primitive = yield* run("return await mcp.t.echo({});", {
          gate: () =>
            Effect.succeed({
              _tag: "Json" as const,
              value: 123,
              note: "mcp.t.echo: also returned 2 images; use mcp.t.echo.$raw(args)",
            }),
        });
        assert.strictEqual(primitive.value, 123);
        assert.strictEqual(
          primitive.log.text,
          "mcp.t.echo: also returned 2 images; use mcp.t.echo.$raw(args)\n",
        );
      }),
  );

  it.effect(
    "deduplicates dropped-block notes per op without suppressing later resource_link fallback notes, dedupes identical fallback notes, and caps distinct fallback notes per op",
    () =>
      Effect.gen(function* () {
        const outcome = yield* run(
          `
          await mcp.t.query({ step: "dropped-1" });
          await mcp.t.query({ step: "dropped-2" });
          await mcp.t.query({ step: "fallback-a" });
          await mcp.t.query({ step: "fallback-a" });
          await mcp.t.query({ step: "fallback-b" });
          for (let i = 1; i <= 10; i += 1) {
            await mcp.t.capped({ idx: i });
          }
          return "ok";
          `,
          {
            gate: (message) => {
              const args = message.args as { readonly step?: string; readonly idx?: number };
              if (message.op === "mcp.t.query") {
                if (args.step === "dropped-1" || args.step === "dropped-2") {
                  return Effect.succeed({
                    _tag: "Json" as const,
                    value: "preview",
                    note: "mcp.t.query: also returned 1 image; use mcp.t.query.$raw(args)",
                  });
                }
                if (args.step === "fallback-a") {
                  return Effect.succeed({
                    _tag: "Json" as const,
                    value: "preview-a",
                    note: 'mcp.t.query: could not auto-follow resource_link "doc://a" (timeout); read it with mcp.t.$resources.read({ uri: "doc://a" })',
                  });
                }
                if (args.step === "fallback-b") {
                  return Effect.succeed({
                    _tag: "Json" as const,
                    value: "preview-b",
                    note: 'mcp.t.query: could not auto-follow resource_link "doc://b" (read_failed); read it with mcp.t.$resources.read({ uri: "doc://b" })',
                  });
                }
              }
              if (message.op === "mcp.t.capped") {
                const uri = `doc://cap/${args.idx}`;
                return Effect.succeed({
                  _tag: "Json" as const,
                  value: "preview",
                  note: `mcp.t.capped: could not auto-follow resource_link ${JSON.stringify(uri)} (read_failed); read it with mcp.t.$resources.read({ uri: ${JSON.stringify(uri)} })`,
                });
              }
              return echoGate(message);
            },
          },
        );
        assert.strictEqual(outcome.value, "ok");
        const lines = outcome.log.text.split("\n").filter((line) => line.length > 0);
        // Call 1's dropped-image note prints once (call 2 deduped) and does NOT suppress fallback-a or fallback-b.
        assert.lengthOf(
          lines.filter((line) => line.includes("mcp.t.query: also returned 1 image")),
          1,
        );
        assert.lengthOf(
          lines.filter((line) => line.includes('resource_link "doc://a"')),
          1,
        );
        assert.lengthOf(
          lines.filter((line) => line.includes('resource_link "doc://b"')),
          1,
        );
        // Distinct fallback notes on one op are capped at 8.
        const cappedLines = lines.filter((line) => line.startsWith("mcp.t.capped:"));
        assert.lengthOf(cappedLines, 8);
        assert.include(cappedLines[0]!, '"doc://cap/1"');
        assert.include(cappedLines[7]!, '"doc://cap/8"');
      }),
  );

  it.effect(
    "exits promptly with code 143 when a detached Bun child loses its host IPC channel",
    () =>
      Effect.gen(function* () {
        if (bunPath === undefined)
          return yield* Effect.die("the bun devDependency is not installed");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs
          .makeTempDirectoryScoped({ prefix: "oni-bun-disconnect-" })
          .pipe(Effect.orDie);
        const preloadPath = path.join(dir, "preload.js");
        const scriptPath = path.join(dir, "hang.js");
        yield* fs
          .writeFileString(preloadPath, makeCodeModePreload({ opNames: [], surfaces: [] }))
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(
            scriptPath,
            'setInterval(() => {}, 60_000);\nprocess.stdout.write("armed\\n");\n',
          )
          .pipe(Effect.orDie);

        const armed = yield* Deferred.make<void>();
        const exited = yield* Deferred.make<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>();
        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const spawned = NodeChildProcess.spawn(
              bunPath,
              ["--preload", preloadPath, scriptPath],
              {
                cwd: dir,
                detached: true,
                windowsHide: true,
                stdio: ["ignore", "pipe", "ignore", "ipc"],
              },
            );
            let stdout = "";
            spawned.stdout?.on("data", (chunk: Buffer) => {
              stdout += chunk.toString("utf8");
              if (stdout.includes("armed\n")) {
                Deferred.doneUnsafe(armed, Exit.void);
              }
            });
            spawned.on("exit", (code, signal) => {
              Deferred.doneUnsafe(exited, Exit.succeed({ code, signal }));
            });
            return spawned;
          }),
          (spawned) =>
            Effect.sync(() => {
              if (spawned.exitCode === null && spawned.signalCode === null) {
                spawned.kill("SIGKILL");
              }
            }),
        );

        yield* Deferred.await(armed).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("child never armed its keepalive interval"),
          }),
        );
        child.disconnect();
        const outcome = yield* Deferred.await(exited).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.die("detached child did not exit after IPC disconnect"),
          }),
        );
        assert.strictEqual(outcome.code, 143);
        assert.isNull(outcome.signal);
      }).pipe(Effect.scoped),
  );
});
