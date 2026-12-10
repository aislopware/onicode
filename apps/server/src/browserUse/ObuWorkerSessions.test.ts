import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@onicode/contracts";
import {
  type InitPayload,
  makeClientProtocol,
  makeLink,
  makeServerProtocol,
  OBU_WORKER_PROTOCOL,
  ObuWorkerError,
  ObuWorkerRpcs,
  PanelCdpRpcs,
} from "@onicode/obu-core/rpc";
import { type IpcPair, makeIpcPair } from "@onicode/obu-core/testing";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as TestClock from "effect/testing/TestClock";

import * as BunBinary from "../codeMode/bunBinary.ts";
import * as ServerConfig from "../config.ts";
import * as PanelCdpHost from "../preview/PanelCdpHost.ts";
import * as ObuWorkerSessions from "./ObuWorkerSessions.ts";

const threadId = ThreadId.make("thread-obu-worker");
const baseScope = {
  environmentId: EnvironmentId.make("env-obu-worker"),
  thread: {
    threadId,
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
  client: undefined,
  requestNamespace: "obu-worker",
  capabilities: new Set(["preview", "preview-driver"] as const),
  issuedAt: 1,
};

interface FakeWorkerInstance {
  readonly index: number;
  readonly spawn: ObuWorkerSessions.SpawnObuWorkerInput;
  readonly pair: IpcPair;
  readonly workerLink: Effect.Success<ReturnType<typeof makeLink>>;
  readonly inits: Array<InitPayload>;
  readonly shutdowns: Array<number>;
  readonly closeOwnTabsCalls: Array<boolean>;
  readonly closed: Deferred.Deferred<void>;
}

type WorkerHandlers = {
  readonly [Current in RpcGroup.Rpcs<typeof ObuWorkerRpcs> as Current["_tag"]]: Rpc.ToHandlerFn<
    Current,
    never
  >;
};

const makeHarness = Effect.fn("test.makeObuWorkerSessions")(function* (
  options: {
    readonly handlers?: (worker: FakeWorkerInstance) => Partial<WorkerHandlers>;
    readonly hostEnv?: NodeJS.ProcessEnv;
  } = {},
) {
  const workers: Array<FakeWorkerInstance> = [];
  const panelAttachScopes: Array<string> = [];

  const spawnWorker: NonNullable<ObuWorkerSessions.ObuWorkerSessionsOptions["spawnWorker"]> =
    Effect.fn("test.spawnFakeWorker")(function* (spawn) {
      const pair = makeIpcPair();
      const closed = yield* Deferred.make<void>();
      const workerLink = yield* makeLink(pair.worker);
      const instance: FakeWorkerInstance = {
        index: workers.length,
        spawn,
        pair,
        workerLink,
        inits: [],
        shutdowns: [],
        closeOwnTabsCalls: [],
        closed,
      };
      workers.push(instance);

      const serverProtocol = yield* makeServerProtocol(workerLink, "f");
      const custom = options.handlers?.(instance) ?? {};

      const defaults: WorkerHandlers = {
        Init: (payload) =>
          Effect.sync(() => {
            instance.inits.push(payload);
            return {
              version: "0.1.0",
              lane: payload.target === "isolated" ? ("agent" as const) : ("real" as const),
            };
          }),
        Observe: () => Effect.succeed({ rev: "r1", total: 0, nodes: [] }),
        Perform: () => Effect.succeed({}),
        Read: () => Effect.succeed({ value: null }),
        ReadAll: () => Effect.succeed({ values: [] }),
        Keyboard: () => Effect.succeed({}),
        Navigate: ({ kind }) => Effect.succeed({ url: `https://${kind}.test/`, title: "T" }),
        TabsList: () =>
          Effect.succeed({
            tabs: [{ id: "tab-1", url: "https://a.test/", title: "A", active: true }],
          }),
        TabsOpen: () => Effect.succeed({ id: "tab-2" }),
        TabsClose: () => Effect.succeed({}),
        TabMeta: ({ tab }) =>
          Effect.succeed({ id: tab ?? "tab-1", url: "https://a.test/", title: "A" }),
        DialogPolicy: () => Effect.succeed({}),
        ExpectDialog: () => Effect.succeed({}),
        DialogsList: () => Effect.succeed({ dialogs: [] }),
        DownloadsList: () => Effect.succeed({ downloads: [] }),
        WaitForDownload: () =>
          Effect.succeed({
            download: {
              guid: "dl-1",
              url: "https://a.test/file.txt",
              suggestedFilename: "file.txt",
              state: "completed" as const,
            },
          }),
        WaitFor: () => Effect.succeed({ matched: true, url: "https://a.test/" }),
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
        CloseOwnTabs: ({ forget }) =>
          Effect.sync(() => {
            instance.closeOwnTabsCalls.push(forget);
            return { closed: 1, kept: [] };
          }),
        Shutdown: () =>
          Effect.sync(() => {
            instance.shutdowns.push(instance.index);
            return {};
          }),
        Status: () =>
          Effect.succeed({
            rssBytes: 1024,
            inFlight: 0,
            tabs: 1,
            lane: spawn.key.target,
            launched: false,
            cdpLagged: 0,
            cdpShrunk: 0,
          }),
        ...custom,
      };

      yield* RpcServer.make(ObuWorkerRpcs).pipe(
        Effect.provide(ObuWorkerRpcs.toLayer(defaults)),
        Effect.provideService(RpcServer.Protocol, serverProtocol),
        Effect.forkScoped,
      );

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          pair.close();
          Deferred.doneUnsafe(closed, Exit.void);
        }),
      );

      return { port: pair.server, buildHash: "test-build-hash" };
    });

  const panelHostContext = yield* Layer.build(PanelCdpHost.layer);
  const realPanelHost = Context.get(panelHostContext, PanelCdpHost.PanelCdpHost);
  yield* realPanelHost.bind({
    drivers: {
      tabs: () =>
        Effect.succeed([{ tabId: "tab_1", url: "https://panel.test/", title: "Panel", own: true }]),
      attach: () => Effect.die("unused"),
    },
    broker: {
      connect: () => Effect.die("unused"),
      focusHost: () => Effect.die("unused"),
      respond: () => Effect.die("unused"),
      invoke: () => Effect.die("unused"),
    },
  });

  const wrappedPanelHost = PanelCdpHost.PanelCdpHost.of({
    attachSession: (input) => {
      panelAttachScopes.push(input.scope.thread.providerSessionId);
      return realPanelHost.attachSession(input);
    },
    bind: realPanelHost.bind,
  });

  const sessions = yield* ObuWorkerSessions.make({ spawnWorker }).pipe(
    Effect.provideService(PanelCdpHost.PanelCdpHost, wrappedPanelHost),
    Effect.provideService(
      BunBinary.BunRuntime,
      BunBinary.BunRuntime.of({
        version: "1.4.5",
        state: Effect.succeed({ state: "installed" }),
        executable: Effect.succeed("/fake/bun"),
      }),
    ),
    Effect.provideService(
      HostProcess.Environment,
      options.hostEnv ?? { ONICODE_SECRET_TOKEN: "top-secret", OBU_PROXY: "http://127.0.0.1:8080" },
    ),
  );

  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return { sessions, workers, panelAttachScopes, config, fs, path };
});

const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "oni-obu-worker-sessions-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

describe("ObuWorkerSessions", () => {
  it.effect(
    "pools by key, passes Init + sanitized env, and sets skipKillTreeOnStop only for personal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sessions, workers } = yield* makeHarness();

          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({
                scope: baseScope,
                target: "isolated",
                port: null,
                chromePath: "/Applications/Brave.app/Contents/MacOS/Brave",
              });
              return yield* client.TabsList();
            }),
          );
          assert.strictEqual(first.tabs.length, 1);

          // Same key reuses the pooled worker without spawning again.
          yield* Effect.scoped(
            sessions.acquire({
              scope: baseScope,
              target: "isolated",
              port: null,
              chromePath: "/Applications/Brave.app/Contents/MacOS/Brave",
            }),
          );
          assert.strictEqual(workers.length, 1);
          assert.strictEqual(workers[0]?.spawn.skipKillTreeOnStop, false);
          assert.isUndefined(workers[0]?.spawn.env.ONICODE_SECRET_TOKEN);
          assert.strictEqual(workers[0]?.spawn.env.OBU_PROXY, "http://127.0.0.1:8080");
          assert.strictEqual(
            workers[0]?.spawn.env.OBU_SESSION,
            ObuWorkerSessions.browserUseSessionName(threadId),
          );
          assert.deepStrictEqual(workers[0]?.inits[0], {
            protocol: OBU_WORKER_PROTOCOL,
            buildHash: "test-build-hash",
            home: workers[0]!.spawn.home,
            sessionName: ObuWorkerSessions.browserUseSessionName(threadId),
            target: "isolated",
            chromePath: "/Applications/Brave.app/Contents/MacOS/Brave",
            noActivate: true,
          });

          // Personal target replaces the isolated worker and sets skipKillTreeOnStop: true.
          yield* Effect.scoped(
            sessions.acquire({ scope: baseScope, target: "personal", port: 9222 }),
          );
          assert.strictEqual(workers.length, 2);
          assert.deepStrictEqual(workers[0]?.shutdowns, [0]);
          assert.isTrue(yield* Deferred.isDone(workers[0]!.closed));
          assert.strictEqual(workers[1]?.spawn.skipKillTreeOnStop, true);
          assert.deepStrictEqual(workers[1]?.inits[0]?.personal, { port: 9222 });
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "replaces the worker on port, chromePath, or panel providerSessionId change and attaches PanelCdpHost",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let sawPanelTabs = false;
          const { sessions, workers, panelAttachScopes } = yield* makeHarness({
            handlers: (worker) => ({
              Init: (payload) =>
                Effect.gen(function* () {
                  worker.inits.push(payload);
                  if (payload.target === "panel") {
                    // PanelCdpHost is attached BEFORE Init, so reverse RPC works during Init.
                    const protocol = yield* makeClientProtocol(worker.workerLink, "r");
                    const panelClient = yield* RpcClient.make(PanelCdpRpcs).pipe(
                      Effect.provideService(RpcClient.Protocol, protocol),
                    );
                    const tabs = yield* panelClient.PanelTabs().pipe(Effect.orDie);
                    sawPanelTabs = tabs.targets.length === 1;
                  }
                  return { version: "0.1.0", lane: "real" as const };
                }).pipe(Effect.scoped),
            }),
          });

          const nextScope = {
            ...baseScope,
            thread: { ...baseScope.thread, providerSessionId: "session-2" },
          };

          yield* Effect.scoped(sessions.acquire({ scope: baseScope, target: "panel", port: null }));
          assert.isTrue(sawPanelTabs);
          yield* Effect.scoped(sessions.acquire({ scope: nextScope, target: "panel", port: null }));
          yield* Effect.scoped(
            sessions.acquire({ scope: baseScope, target: "personal", port: 9222 }),
          );
          yield* Effect.scoped(
            sessions.acquire({ scope: baseScope, target: "personal", port: 9333 }),
          );

          assert.strictEqual(workers.length, 4);
          assert.deepStrictEqual(panelAttachScopes, ["session-1", "session-2"]);
          assert.strictEqual(workers[0]?.spawn.skipKillTreeOnStop, false);
          assert.isTrue(yield* Deferred.isDone(workers[0]!.closed));
          assert.isTrue(yield* Deferred.isDone(workers[1]!.closed));
          assert.isTrue(yield* Deferred.isDone(workers[2]!.closed));
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.effect("evicts an idle worker after the 10-minute TTL under TestClock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessions, workers } = yield* makeHarness();

        yield* Effect.scoped(
          sessions.acquire({ scope: baseScope, target: "isolated", port: null }),
        );
        assert.strictEqual(workers.length, 1);

        // 9 minutes idle: still pooled and reused.
        yield* TestClock.adjust("9 minutes");
        assert.isFalse(yield* Deferred.isDone(workers[0]!.closed));
        yield* Effect.scoped(
          sessions.acquire({ scope: baseScope, target: "isolated", port: null }),
        );
        assert.strictEqual(workers.length, 1);

        // 10 minutes idle: evicted, Shutdown runs, next acquire spawns a fresh worker.
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(workers[0]!.closed);
        assert.deepStrictEqual(workers[0]?.shutdowns, [0]);

        yield* Effect.scoped(
          sessions.acquire({ scope: baseScope, target: "isolated", port: null }),
        );
        assert.strictEqual(workers.length, 2);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "fails in-flight calls BROWSER_CLOSED (dispatched unknown) on crash without retrying, then respawns",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let navigateCalls = 0;
          const started = yield* Deferred.make<void>();
          const { sessions, workers } = yield* makeHarness({
            handlers: () => ({
              Navigate: () => {
                navigateCalls += 1;
                return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
              },
            }),
          });

          const exit = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire({
                scope: baseScope,
                target: "isolated",
                port: null,
              });
              const call = yield* Effect.forkChild(
                Effect.exit(client.Navigate({ kind: "reload" })),
              );
              yield* Deferred.await(started);
              workers[0]!.pair.close();
              return yield* Fiber.join(call);
            }),
          );

          assert.strictEqual(navigateCalls, 1);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
            assert.strictEqual(failure?._tag, "Fail");
            if (failure?._tag === "Fail") {
              assert.strictEqual(failure.error.code, "BROWSER_CLOSED");
              assert.strictEqual(failure.error.dispatched, "unknown");
            }
          }

          // Next acquire spawns a brand-new worker.
          yield* Effect.scoped(
            sessions.acquire({ scope: baseScope, target: "isolated", port: null }),
          );
          assert.strictEqual(workers.length, 2);
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.effect("turns a CANCELLED ObuWorkerError into an interrupt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessions } = yield* makeHarness({
          handlers: () => ({
            TabsList: () =>
              Effect.fail(
                new ObuWorkerError({
                  code: "CANCELLED",
                  message: "cancelled",
                  dispatched: "no",
                }),
              ),
          }),
        });
        const exit = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* sessions.acquire({
              scope: baseScope,
              target: "isolated",
              port: null,
            });
            return yield* Effect.exit(client.TabsList());
          }),
        );
        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "closeOwnTabs uses a live worker, or a short-lived one when a session record exists",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sessions, workers, config, fs, path } = yield* makeHarness();
          const sessionDir = path.join(
            config.stateDir,
            "browser-use",
            "agent-sessions",
            ObuWorkerSessions.browserUseSessionName(threadId),
          );

          // No live worker and no record: spawns nothing.
          yield* sessions.closeOwnTabs(threadId, { forget: true });
          assert.strictEqual(workers.length, 0);

          // Live worker: invokes CloseOwnTabs directly on it, then shuts it down.
          yield* Effect.scoped(
            sessions.acquire({ scope: baseScope, target: "isolated", port: null }),
          );
          yield* sessions.closeOwnTabs(threadId, { forget: false });
          assert.deepStrictEqual(workers[0]?.closeOwnTabsCalls, [false]);
          assert.isTrue(yield* Deferred.isDone(workers[0]!.closed));

          // No live worker, record on disk: spawns short-lived personal worker, then removes on forget.
          yield* fs.makeDirectory(sessionDir, { recursive: true });
          yield* sessions.closeOwnTabs(threadId, { forget: false });
          assert.strictEqual(workers.length, 2);
          assert.strictEqual(workers[1]?.spawn.skipKillTreeOnStop, true);
          assert.deepStrictEqual(workers[1]?.closeOwnTabsCalls, [false]);
          assert.isTrue(yield* fs.exists(sessionDir));

          yield* sessions.closeOwnTabs(threadId, { forget: true });
          assert.strictEqual(workers.length, 3);
          assert.deepStrictEqual(workers[2]?.closeOwnTabsCalls, [true]);
          assert.isFalse(yield* fs.exists(sessionDir));
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.effect("runs panel sessions in-process without spawning a Bun child process", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const panelHostContext = yield* Layer.build(PanelCdpHost.layer);
        const panelHost = Context.get(panelHostContext, PanelCdpHost.PanelCdpHost);
        yield* panelHost.bind({
          drivers: {
            tabs: () =>
              Effect.succeed([
                { tabId: "tab_inproc", url: "https://inproc.test/", title: "InProc", own: true },
              ]),
            attach: () => Effect.die("unused"),
          },
          broker: {
            connect: () => Effect.die("unused"),
            focusHost: () => Effect.die("unused"),
            respond: () => Effect.die("unused"),
            invoke: () => Effect.die("unused"),
          },
        });

        const sessions = yield* ObuWorkerSessions.make().pipe(
          Effect.provideService(PanelCdpHost.PanelCdpHost, panelHost),
          Effect.provideService(
            BunBinary.BunRuntime,
            BunBinary.BunRuntime.of({
              version: "1.4.5",
              state: Effect.succeed({ state: "installed" }),
              executable: Effect.die("panel sessions must not spawn Bun"),
            }),
          ),
          Effect.provideService(HostProcess.Environment, {}),
        );

        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* sessions.acquire({
              scope: baseScope,
              target: "panel",
              port: null,
            });
            const status = yield* client.Status();
            const tabs = yield* client.TabsList();
            return { status, tabs };
          }),
        );

        assert.strictEqual(result.status.lane, "panel");
        assert.strictEqual(result.tabs.tabs.length, 1);
        assert.strictEqual(result.tabs.tabs[0]?.url, "https://inproc.test/");
        yield* sessions.release(threadId);
      }),
    ).pipe(Effect.provide(testLayer)),
  );
});
