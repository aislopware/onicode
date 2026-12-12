// oxlint-disable effecttsgo/node-builtin-import -- resolves and hashes the OBU worker script and decodes stdio output.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeURL from "node:url";

import {
  type AgentBrowserUseTarget,
  oniError,
  type OniError,
  type ThreadId,
} from "@onicode/contracts";
import {
  type BlockUrlsPayload,
  type CloseOwnTabsPayload,
  type CloseOwnTabsResult,
  type DialogPolicyPayload,
  type DialogsListPayload,
  type DialogsListResult,
  type DownloadsListPayload,
  type DownloadsListResult,
  type Empty,
  type EmulateMediaPayload,
  type Envelope,
  type ExpectDialogPayload,
  type InitPayload,
  type IpcLink,
  type IpcPort,
  type IpcPortListener,
  type KeyboardPayload,
  makeClientProtocol,
  makeLink,
  type NavigatePayload,
  type NavigateResult,
  OBU_WORKER_PROTOCOL,
  type Observation,
  type ObservePayload,
  type ObuEvaluatePayload,
  type ObuEvaluateResult,
  type ObuSeePayload,
  type ObuSeeResult,
  type ObuStatePayload,
  type ObuStateResult,
  type ObuVisionPayload,
  type ObuVisionResult,
  ObuWorkerError,
  ObuWorkerRpcs,
  type PageLogsPayload,
  type PageLogsResult,
  type PerformPayload,
  type PerformResult,
  type ReadAllPayload,
  type ReadAllResult,
  type ReadPayload,
  type ReadResult,
  type ScreenshotPayload,
  type ScreenshotResult,
  type TabMetaPayload,
  type TabMetaResult,
  type TabsClosePayload,
  type TabsListResult,
  type TabsOpenPayload,
  type TabsOpenResult,
  type ViewportSetPayload,
  type WaitForDownloadPayload,
  type WaitForDownloadResult,
  type WaitForPayload,
  type WaitForResult,
  type WorkerStatus,
} from "@onicode/obu-core/rpc";
import { OBU_CORE_VERSION, serveWorkerInProcess } from "@onicode/obu-core/worker";
import { childProcessEnv } from "@onicode/shared/childProcessEnv";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BunChild from "../bun/BunChild.ts";
import * as BunBinary from "../codeMode/bunBinary.ts";
import { codeModeThreadDirs } from "../codeMode/codeModePaths.ts";
import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as PanelCdpHost from "../preview/PanelCdpHost.ts";

/** obu allows 32 characters; the hash keeps a thread id out of file names. */
export const browserUseSessionName = (threadId: ThreadId) =>
  `oni-${NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16)}`;

export interface ObuWorkerClient {
  readonly Observe: (payload: ObservePayload) => Effect.Effect<Observation, ObuWorkerError>;
  readonly Perform: (payload: PerformPayload) => Effect.Effect<PerformResult, ObuWorkerError>;
  readonly Read: (payload: ReadPayload) => Effect.Effect<typeof ReadResult.Type, ObuWorkerError>;
  readonly ReadAll: (payload: ReadAllPayload) => Effect.Effect<ReadAllResult, ObuWorkerError>;
  readonly Keyboard: (payload: KeyboardPayload) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly Navigate: (payload: NavigatePayload) => Effect.Effect<NavigateResult, ObuWorkerError>;
  readonly TabsList: () => Effect.Effect<typeof TabsListResult.Type, ObuWorkerError>;
  readonly TabsOpen: (
    payload: TabsOpenPayload,
  ) => Effect.Effect<typeof TabsOpenResult.Type, ObuWorkerError>;
  readonly TabsClose: (
    payload: typeof TabsClosePayload.Type,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly TabMeta: (payload: TabMetaPayload) => Effect.Effect<TabMetaResult, ObuWorkerError>;
  readonly DialogPolicy: (
    payload: DialogPolicyPayload,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly ExpectDialog: (
    payload: ExpectDialogPayload,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly DialogsList: (
    payload: DialogsListPayload,
  ) => Effect.Effect<DialogsListResult, ObuWorkerError>;
  readonly DownloadsList: (
    payload: DownloadsListPayload,
  ) => Effect.Effect<DownloadsListResult, ObuWorkerError>;
  readonly WaitForDownload: (
    payload: WaitForDownloadPayload,
  ) => Effect.Effect<WaitForDownloadResult, ObuWorkerError>;
  readonly WaitFor: (payload: WaitForPayload) => Effect.Effect<WaitForResult, ObuWorkerError>;
  readonly ViewportSet: (
    payload: ViewportSetPayload,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly EmulateMedia: (
    payload: EmulateMediaPayload,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly PageLogs: (payload: PageLogsPayload) => Effect.Effect<PageLogsResult, ObuWorkerError>;
  readonly BlockUrls: (
    payload: BlockUrlsPayload,
  ) => Effect.Effect<typeof Empty.Type, ObuWorkerError>;
  readonly Screenshot: (
    payload: ScreenshotPayload,
  ) => Effect.Effect<ScreenshotResult, ObuWorkerError>;
  readonly ObuSee: (
    payload: typeof ObuSeePayload.Type,
  ) => Effect.Effect<ObuSeeResult, ObuWorkerError>;
  readonly ObuVision: (
    payload: typeof ObuVisionPayload.Type,
  ) => Effect.Effect<typeof ObuVisionResult.Type, ObuWorkerError>;
  readonly ObuState: (
    payload: typeof ObuStatePayload.Type,
  ) => Effect.Effect<ObuStateResult, ObuWorkerError>;
  readonly ObuEvaluate: (
    payload: typeof ObuEvaluatePayload.Type,
  ) => Effect.Effect<ObuEvaluateResult, ObuWorkerError>;
  readonly CloseOwnTabs: (
    payload: typeof CloseOwnTabsPayload.Type,
  ) => Effect.Effect<typeof CloseOwnTabsResult.Type, ObuWorkerError>;
  readonly Status: () => Effect.Effect<WorkerStatus, ObuWorkerError>;
}

/** A thread's worker identity: any change tears down the old worker and starts a fresh one. */
export interface ObuWorkerKey {
  readonly threadId: ThreadId;
  readonly target: AgentBrowserUseTarget;
  readonly port: number | null;
  /** `PreviewAutomationBroker.hostAssignmentKey(scope)` on panel; `""` otherwise. */
  readonly hostAssignmentKey: string;
  readonly chromePath: string | undefined;
}

export interface ObuWorkerAcquireInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly target: AgentBrowserUseTarget;
  readonly port: number | null;
  readonly chromePath?: string | undefined;
}

export interface SpawnObuWorkerInput {
  readonly key: ObuWorkerKey;
  readonly home: string;
  readonly sessionName: string;
  readonly env: Readonly<Record<string, string>>;
  readonly skipKillTreeOnStop: boolean;
}

export interface SpawnedObuWorker {
  readonly port: IpcPort;
  readonly buildHash: string;
  readonly stderrTail?: () => string;
  readonly close?: () => void;
}

export interface ObuWorkerSessionsOptions {
  /** Replaces real Bun subprocess spawning in unit tests. */
  readonly spawnWorker?: (
    input: SpawnObuWorkerInput,
  ) => Effect.Effect<SpawnedObuWorker, OniError, Scope.Scope>;
  readonly idleTimeToLive?: Duration.Input;
  readonly initTimeout?: Duration.Input;
  readonly shutdownTimeout?: Duration.Input;
}

export class ObuWorkerSessions extends Context.Service<
  ObuWorkerSessions,
  {
    /** The thread's live worker client, spawned on first use or after its child exited. */
    readonly acquire: (
      input: ObuWorkerAcquireInput,
    ) => Effect.Effect<ObuWorkerClient, OniError, Scope.Scope>;
    /** Ends the thread's worker. */
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
    /** Closes own tabs on a live or short-lived worker, then ends the worker. */
    readonly closeOwnTabs: (
      threadId: ThreadId,
      options: { readonly forget: boolean; readonly port?: number | null | undefined },
    ) => Effect.Effect<void>;
  }
>()("onicode/browserUse/ObuWorkerSessions") {}

const DEFAULT_IDLE_TTL: Duration.Input = "10 minutes";
const DEFAULT_INIT_TIMEOUT: Duration.Input = "45 seconds";
const DEFAULT_SHUTDOWN_TIMEOUT: Duration.Input = "5 seconds";
const CLOSE_TABS_TIMEOUT: Duration.Input = "15 seconds";
const MAX_STDERR_LINES = 64;

interface NodeSeaModule {
  readonly getRawAsset: (key: string) => ArrayBuffer;
}

const shortHash = (input: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(input).digest("hex").slice(0, 16);

const resolveSourceWorkerEntry = (): string | undefined => {
  try {
    const req = NodeModule.createRequire(import.meta.url);
    const resolved = req.resolve("@onicode/obu-core/worker");
    if (NodeFS.existsSync(resolved)) return resolved;
  } catch {
    // Fall back to relative workspace paths.
  }
  for (const relative of [
    "../../../../packages/obu-core/src/worker/main.ts",
    "../../../packages/obu-core/src/worker/main.ts",
  ]) {
    const candidate = NodeURL.fileURLToPath(new URL(relative, import.meta.url));
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return undefined;
};

const wrapRpc = <A>(
  effect: Effect.Effect<A, ObuWorkerError | RpcClientError>,
): Effect.Effect<A, ObuWorkerError> =>
  effect.pipe(
    Effect.catchTags({
      RpcClientError: () =>
        Effect.fail(
          new ObuWorkerError({
            code: "BROWSER_CLOSED",
            message: "The browser worker exited.",
            dispatched: "unknown",
          }),
        ),
      ObuWorkerError: (error) =>
        error.code === "CANCELLED" ? Effect.interrupt : Effect.fail(error),
    }),
  );

const makeWorkerClient = (
  raw: RpcClient.FromGroup<typeof ObuWorkerRpcs, RpcClientError>,
): ObuWorkerClient => ({
  Observe: (payload) => wrapRpc(raw.Observe(payload)),
  Perform: (payload) => wrapRpc(raw.Perform(payload)),
  Read: (payload) => wrapRpc(raw.Read(payload)),
  ReadAll: (payload) => wrapRpc(raw.ReadAll(payload)),
  Keyboard: (payload) => wrapRpc(raw.Keyboard(payload)),
  Navigate: (payload) => wrapRpc(raw.Navigate(payload)),
  TabsList: () => wrapRpc(raw.TabsList()),
  TabsOpen: (payload) => wrapRpc(raw.TabsOpen(payload)),
  TabsClose: (payload) => wrapRpc(raw.TabsClose(payload)),
  TabMeta: (payload) => wrapRpc(raw.TabMeta(payload)),
  DialogPolicy: (payload) => wrapRpc(raw.DialogPolicy(payload)),
  ExpectDialog: (payload) => wrapRpc(raw.ExpectDialog(payload)),
  DialogsList: (payload) => wrapRpc(raw.DialogsList(payload)),
  DownloadsList: (payload) => wrapRpc(raw.DownloadsList(payload)),
  WaitForDownload: (payload) => wrapRpc(raw.WaitForDownload(payload)),
  WaitFor: (payload) => wrapRpc(raw.WaitFor(payload)),
  ViewportSet: (payload) => wrapRpc(raw.ViewportSet(payload)),
  EmulateMedia: (payload) => wrapRpc(raw.EmulateMedia(payload)),
  PageLogs: (payload) => wrapRpc(raw.PageLogs(payload)),
  BlockUrls: (payload) => wrapRpc(raw.BlockUrls(payload)),
  Screenshot: (payload) => wrapRpc(raw.Screenshot(payload)),
  ObuSee: (payload) => wrapRpc(raw.ObuSee(payload)),
  ObuVision: (payload) => wrapRpc(raw.ObuVision(payload)),
  ObuState: (payload) => wrapRpc(raw.ObuState(payload)),
  ObuEvaluate: (payload) => wrapRpc(raw.ObuEvaluate(payload)),
  CloseOwnTabs: (payload) => wrapRpc(raw.CloseOwnTabs(payload)),
  Status: () => wrapRpc(raw.Status()),
});

class WorkerKey implements Equal.Equal {
  readonly id: string;
  readonly key: ObuWorkerKey;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  constructor(key: ObuWorkerKey, scope: McpInvocationContext.McpThreadInvocationScope) {
    this.key = key;
    this.scope = scope;
    this.id = JSON.stringify([
      key.threadId,
      key.target,
      key.port,
      key.hostAssignmentKey,
      key.chromePath ?? "",
    ]);
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof WorkerKey && that.id === this.id;
  }
  [Hash.symbol](): number {
    return Hash.string(this.id);
  }
}

interface LiveWorker {
  readonly client: ObuWorkerClient;
  readonly closed: () => boolean;
  readonly markReason: (reason: "released" | "idle") => void;
}

interface HeldWorker {
  readonly key: WorkerKey;
  readonly owner: object;
  readonly client: ObuWorkerClient;
  readonly closed: () => boolean;
  readonly markReason: (reason: "released" | "idle") => void;
}

export const make = Effect.fn("ObuWorkerSessions.make")(function* (
  options: ObuWorkerSessionsOptions = {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const bun = yield* BunBinary.BunRuntime;
  const panelCdpHost = yield* PanelCdpHost.PanelCdpHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnv = yield* HostProcess.Environment;
  const isExecutable = yield* HostProcess.IsExecutable;
  const serviceScope = yield* Effect.scope;
  const idleTimeToLive = options.idleTimeToLive ?? DEFAULT_IDLE_TTL;
  const initTimeout = options.initTimeout ?? DEFAULT_INIT_TIMEOUT;
  const shutdownTimeout = options.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT;
  const home = path.join(config.stateDir, "browser-use");
  const workerRoot = path.join(home, "worker");
  const runtimeLock = yield* Semaphore.make(1);
  let materialized:
    | { readonly dir: string; readonly entryPath: string; readonly buildHash: string }
    | undefined;

  const heldByThread = new Map<ThreadId, HeldWorker>();
  const threadLocks = yield* KeyedLock.make<ThreadId>();

  const loadBundledBytes = Effect.fn("ObuWorkerSessions.loadBundle")(function* () {
    if (isExecutable) {
      return yield* Effect.try({
        try: () => {
          const sea = NodeModule.createRequire(import.meta.url)("node:sea") as NodeSeaModule;
          return new Uint8Array(sea.getRawAsset("obu-worker.mjs"));
        },
        catch: (cause) =>
          oniError("unavailable", "The bundled browser worker asset could not be loaded.", {
            reason: "browser_closed",
            data: { detail: String(cause) },
          }),
      });
    }
    return yield* Effect.try({
      try: () => new Uint8Array(NodeFS.readFileSync(new URL("./obu-worker.mjs", import.meta.url))),
      catch: (cause) =>
        oniError("unavailable", "The packaged browser worker script could not be read.", {
          reason: "browser_closed",
          data: { detail: String(cause) },
        }),
    });
  });

  const ensureWorkerEntry = Effect.gen(function* () {
    if (import.meta.url.endsWith(".ts") || hostEnv.ONICODE_OBU_WORKER_SOURCE === "1") {
      const sourcePath = resolveSourceWorkerEntry();
      if (sourcePath !== undefined) {
        return { entryPath: sourcePath, buildHash: shortHash(`source:${sourcePath}`) };
      }
      if (hostEnv.ONICODE_OBU_WORKER_SOURCE === "1") {
        return yield* oniError("unavailable", "The browser worker source entry was not found.", {
          reason: "browser_closed",
        });
      }
    }
    const current = materialized;
    const ready =
      current !== undefined && NodeFS.existsSync(current.entryPath)
        ? current
        : yield* runtimeLock.withPermit(
            Effect.gen(function* () {
              if (materialized !== undefined && NodeFS.existsSync(materialized.entryPath)) {
                return materialized;
              }
              const bytes = yield* loadBundledBytes();
              const buildHash = shortHash(bytes);
              const dir = yield* BunChild.materializeRuntime({
                root: workerRoot,
                buildHash,
                files: { "worker.mjs": bytes },
              }).pipe(
                Effect.catchTags({
                  BunRuntimeWriteError: (error) =>
                    Effect.fail(
                      oniError("internal", "The browser worker files could not be written.", {
                        reason: "io_failed",
                        data: { cause: String(error.cause) },
                      }),
                    ),
                }),
              );
              const next = { dir, entryPath: NodePath.join(dir, "worker.mjs"), buildHash };
              materialized = next;
              return next;
            }),
          );
    yield* BunChild.touchRuntime(ready.dir);
    return { entryPath: ready.entryPath, buildHash: ready.buildHash };
  });

  const workerEnv = (sessionName: string): Readonly<Record<string, string>> => ({
    ...childProcessEnv(hostEnv),
    OBU_HOME: home,
    OBU_SESSION: sessionName,
  });

  const spawnDefaultWorker = Effect.fn("ObuWorkerSessions.spawnDefault")(function* (
    input: SpawnObuWorkerInput,
  ) {
    const binary = yield* bun.executable;
    const entry = yield* ensureWorkerEntry;
    const stderrRing: Array<string> = [];
    const logQueue = yield* Queue.sliding<
      { readonly stream: "stdout" | "stderr"; readonly line: string },
      Cause.Done
    >(256);
    const outDecoder = new NodeStringDecoder.StringDecoder("utf8");
    const errDecoder = new NodeStringDecoder.StringDecoder("utf8");
    let outPending = "";
    let errPending = "";
    const pushOutput = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = (stream === "stdout" ? outDecoder : errDecoder).write(chunk);
      const combined = (stream === "stdout" ? outPending : errPending) + text;
      const lines = combined.split(/\r?\n/);
      const tail = lines.pop() ?? "";
      if (stream === "stdout") outPending = tail;
      else errPending = tail;
      for (const line of lines) {
        if (line.length === 0) continue;
        Queue.offerUnsafe(logQueue, { stream, line });
        if (stream === "stderr") {
          stderrRing.push(line);
          if (stderrRing.length > MAX_STDERR_LINES) stderrRing.shift();
        }
      }
    };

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

    const child = yield* BunChild.spawnBunChild({
      bun: binary,
      args: [
        ...(input.skipKillTreeOnStop ? [] : ["--no-orphans"]),
        "--no-install",
        "--no-env-file",
        entry.entryPath,
      ],
      env: input.env,
      onStdout: (chunk) => pushOutput("stdout", chunk),
      onStderr: (chunk) => pushOutput("stderr", chunk),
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
    yield* Stream.fromQueue(logQueue).pipe(
      Stream.runForEach(({ stream, line }) =>
        Effect.logDebug("obu worker output", {
          stream,
          threadId: input.key.threadId,
          target: input.key.target,
          line,
        }),
      ),
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() => Queue.end(logQueue).pipe(Effect.ignore));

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
      port,
      buildHash: entry.buildHash,
      stderrTail: () => stderrRing.join("\n"),
      close: closePort,
    } satisfies SpawnedObuWorker;
  });

  const spawnWorker = options.spawnWorker ?? spawnDefaultWorker;

  /** Starts one worker, connects PanelCdpHost when on panel, runs Init, and registers Shutdown. */
  const startWorker = Effect.fn("ObuWorkerSessions.startWorker")(function* (input: {
    readonly key: ObuWorkerKey;
    readonly scope?: McpInvocationContext.McpThreadInvocationScope;
    readonly onCrash?: Effect.Effect<void>;
  }) {
    const { key } = input;
    const sessionName = browserUseSessionName(key.threadId);
    const started = yield* Clock.currentTimeMillis;
    const portClosed = yield* Deferred.make<void>();
    let link: IpcLink;
    let closeTransport: (() => void) | undefined;
    let buildHash: string;
    let stderrTail: (() => string) | undefined;

    if (key.target === "panel" && options.spawnWorker === undefined) {
      // Run panel sessions in-process to avoid a Bun child process and Node IPC hops.
      const inProcess = yield* serveWorkerInProcess({ env: workerEnv(sessionName) });
      link = inProcess.serverLink;
      closeTransport = inProcess.close;
      buildHash = shortHash(`in-process:${OBU_CORE_VERSION}`);
      yield* inProcess.shutdownComplete.pipe(
        Effect.andThen(Effect.sync(() => Deferred.doneUnsafe(portClosed, Exit.void))),
        Effect.forkScoped,
      );
    } else {
      const spawned = yield* spawnWorker({
        key,
        home,
        sessionName,
        env: workerEnv(sessionName),
        skipKillTreeOnStop: key.target === "personal",
      });
      buildHash = spawned.buildHash;
      stderrTail = spawned.stderrTail;
      closeTransport = spawned.close;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawned.port.listen({
            message: () => {},
            close: () => {
              Deferred.doneUnsafe(portClosed, Exit.void);
            },
          }),
        ),
        (unlisten) => Effect.sync(unlisten),
      );
      link = yield* makeLink(spawned.port);
    }

    if (key.target === "panel" && input.scope !== undefined) {
      yield* panelCdpHost.attachSession({
        scope: input.scope,
        link,
        allowedCaptureDir: codeModeThreadDirs(config.stateDir, key.threadId).media,
      });
    }

    const clientProtocol = yield* makeClientProtocol(link, "f");
    const rawClient = yield* RpcClient.make(ObuWorkerRpcs).pipe(
      Effect.provideService(RpcClient.Protocol, clientProtocol),
    );

    const initPayload: InitPayload = {
      protocol: OBU_WORKER_PROTOCOL,
      buildHash,
      home,
      sessionName,
      target: key.target,
      ...(key.target === "personal" ? { personal: { port: key.port } } : {}),
      ...(key.chromePath === undefined ? {} : { chromePath: key.chromePath }),
      noActivate: true,
    };
    yield* wrapRpc(rawClient.Init(initPayload)).pipe(
      Effect.mapError((error) => {
        const stderr = stderrTail?.().trim();
        return oniError("unavailable", error.message, {
          reason: "browser_closed",
          data: {
            driverCode: error.code,
            ...(stderr ? { stderr } : {}),
          },
        });
      }),
      Effect.timeoutOption(initTimeout),
      Effect.flatMap((reply) =>
        Effect.fromOption(reply).pipe(
          Effect.mapError(() =>
            oniError("unavailable", "The browser worker did not initialize in time.", {
              reason: "browser_closed",
            }),
          ),
        ),
      ),
      Effect.tapError(() =>
        Effect.gen(function* () {
          yield* FeatureMetrics.sample(
            FeatureMetrics.browserUseWorkerSpawnMs,
            (yield* Clock.currentTimeMillis) - started,
            { target: key.target, outcome: "failed" },
          );
          yield* FeatureMetrics.count(FeatureMetrics.browserUseWorkerExit, {
            target: key.target,
            reason: "init_failed",
          });
        }),
      ),
    );

    yield* FeatureMetrics.sample(
      FeatureMetrics.browserUseWorkerSpawnMs,
      (yield* Clock.currentTimeMillis) - started,
      { target: key.target, outcome: "ok" },
    );

    let stopping = false;
    let crashed = false;
    let exitReason: "released" | "idle" = "idle";
    const markReason = (reason: "released" | "idle") => {
      exitReason = reason;
    };

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        stopping = true;
        Deferred.doneUnsafe(portClosed, Exit.void);
        if (!link.isClosed()) {
          const shutdown = yield* rawClient
            .Shutdown()
            .pipe(Effect.timeoutOption(shutdownTimeout), Effect.result);
          if (Result.isFailure(shutdown) || Option.isNone(shutdown.success)) {
            closeTransport?.();
          }
        }
        if (!crashed) {
          yield* FeatureMetrics.count(FeatureMetrics.browserUseWorkerExit, {
            target: key.target,
            reason: exitReason,
          });
        }
      }),
    );

    if (input.onCrash !== undefined) {
      const onCrash = input.onCrash;
      yield* Deferred.await(portClosed).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (stopping) return Effect.void;
            crashed = true;
            return onCrash;
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }

    return {
      client: makeWorkerClient(rawClient),
      closed: () => link.isClosed(),
      markReason,
    } satisfies LiveWorker;
  });

  let invalidateWorker: (workerKey: WorkerKey) => Effect.Effect<void> = () => Effect.void;

  const spawnPooled = Effect.fn("ObuWorkerSessions.spawn")(function* (workerKey: WorkerKey) {
    const { key, scope } = workerKey;
    const owner = {};
    let live: LiveWorker | undefined;

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (heldByThread.get(key.threadId)?.owner === owner) heldByThread.delete(key.threadId);
      }),
    );

    live = yield* startWorker({
      key,
      scope,
      onCrash: Effect.gen(function* () {
        yield* FeatureMetrics.count(FeatureMetrics.browserUseWorkerExit, {
          target: key.target,
          reason: "crashed",
        });
        yield* threadLocks.withLock(
          key.threadId,
          Effect.suspend(() => {
            const held = heldByThread.get(key.threadId);
            if (held?.owner !== owner) return Effect.void;
            heldByThread.delete(key.threadId);
            return invalidateWorker(held.key);
          }),
        );
      }),
    });

    heldByThread.set(key.threadId, {
      key: workerKey,
      owner,
      client: live.client,
      closed: live.closed,
      markReason: live.markReason,
    });
    return live;
  });

  const workers = yield* RcMap.make({ lookup: spawnPooled, idleTimeToLive });
  invalidateWorker = (workerKey) => RcMap.invalidate(workers, workerKey);

  const acquire: ObuWorkerSessions["Service"]["acquire"] = Effect.fn("ObuWorkerSessions.acquire")(
    function* (input) {
      const key: ObuWorkerKey = {
        threadId: input.scope.thread.threadId,
        target: input.target,
        port: input.port,
        hostAssignmentKey:
          input.target === "panel" ? PreviewAutomationBroker.hostAssignmentKey(input.scope) : "",
        chromePath: input.chromePath,
      };
      const wanted = new WorkerKey(key, input.scope);
      return yield* threadLocks.withLock(
        key.threadId,
        Effect.gen(function* () {
          const held = heldByThread.get(key.threadId);
          if (held !== undefined && held.key.id !== wanted.id) {
            held.markReason("released");
            heldByThread.delete(key.threadId);
            yield* RcMap.invalidate(workers, held.key);
          }
          const entry = yield* RcMap.get(workers, wanted);
          if (!entry.closed()) return entry.client;
          // The worker exited since it was cached: start a fresh one.
          yield* RcMap.invalidate(workers, wanted);
          return (yield* RcMap.get(workers, wanted)).client;
        }),
      );
    },
  );

  const release: ObuWorkerSessions["Service"]["release"] = Effect.fn("ObuWorkerSessions.release")(
    function* (threadId) {
      yield* threadLocks.withLock(
        threadId,
        Effect.suspend(() => {
          const held = heldByThread.get(threadId);
          if (held === undefined) return Effect.void;
          held.markReason("released");
          heldByThread.delete(threadId);
          return RcMap.invalidate(workers, held.key);
        }),
      );
    },
  );

  const closeOwnTabs: ObuWorkerSessions["Service"]["closeOwnTabs"] = Effect.fn(
    "ObuWorkerSessions.closeOwnTabs",
  )(function* (threadId, { forget, port = null }) {
    const sessionName = browserUseSessionName(threadId);
    const sessionDir = path.join(home, "agent-sessions", sessionName);
    yield* threadLocks.withLock(
      threadId,
      Effect.gen(function* () {
        const held = heldByThread.get(threadId);
        let closedViaLive = false;
        if (held !== undefined) {
          if (!held.closed()) {
            yield* held.client
              .CloseOwnTabs({ forget })
              .pipe(Effect.timeoutOption(CLOSE_TABS_TIMEOUT), Effect.ignore);
            closedViaLive = true;
          }
          held.markReason("released");
          heldByThread.delete(threadId);
          yield* RcMap.invalidate(workers, held.key);
        }
        const hasSessionDir = !closedViaLive
          ? yield* fs.exists(sessionDir).pipe(Effect.orElseSucceed(() => false))
          : false;
        if (hasSessionDir) {
          const canSpawn =
            options.spawnWorker !== undefined || (yield* bun.state).state === "installed";
          if (canSpawn) {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const temp = yield* startWorker({
                  key: {
                    threadId,
                    target: "personal",
                    port,
                    hostAssignmentKey: "",
                    chromePath: undefined,
                  },
                });
                temp.markReason("released");
                yield* temp.client
                  .CloseOwnTabs({ forget })
                  .pipe(Effect.timeoutOption(CLOSE_TABS_TIMEOUT), Effect.ignore);
              }),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not close browser use session tabs.", { threadId, cause }),
              ),
            );
          }
        }
        if (forget) {
          yield* fs.remove(sessionDir, { recursive: true, force: true }).pipe(Effect.ignore);
        }
      }),
    );
  });

  return ObuWorkerSessions.of({ acquire, release, closeOwnTabs });
});

export const layer = Layer.effect(ObuWorkerSessions, make());
