import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const PROBE_SCRIPT = `
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

const mode = process.env.ONI_DEFERRED_PROBE_MODE ?? "basic";
const binCliUrl = NodeUrl.pathToFileURL("src/binCli.ts").href;
const serverUrl = NodeUrl.pathToFileURL("src/server.ts").href;
const runtimeLayerUrl = NodeUrl.pathToFileURL("src/orchestration-v2/runtimeLayer.ts").href;
const historyWorkerUrl = NodeUrl.pathToFileURL("src/claudeHistoryWorker.ts").href;
const deferred = new Set([serverUrl, runtimeLayerUrl, historyWorkerUrl]);

let binCliLoaded = false;
const deferredLoaded = [];

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    if (url === binCliUrl) binCliLoaded = true;
    if (deferred.has(url)) deferredLoaded.push(url);
    if (mode === "broken-server" && url === serverUrl) {
      return { format: "module", shortCircuit: true, source: 'throw new Error("server import failed");' };
    }
    if ((mode === "broken-offline-project" || mode === "live-project-mutation") && url === runtimeLayerUrl) {
      return { format: "module", shortCircuit: true, source: 'throw new Error("runtime import failed");' };
    }
    if (mode === "interrupted-history" && url === historyWorkerUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: \`
          globalThis.__historyImportStarted.resolve();
          await globalThis.__releaseHistoryImport.promise;
          export const runClaudeHistoryWorker = async (action, sessionId, payload) => {
            globalThis.__historyCalls.push([action, sessionId, payload]);
          };
        \`,
      };
    }
    return nextLoad(url, context);
  },
});

const [
  NodeCrypto,
  NodeServices,
  NetService,
  NodeSqliteClient,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  FetchHttpClient,
  { Command },
  { cli },
  SqlitePersistence,
] = await Promise.all([
  import("@effect/platform-node/NodeCrypto"),
  import("@effect/platform-node/NodeServices"),
  import("@onicode/shared/Net"),
  import("@onicode/shared/nodeSqliteClient"),
  import("effect/Effect"),
  import("effect/Exit"),
  import("effect/Fiber"),
  import("effect/FileSystem"),
  import("effect/Layer"),
  import("effect/http/FetchHttpClient"),
  import("effect/cli"),
  import("./src/binCli.ts"),
  import("./src/persistence/Sqlite.ts"),
]);

const inlineSqlite = (options) =>
  NodeSqliteClient.layer({ ...options, readerWorker: false, writerWorker: false });

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);
const runCli = (args, customFetch) => {
  const cliLayer = customFetch
    ? Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, customFetch))),
      )
    : layer;
  return Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provideService(SqlitePersistence.SqliteClientLayer, inlineSqlite),
    Effect.provide(cliLayer),
  );
};

let result = { binCliLoaded, deferredLoaded };

if (mode === "basic") {
  for (const args of [["--version"], ["--help"], ["project", "--help"], ["thread", "--help"]]) {
    await Effect.runPromise(runCli(args));
  }
  result = { binCliLoaded, deferredLoaded };
} else if (mode === "broken-server") {
  result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-deferred-server-" });
      const baseDir = NodePath.join(root, "state");
      const died = [];
      for (const command of ["serve", "start"]) {
        const exit = yield* runCli([command, "--base-dir", baseDir]).pipe(Effect.exit);
        died.push(Exit.hasDies(exit));
      }
      const baseDirExists = yield* fs.exists(baseDir);
      return { died, baseDirExists };
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
} else if (mode === "broken-offline-project") {
  const { makePersistedServerRuntimeState, persistServerRuntimeState } = await import(
    "./src/serverRuntimeState.ts"
  );
  result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-deferred-project-" });
      const baseDir = NodePath.join(root, "state");
      const runtimeStatePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
      yield* persistServerRuntimeState({
        path: runtimeStatePath,
        state: {
          ...(yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", dev: false },
            port: 3_773,
          })),
          ownerId: "dead-server",
        },
      });
      const unreachable = () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          }),
        );
      const originalFetch = globalThis.fetch;
      globalThis.fetch = unreachable;
      try {
        const exit = yield* runCli(["project", "add", root, "--base-dir", baseDir], unreachable).pipe(
          Effect.exit,
        );
        return {
          died: Exit.hasDies(exit),
          stateExists: yield* fs.exists(runtimeStatePath),
        };
      } finally {
        globalThis.fetch = originalFetch;
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
} else if (mode === "live-project-mutation") {
  const [ProcessRunner, ServerOwnership, { makePersistedServerRuntimeState }] =
    await Promise.all([
      import("./src/processRunner.ts"),
      import("./src/serverOwnership.ts"),
      import("./src/serverRuntimeState.ts"),
    ]);
  result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-deferred-live-project-" });
      const baseDir = NodePath.join(root, "state");
      const workspaceRoot = NodePath.join(root, "workspace");
      yield* fs.makeDirectory(workspaceRoot);
      yield* Layer.build(
        SqlitePersistence.layerFromPath(NodePath.join(baseDir, "userdata", "statev2.sqlite")),
      ).pipe(
        Effect.provideService(SqlitePersistence.SqliteClientLayer, inlineSqlite),
        Effect.scoped,
      );
      const ownership = yield* ServerOwnership.acquireServerOwnership(
        NodePath.join(baseDir, "userdata", "server-runtime.json"),
      ).pipe(Effect.provide(ProcessRunner.layer));
      yield* ownership.publish(
        yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        }),
      );
      deferredLoaded.length = 0;
      let mutations = 0;
      const fetch = async (_input, init) => {
        const isMutation = init?.method === "POST";
        if (isMutation) mutations++;
        return Response.json(
          isMutation
            ? {
                id: "live-project",
                title: NodePath.basename(workspaceRoot),
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                deletedAt: null,
              }
            : { projects: [], updatedAt: "2026-01-01T00:00:00.000Z" },
        );
      };
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetch;
      try {
        const exit = yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir], fetch).pipe(
          Effect.exit,
        );
        return {
          succeeded: Exit.isSuccess(exit),
          mutations,
          deferredLoaded,
        };
      } finally {
        globalThis.fetch = originalFetch;
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
} else if (mode === "interrupted-history") {
  globalThis.__historyImportStarted = Promise.withResolvers();
  globalThis.__releaseHistoryImport = Promise.withResolvers();
  globalThis.__historyCalls = [];
  result = await Effect.runPromise(
    Effect.gen(function* () {
      const history = yield* runCli(["__claude-history", "getSessionMessages", "session"]).pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => globalThis.__historyImportStarted.promise);
      yield* Fiber.interrupt(history);
      globalThis.__releaseHistoryImport.resolve();
      yield* Effect.promise(() => import("./src/claudeHistoryWorker.ts"));
      const callsAfterInterrupt = globalThis.__historyCalls.length;
      yield* runCli(["__claude-history", "getSessionMessages", "session"]);
      yield* runCli(["__claude-history", "forkSession", "session", '{"dir":"/repo"}']);
      return {
        callsAfterInterrupt,
        calls: globalThis.__historyCalls,
      };
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
}

process.stdout.write("\\nRESULT:" + JSON.stringify(result) + "\\n");
`;

const runProbe = <T>(mode: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const execPath = yield* HostProcess.ExecutablePath;
    const serverDir = path.resolve(import.meta.dirname, "../..");

    const stdout = yield* spawner.string(
      ChildProcess.make(execPath, ["--input-type=module", "-e", PROBE_SCRIPT], {
        cwd: serverDir,
        env: { ...process.env, ONI_DEFERRED_PROBE_MODE: mode },
      }),
    );
    const resultLine = stdout.split(/\r?\n/).findLast((line) => line.startsWith("RESULT:"));
    assert.isDefined(resultLine, `Expected probe result in stdout:\n${stdout}`);
    return JSON.parse(resultLine.slice("RESULT:".length)) as T;
  }).pipe(Effect.provide(NodeServices.layer));

it.live("CLI deferred imports: runs commands that do not need them without loading them", () =>
  Effect.gen(function* () {
    const result = yield* runProbe<{
      readonly binCliLoaded: boolean;
      readonly deferredLoaded: ReadonlyArray<string>;
    }>("basic");
    assert.isTrue(result.binCliLoaded);
    assert.deepStrictEqual(result.deferredLoaded, []);
  }),
);

it.live(
  "CLI deferred imports: fails a server start on a broken import before resolving config",
  () =>
    Effect.gen(function* () {
      const result = yield* runProbe<{
        readonly died: ReadonlyArray<boolean>;
        readonly baseDirExists: boolean;
      }>("broken-server");
      assert.deepStrictEqual(result.died, [true, true]);
      assert.isFalse(result.baseDirExists);
    }),
);

it.live(
  "CLI deferred imports: keeps server state when the offline project runtime fails to import",
  () =>
    Effect.gen(function* () {
      const result = yield* runProbe<{
        readonly died: boolean;
        readonly stateExists: boolean;
      }>("broken-offline-project");
      assert.isTrue(result.died);
      assert.isTrue(result.stateExists);
    }),
);

it.live(
  "CLI deferred imports: forwards live project mutations without importing the offline runtime",
  () =>
    Effect.gen(function* () {
      const result = yield* runProbe<{
        readonly succeeded: boolean;
        readonly mutations: number;
        readonly deferredLoaded: ReadonlyArray<string>;
      }>("live-project-mutation");
      assert.isTrue(result.succeeded);
      assert.equal(result.mutations, 1);
      assert.deepStrictEqual(result.deferredLoaded, []);
    }),
);

it.live("CLI deferred imports: never starts the history worker after an interrupted import", () =>
  Effect.gen(function* () {
    const result = yield* runProbe<{
      readonly callsAfterInterrupt: number;
      readonly calls: ReadonlyArray<ReadonlyArray<unknown>>;
    }>("interrupted-history");
    assert.equal(result.callsAfterInterrupt, 0);
    assert.deepStrictEqual(result.calls, [
      ["getSessionMessages", "session", null],
      ["forkSession", "session", '{"dir":"/repo"}'],
    ]);
  }),
);
