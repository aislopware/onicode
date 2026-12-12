// oxlint-disable effecttsgo/node-builtin-import -- Runs the single node:http server (HTTP + raw ws + PROXY v2) and optional metrics listener.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { type WebSocket, WebSocketServer } from "ws";

import { AgentRegistry } from "./AgentRegistry.ts";
import { AuditShipper } from "./AuditShipper.ts";
import * as ErrorEnvelope from "./ErrorEnvelope.ts";
import { FarmMetrics, PROM_CONTENT_TYPE, renderPrometheus } from "./FarmMetrics.ts";
import * as HeadAndAllow from "./HeadAndAllow.ts";
import { HubConfig } from "./HubConfig.ts";
import { HubHttpApiLayer } from "./HubHttpApi.ts";
import { HubRawRouterLayer } from "./HubRawRouter.ts";
import { LeaseAllocator } from "./LeaseAllocator.ts";
import { LeaseStore } from "./LeaseStore.ts";
import * as ProxyV2Listener from "./ProxyV2Listener.ts";
import * as TailnetGate from "./TailnetGate.ts";
import { nowSeconds } from "./util.ts";
import { registerUpgrade } from "./WsConn.ts";

const GLOBAL_WS_MAX_PAYLOAD = 64 << 20;

export class HubListenError extends Schema.TaggedError<HubListenError>()("HubListenError", {
  listen: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `hub listen ${this.listen}: ${this.reason}`;
  }
}

export interface BoundAddress {
  readonly host: string;
  readonly port: number;
}

export type HubHttpApp = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>;

/** Renders Prometheus exposition text from the hub's current state. */
export const renderHubMetrics = Effect.fn("HubServer.renderMetrics")(function* (startedAt: number) {
  const config = yield* HubConfig;
  const leases = yield* LeaseStore;
  const registry = yield* AgentRegistry;
  const allocator = yield* LeaseAllocator;
  const shipper = yield* AuditShipper;
  const metrics = yield* FarmMetrics;

  const now = yield* nowSeconds;
  const activeHolders = yield* leases.activeHolders;
  const devices = yield* registry.snapshotDevices;
  const connectedAgents = yield* registry.connectedMetrics;
  const drainedAgents = yield* registry.drainedAgentIds;
  const queueLength = yield* allocator.queueLen;
  const counters = yield* metrics.snapshot;
  const vlogsEnabled = config.victorialogs !== undefined;
  const vlogsBacklog = vlogsEnabled ? yield* shipper.backlog : undefined;

  return renderPrometheus({
    version: config.version,
    uptimeSeconds: Math.max(now - startedAt, 0),
    configuredAgents: config.agents.map((agent) => agent.id),
    connectedAgents,
    drainedAgents,
    devices: [...devices.values()],
    activeDeviceIds: new Set(activeHolders.keys()),
    queueLength,
    vlogsEnabled,
    vlogsBacklog,
    counters,
  });
});

/** Builds the complete composed hub HTTP Effect (API + raw routes + HeadAndAllow + TailnetGate + ErrorEnvelope). */
export const makeHubApp = Effect.gen(function* () {
  const config = yield* HubConfig;
  const routesLayer = Layer.mergeAll(HubHttpApiLayer, HubRawRouterLayer).pipe(
    Layer.provide(NodeHttpServer.layerHttpServices),
  );
  const routerApp = yield* HttpRouter.toHttpEffect(routesLayer);
  const composed: HubHttpApp = routerApp.pipe(
    HeadAndAllow.middleware,
    TailnetGate.middleware(config.tailnetOnly),
    ErrorEnvelope.middleware,
  );
  return composed;
});

const bindNodeServer = Effect.fn("HubServer.bindNodeServer")(function* (
  server: NodeHttp.Server,
  listen: string,
): Effect.fn.Return<BoundAddress, HubListenError, Scope.Scope> {
  const parsed = ProxyV2Listener.parseListen(listen);
  if (parsed === undefined) {
    return yield* new HubListenError({ listen, reason: "expected host:port" });
  }
  const [host, port] = parsed;
  const sockets = new Set<NodeNet.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  yield* Effect.acquireRelease(
    Effect.callback<void, HubListenError>((resume) => {
      const onError = (cause: Error) =>
        resume(Effect.fail(new HubListenError({ listen, reason: "bind failed", cause })));
      server.once("error", onError);
      server.listen(port, host, () => {
        server.removeListener("error", onError);
        resume(Effect.void);
      });
    }),
    () =>
      Effect.sync(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      }),
  );

  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new HubListenError({ listen, reason: "could not determine bound address" });
  }
  return { host: address.address, port: address.port };
});

/**
 * Owns the live HTTP/WebSocket server, optional `proxy_listen` (PROXY v2), and optional
 * unauthenticated `metrics_listen` server.
 */
export class HubServer extends Context.Service<
  HubServer,
  {
    readonly listenAddress: BoundAddress;
    readonly proxyAddress: BoundAddress | undefined;
    readonly metricsAddress: BoundAddress | undefined;
    readonly httpApp: HubHttpApp;
    readonly renderMetrics: Effect.Effect<string>;
  }
>()("@onicode/devicefarm-core/hub/HubServer") {
  static readonly layer = Layer.effect(
    HubServer,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const scope = yield* Effect.scope;
      const startedAt = yield* nowSeconds;
      const httpApp = yield* makeHubApp;
      const renderMetricsEff = renderHubMetrics(startedAt);
      const metricsServices = yield* Effect.context<Effect.Services<typeof renderMetricsEff>>();
      const renderMetrics: Effect.Effect<string> = Effect.provide(
        renderMetricsEff,
        metricsServices,
      );

      const httpServer = NodeHttp.createServer({
        requestTimeout: 0,
        headersTimeout: 60_000,
      });
      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: GLOBAL_WS_MAX_PAYLOAD,
      });
      const activeSockets = new Set<WebSocket>();

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const ws of activeSockets) {
            try {
              ws.terminate();
            } catch {}
          }
          activeSockets.clear();
          wss.close();
        }),
      );

      const interruptibleApp = Effect.interruptible(httpApp);
      const requestHandler = yield* NodeHttpServer.makeHandler(interruptibleApp, { scope });
      const upgradeHandler = yield* NodeHttpServer.makeUpgradeHandler(
        Effect.succeed(wss),
        interruptibleApp,
        { scope },
      );

      httpServer.on("request", requestHandler);
      httpServer.on("upgrade", (req, socket, head) => {
        registerUpgrade(req, { wss, request: req, socket, head, activeSockets });
        upgradeHandler(req, socket, head);
      });

      const listenAddress = yield* bindNodeServer(httpServer, config.listen);

      const proxyAddress =
        config.proxyListen === undefined
          ? undefined
          : yield* ProxyV2Listener.make(config.proxyListen, httpServer);

      let metricsAddress: BoundAddress | undefined = undefined;
      if (config.metricsListen !== undefined) {
        const runtimeContext = yield* Effect.context<never>();
        const metricsServer = NodeHttp.createServer({
          requestTimeout: 30_000,
          headersTimeout: 10_000,
        });
        metricsServer.on("request", (req, res) => {
          const url = req.url ?? "/";
          const path = url.includes("?") ? url.slice(0, url.indexOf("?")) : url;
          const method = (req.method ?? "GET").toUpperCase();
          if (method !== "GET" && method !== "HEAD") {
            res.writeHead(405, { allow: "GET,HEAD" });
            res.end();
            return;
          }
          if (path === "/healthz") {
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end(method === "HEAD" ? undefined : "ok");
            return;
          }
          if (path === "/metrics") {
            const eff = renderMetrics.pipe(
              Effect.tap((body) =>
                Effect.sync(() => {
                  if (res.writableEnded) return;
                  res.writeHead(200, { "content-type": PROM_CONTENT_TYPE });
                  res.end(method === "HEAD" ? undefined : body);
                }),
              ),
              Effect.catchCause(() =>
                Effect.sync(() => {
                  if (!res.writableEnded) {
                    res.writeHead(500);
                    res.end();
                  }
                }),
              ),
            );
            Fiber.runIn(Effect.runForkWith(runtimeContext)(eff), scope);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        metricsAddress = yield* bindNodeServer(metricsServer, config.metricsListen);
      }

      return HubServer.of({
        listenAddress,
        proxyAddress,
        metricsAddress,
        httpApp,
        renderMetrics,
      });
    }),
  );
}
