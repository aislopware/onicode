// oxlint-disable effecttsgo/node-builtin-import -- resolves real OBU worker entrypoint and observes live Bun subprocesses.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, oniError, ProviderInstanceId, ThreadId } from "@onicode/contracts";
import {
  type Envelope,
  type IpcPort,
  type IpcPortListener,
  makeLink,
  makeServerProtocol,
  ObuWorkerRpcs,
} from "@onicode/obu-core/rpc";
import { makeIpcPair } from "@onicode/obu-core/testing";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as TestClock from "effect/testing/TestClock";

import * as BunChild from "../bun/BunChild.ts";
import { BunRuntime, devBunBinary } from "../codeMode/bunBinary.ts";
import * as ServerConfig from "../config.ts";
import * as PanelCdpHost from "../preview/PanelCdpHost.ts";
import * as ObuWorkerSessions from "./ObuWorkerSessions.ts";

const platform = HostProcess.Platform.defaultValue();
const isWindows = platform === "win32";
const bunPath = devBunBinary(platform, HostProcess.Architecture.defaultValue());
const workerEntryPath = NodeURL.fileURLToPath(
  new URL("../../../../packages/obu-core/src/worker/main.ts", import.meta.url),
);
const missingBun = bunPath === undefined || !NodeFS.existsSync(workerEntryPath);

const makeScope = (threadId: ThreadId, providerSessionId = "chaos-session") => ({
  environmentId: EnvironmentId.make("env-obu-chaos"),
  thread: {
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
  client: undefined,
  requestNamespace: "obu-chaos",
  capabilities: new Set(["preview", "preview-driver"] as const),
  issuedAt: 1,
});

const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "oni-obu-worker-chaos-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { readonly code?: unknown }).code === "EPERM"
    );
  }
};

const killPidQuietly = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
};

const spawnRealBunWorker = Effect.fn("test.spawnRealBunWorker")(function* (
  input: ObuWorkerSessions.SpawnObuWorkerInput,
  options: {
    readonly entryPath: string;
    readonly onStderrLine?: (line: string) => void;
    readonly omitNoOrphansOnPersonal?: boolean;
  },
) {
  if (bunPath === undefined) {
    return yield* oniError("unavailable", "dev bun binary is not installed");
  }
  let portClosed = false;
  const listeners = new Set<IpcPortListener>();
  const earlyMessages: Array<unknown> = [];
  let childRef: BunChild.BunChild | undefined;
  const closePort = () => {
    if (portClosed) return;
    portClosed = true;
    earlyMessages.length = 0;
    for (const listener of listeners) listener.close();
  };

  const stderrDecoder = new NodeStringDecoder.StringDecoder("utf8");
  let stderrPending = "";
  const stderrRing: Array<string> = [];
  const noOrphans =
    options.omitNoOrphansOnPersonal === true && input.skipKillTreeOnStop ? [] : ["--no-orphans"];

  const child = yield* BunChild.spawnBunChild({
    bun: bunPath,
    args: [...noOrphans, "--no-install", "--no-env-file", options.entryPath],
    env: input.env,
    onStderr: (chunk) => {
      const combined = stderrPending + stderrDecoder.write(chunk);
      const lines = combined.split(/\r?\n/);
      stderrPending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length === 0) continue;
        stderrRing.push(line);
        if (stderrRing.length > 64) stderrRing.shift();
        options.onStderrLine?.(line);
      }
    },
    onMessage: (message) => {
      if (portClosed) return;
      if (listeners.size === 0) {
        earlyMessages.push(message);
        return;
      }
      for (const listener of listeners) listener.message(message);
    },
    onError: () => closePort(),
    onExit: () => closePort(),
    stop: { skipKillTreeOnStop: input.skipKillTreeOnStop },
  }).pipe(
    Effect.catchTags({
      BunChildSpawnError: (error) =>
        Effect.fail(
          oniError("unavailable", "The browser worker could not start.", {
            reason: "browser_closed",
            data: { detail: String(error.cause) },
          }),
        ),
    }),
  );
  childRef = child;

  yield* Deferred.await(child.disconnected).pipe(
    Effect.andThen(Effect.sync(closePort)),
    Effect.forkScoped,
  );

  const port: IpcPort = {
    send: (envelope: Envelope) => {
      if (portClosed || childRef === undefined) return false;
      childRef.send(envelope);
      return true;
    },
    listen: (listener) => {
      if (portClosed) {
        listener.close();
        return () => {};
      }
      listeners.add(listener);
      if (earlyMessages.length > 0) {
        const queued = earlyMessages.splice(0, earlyMessages.length);
        for (const message of queued) listener.message(message);
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    child,
    spawned: {
      port,
      buildHash: "chaos-test-hash",
      stderrTail: () => stderrRing.join("\n"),
    } satisfies ObuWorkerSessions.SpawnedObuWorker,
  };
});

type WorkerHandlers = {
  readonly [Current in RpcGroup.Rpcs<typeof ObuWorkerRpcs> as Current["_tag"]]: Rpc.ToHandlerFn<
    Current,
    never
  >;
};

describe("ObuWorkerSessions real Bun chaos", () => {
  it.live.skipIf(missingBun)(
    "coalesces 6 concurrent acquire calls into 1 live Bun worker and serves Status to all callers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let executableCalls = 0;
          const sessions = yield* ObuWorkerSessions.make().pipe(
            Effect.provideService(
              BunRuntime,
              BunRuntime.of({
                version: "1.4.5",
                state: Effect.succeed({ state: "installed" }),
                executable: Effect.sync(() => {
                  executableCalls += 1;
                  return bunPath!;
                }),
              }),
            ),
          );

          const threadId = ThreadId.make("thread-chaos-storm");
          const scope = makeScope(threadId);

          const statuses = yield* Effect.scoped(
            Effect.all(
              Array.from({ length: 6 }, () =>
                sessions
                  .acquire({ scope, target: "isolated", port: null })
                  .pipe(Effect.flatMap((client) => client.Status())),
              ),
              { concurrency: "unbounded" },
            ),
          );

          assert.strictEqual(executableCalls, 1);
          assert.strictEqual(statuses.length, 6);
          for (const status of statuses) {
            assert.strictEqual(status.lane, "isolated");
            assert.isFalse(status.launched);
            assert.strictEqual(status.tabs, 0);
            assert.isAbove(status.rssBytes, 0);
          }

          yield* sessions.release(threadId);
        }),
      ).pipe(Effect.provide(PanelCdpHost.layer.pipe(Layer.provideMerge(testLayer)))),
  );

  it.live.skipIf(missingBun)(
    "fails in-flight RPC cleanly on SIGKILL without retry or hang, then respawns a fresh Bun worker",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const panelHost = yield* PanelCdpHost.PanelCdpHost;
          const tabsEntered = yield* Deferred.make<void>();
          let tabsCalls = 0;

          yield* panelHost.bind({
            drivers: {
              tabs: () =>
                Effect.suspend(() => {
                  tabsCalls += 1;
                  if (tabsCalls === 1) {
                    return Deferred.succeed(tabsEntered, undefined).pipe(
                      Effect.andThen(Effect.never),
                    );
                  }
                  return Effect.succeed([
                    {
                      tabId: "tab_recovered",
                      url: "https://recovered.example.test/",
                      title: "Recovered",
                      own: true,
                    },
                  ]);
                }),
              attach: () => Effect.die("unused"),
            },
            broker: {
              connect: () => Effect.die("unused"),
              focusHost: () => Effect.die("unused"),
              respond: () => Effect.die("unused"),
              invoke: () => Effect.die("unused"),
            },
          });

          const spawnedChildren: Array<BunChild.BunChild> = [];
          const sessions = yield* ObuWorkerSessions.make({
            spawnWorker: (input) =>
              spawnRealBunWorker(input, { entryPath: workerEntryPath }).pipe(
                Effect.map(({ child, spawned }) => {
                  spawnedChildren.push(child);
                  return spawned;
                }),
              ),
          }).pipe(
            Effect.provideService(
              BunRuntime,
              BunRuntime.of({
                version: "1.4.5",
                state: Effect.succeed({ state: "installed" }),
                executable: Effect.succeed(bunPath!),
              }),
            ),
          );

          const threadId = ThreadId.make("thread-chaos-sigkill");
          const scope = makeScope(threadId);

          const crashExit = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({ scope, target: "panel", port: null });
              const initialStatus = yield* client.Status();
              assert.strictEqual(initialStatus.lane, "panel");
              assert.isFalse(initialStatus.launched);
              assert.strictEqual(spawnedChildren.length, 1);

              const firstPid = spawnedChildren[0]?.pid;
              assert.isNumber(firstPid);

              const inFlight = yield* Effect.forkChild(Effect.exit(client.TabsList()));
              yield* Deferred.await(tabsEntered);

              process.kill(firstPid!, "SIGKILL");
              const exit = yield* Fiber.join(inFlight);
              yield* Deferred.await(spawnedChildren[0]!.exited);

              // Subsequent call on the dead client also fails immediately without hanging.
              const deadNext = yield* Effect.flip(client.Status());
              assert.strictEqual(deadNext.code, "BROWSER_CLOSED");
              return exit;
            }),
          );

          assert.strictEqual(tabsCalls, 1);
          assert.isTrue(Exit.isFailure(crashExit));
          if (Exit.isFailure(crashExit)) {
            const fail = crashExit.cause.reasons.find((reason) => reason._tag === "Fail");
            assert.strictEqual(fail?._tag, "Fail");
            if (fail?._tag === "Fail") {
              assert.strictEqual(fail.error.code, "BROWSER_CLOSED");
              assert.strictEqual(fail.error.dispatched, "unknown");
            }
          }

          // Next acquire spawns a brand-new live Bun worker with a distinct PID.
          const recovered = yield* Effect.scoped(
            Effect.gen(function* () {
              const freshClient = yield* sessions.acquire({ scope, target: "panel", port: null });
              const status = yield* freshClient.Status();
              const tabs = yield* freshClient.TabsList();
              return { status, tabs };
            }),
          );

          assert.strictEqual(spawnedChildren.length, 2);
          assert.notStrictEqual(spawnedChildren[1]?.pid, spawnedChildren[0]?.pid);
          assert.strictEqual(recovered.status.lane, "panel");
          assert.strictEqual(recovered.tabs.tabs.length, 1);
          assert.strictEqual(recovered.tabs.tabs[0]?.url, "https://recovered.example.test/");

          yield* sessions.release(threadId);
        }),
      ).pipe(Effect.provide(PanelCdpHost.layer.pipe(Layer.provideMerge(testLayer)))),
  );

  it.live.skipIf(missingBun || isWindows)(
    "personal target sets skipKillTreeOnStop and stopping the worker preserves a detached grandchild",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-obu-personal-tree-" });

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

          const holderCode = `require("node:net").connect(${port}, "127.0.0.1"); setInterval(() => {}, 60_000);`;
          const wrapperPath = path.join(tempDir, "personal-grandchild-worker.ts");
          const wrapperSource = [
            `import * as NodeChildProcess from "node:child_process";`,
            `import { main } from ${JSON.stringify(NodeURL.pathToFileURL(workerEntryPath).href)};`,
            `const grandchild = NodeChildProcess.spawn(process.execPath, ["-e", ${JSON.stringify(holderCode)}], { detached: true, stdio: "ignore" });`,
            `grandchild.unref();`,
            `process.stderr.write("GRANDCHILD_PID=" + String(grandchild.pid) + "\\n");`,
            `await main();`,
          ].join("\n");
          yield* fs.writeFileString(wrapperPath, wrapperSource);

          const grandchildPidDeferred = yield* Deferred.make<number>();
          const observedSpawns: Array<{
            readonly input: ObuWorkerSessions.SpawnObuWorkerInput;
            readonly child: BunChild.BunChild;
          }> = [];

          const sessions = yield* ObuWorkerSessions.make({
            spawnWorker: (input) =>
              spawnRealBunWorker(input, {
                entryPath: wrapperPath,
                omitNoOrphansOnPersonal: true,
                onStderrLine: (line) => {
                  if (!line.startsWith("GRANDCHILD_PID=")) return;
                  const parsed = Number(line.slice("GRANDCHILD_PID=".length).trim());
                  if (Number.isInteger(parsed) && parsed > 0) {
                    Deferred.doneUnsafe(grandchildPidDeferred, Exit.succeed(parsed));
                  }
                },
              }).pipe(
                Effect.map(({ child, spawned }) => {
                  observedSpawns.push({ input, child });
                  return spawned;
                }),
              ),
          }).pipe(
            Effect.provideService(
              BunRuntime,
              BunRuntime.of({
                version: "1.4.5",
                state: Effect.succeed({ state: "installed" }),
                executable: Effect.succeed(bunPath!),
              }),
            ),
          );

          const threadId = ThreadId.make("thread-chaos-personal");
          const scope = makeScope(threadId);

          const status = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({ scope, target: "personal", port: 9222 });
              return yield* client.Status();
            }),
          );
          assert.strictEqual(status.lane, "personal");
          assert.strictEqual(observedSpawns.length, 1);
          assert.isTrue(observedSpawns[0]?.input.skipKillTreeOnStop);

          const grandchildPid = yield* Deferred.await(grandchildPidDeferred);
          yield* Effect.addFinalizer(() => Effect.sync(() => killPidQuietly(grandchildPid)));
          const grandchildSocket = yield* Queue.take(connections);
          yield* Effect.addFinalizer(() => Effect.sync(() => grandchildSocket.destroy()));

          assert.isTrue(isPidAlive(grandchildPid));

          yield* sessions.release(threadId);
          yield* Deferred.await(observedSpawns[0]!.child.exited);
          yield* Deferred.await(observedSpawns[0]!.child.closed);

          assert.isTrue(isPidAlive(grandchildPid));
          assert.isFalse(grandchildSocket.destroyed);
        }),
      ).pipe(Effect.provide(PanelCdpHost.layer.pipe(Layer.provideMerge(testLayer)))),
  );

  it.effect(
    "evicts idle worker cleanly via Shutdown RPC when short idleTimeToLive elapses and respawns on next acquire",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          interface FakeWorker {
            readonly index: number;
            readonly shutdowns: Array<number>;
            readonly closed: Deferred.Deferred<void>;
          }
          const workers: Array<FakeWorker> = [];

          const spawnWorker: NonNullable<
            ObuWorkerSessions.ObuWorkerSessionsOptions["spawnWorker"]
          > = Effect.fn("test.spawnIdleFakeWorker")(function* (spawn) {
            const pair = makeIpcPair();
            const closed = yield* Deferred.make<void>();
            const workerLink = yield* makeLink(pair.worker);
            const record: FakeWorker = {
              index: workers.length,
              shutdowns: [],
              closed,
            };
            workers.push(record);

            const serverProtocol = yield* makeServerProtocol(workerLink, "f");
            const handlers: WorkerHandlers = {
              Init: (payload) =>
                Effect.succeed({
                  version: "0.1.0",
                  lane: payload.target === "isolated" ? ("agent" as const) : ("real" as const),
                }),
              Observe: () => Effect.succeed({ rev: "r1", total: 0, nodes: [] }),
              Perform: () => Effect.succeed({}),
              Read: () => Effect.succeed({ value: null }),
              ReadAll: () => Effect.succeed({ values: [] }),
              Keyboard: () => Effect.succeed({}),
              Navigate: () => Effect.succeed({ url: "https://idle.test/", title: "Idle" }),
              TabsList: () => Effect.succeed({ tabs: [] }),
              TabsOpen: () => Effect.succeed({ id: "t1" }),
              TabsClose: () => Effect.succeed({}),
              TabMeta: ({ tab }) =>
                Effect.succeed({ id: tab ?? "t1", url: "https://idle.test/", title: "Idle" }),
              DialogPolicy: () => Effect.succeed({}),
              ExpectDialog: () => Effect.succeed({}),
              DialogsList: () => Effect.succeed({ dialogs: [] }),
              DownloadsList: () => Effect.succeed({ downloads: [] }),
              WaitForDownload: () =>
                Effect.succeed({
                  download: {
                    guid: "dl-1",
                    url: "https://idle.test/file.txt",
                    suggestedFilename: "file.txt",
                    state: "completed" as const,
                  },
                }),
              WaitFor: () => Effect.succeed({ matched: true, url: "https://idle.test/" }),
              ViewportSet: () => Effect.succeed({}),
              EmulateMedia: () => Effect.succeed({}),
              PageLogs: () => Effect.succeed({ console: [], network: [] }),
              BlockUrls: () => Effect.succeed({}),
              Screenshot: ({ path }) =>
                Effect.succeed({ path, width: 1, height: 1, bytes: 1, mimeType: "image/png" }),
              ObuSee: () => Effect.succeed({ text: "ok", images: [], notes: [] }),
              ObuVision: ({ path }) => Effect.succeed({ text: "ok", path, width: 1, height: 1 }),
              ObuState: () => Effect.succeed({ text: "ok", notes: [] }),
              ObuEvaluate: () => Effect.succeed({ value: null, notes: [] }),
              CloseOwnTabs: () => Effect.succeed({ closed: 0, kept: [] }),
              Shutdown: () =>
                Effect.sync(() => {
                  record.shutdowns.push(record.index);
                  return {};
                }),
              Status: () =>
                Effect.succeed({
                  rssBytes: 2048,
                  inFlight: 0,
                  tabs: 0,
                  lane: spawn.key.target,
                  launched: false,
                  cdpLagged: 0,
                  cdpShrunk: 0,
                }),
            };

            yield* RpcServer.make(ObuWorkerRpcs).pipe(
              Effect.provide(ObuWorkerRpcs.toLayer(handlers)),
              Effect.provideService(RpcServer.Protocol, serverProtocol),
              Effect.forkScoped,
            );
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                pair.close();
                Deferred.doneUnsafe(closed, Exit.void);
              }),
            );
            return { port: pair.server, buildHash: "idle-ttl-hash" };
          });

          const sessions = yield* ObuWorkerSessions.make({
            spawnWorker,
            idleTimeToLive: "5 seconds",
          }).pipe(
            Effect.provideService(
              BunRuntime,
              BunRuntime.of({
                version: "1.4.5",
                state: Effect.succeed({ state: "installed" }),
                executable: Effect.succeed("/fake/bun"),
              }),
            ),
          );

          const threadId = ThreadId.make("thread-chaos-idle");
          const scope = makeScope(threadId);

          const firstStatus = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({ scope, target: "isolated", port: null });
              return yield* client.Status();
            }),
          );
          assert.strictEqual(firstStatus.lane, "isolated");
          assert.strictEqual(workers.length, 1);

          // Before TTL elapses, the worker stays pooled and is reused.
          yield* TestClock.adjust("4 seconds");
          assert.isFalse(yield* Deferred.isDone(workers[0]!.closed));
          yield* Effect.scoped(sessions.acquire({ scope, target: "isolated", port: null }));
          assert.strictEqual(workers.length, 1);

          // Once the 5-second TTL elapses, Shutdown RPC runs and the worker closes cleanly.
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.await(workers[0]!.closed);
          assert.deepStrictEqual(workers[0]?.shutdowns, [0]);

          // Next acquire spawns a fresh worker that serves Status cleanly.
          const secondStatus = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({ scope, target: "isolated", port: null });
              return yield* client.Status();
            }),
          );
          assert.strictEqual(workers.length, 2);
          assert.strictEqual(secondStatus.lane, "isolated");
        }),
      ).pipe(Effect.provide(PanelCdpHost.layer.pipe(Layer.provideMerge(testLayer)))),
  );
});
