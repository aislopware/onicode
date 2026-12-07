// @effect-diagnostics nodeBuiltinImport:off -- a local npm registry, and a socket a grandchild holds.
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
import * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { devBunBinary } from "./bunBinary.ts";
import * as CodeModeRunner from "./CodeModeRunner.ts";
import type { GateMessage, GateReply } from "./CodeModeRunner.ts";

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
      threadId: ThreadId.make("thread-bun"),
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
      const outcome = yield* run(
        `
        const echoed = await mcp.t.echo({ a: 1 });
        const bytes = await mcp.t.bytes();
        const fromModule = (await import("onicode")).mcp === mcp;
        const execs = [await oni.exec.status("exec-1"), await oni.exec.status({ execId: "exec-1" })];
        const hidden = [typeof oni.secrets, typeof oni.messages];
        return { echoed, bytes: [...bytes], isBytes: bytes instanceof Uint8Array, fromModule, execs, hidden };
        `,
        {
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
      assert.strictEqual((yield* run("if (true) return 5;\n1")).value, 5);
      assert.deepEqual((yield* run("const n: number = 1;\n({ n: n + 1 })")).value, { n: 2 });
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

  it.effect("process.exit(3) is worker_crashed with the exit code; exit(0) returns nothing", () =>
    Effect.gen(function* () {
      const error = yield* failure(run('console.log("bye");\nprocess.exit(3);'));
      assert.strictEqual(error.reason, "worker_crashed");
      assert.include(error.data, { exitCode: 3, signal: null });
      assert.include(String(error.data.logTail), "bye");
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
      const connected = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const listening = NodeNet.createServer((socket) => {
            Deferred.doneUnsafe(connected, Exit.void);
            socket.on("error", () => undefined);
            socket.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) => Effect.sync(() => listening.close()),
      );
      const port = (server.address() as NodeNet.AddressInfo).port;
      const fiber = yield* run(
        `
        const holder = \`require("node:net").connect(${port}, "127.0.0.1"); setInterval(() => {}, 1000);\`;
        Bun.spawn([process.execPath, "-e", holder], { stdio: ["ignore", "ignore", "ignore"] });
        await new Promise((resolve) => setTimeout(resolve, 600_000));
        `,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(connected);
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(closed);
    }),
  );

  it.effect("a long log is cut to head and tail, and the whole is in the spill file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const outcome = yield* run(`
        for (let i = 0; i < 5000; i++) console.log("line " + String(i).padStart(5, "0"));
        console.error("to stderr");
        process.stdout.write("y".repeat(1_000_000) + "\\nlast write\\n");
        "done"
      `);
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
});
