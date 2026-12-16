import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  CLIENT_VERSION_HEADER,
  type AuthEnvironmentScope,
  type ManagedPolicySummary,
} from "@onicode/contracts";
import packageJson from "../../package.json" with { type: "json" };
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A server with production's WebSocket options.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Set<NodeNet.Socket> }>((resolve) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            onConnection(socket);
          });
          server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
        }),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ server }) => ({ port: (server.address() as NodeNet.AddressInfo).port })));

/** Serves the tunnel route with real settings, auth, and session store over SQLite. */
const serveTunnel = (options?: {
  readonly enablePreviewTunnel?: boolean;
  readonly managedPolicy?: ManagedPolicySummary;
}) =>
  Effect.gen(function* () {
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "oni-preview-tunnel-",
    }).pipe(Layer.provide(layerNode));
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerSecretStore),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provideMerge(layerDatabase),
      Layer.provide(layerNode),
    );
    const settingsLayer = ServerSettings.layerTest(
      { enablePreviewTunnel: options?.enablePreviewTunnel ?? true },
      options?.managedPolicy,
    );
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        // As in production, so the route has to turn compression down itself.
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provideMerge(PreviewTunnel.layer.pipe(Layer.provideMerge(settingsLayer))),
        Layer.provideMerge(layerAuth),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const settings = Context.get(services, ServerSettings.ServerSettingsService);
    const origin = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    const ticketFor = (
      scopes: ReadonlyArray<AuthEnvironmentScope> = [
        AuthOrchestrationReadScope,
        AuthTerminalOperateScope,
      ],
    ) =>
      Effect.gen(function* () {
        const session = yield* auth.issueSession({ scopes });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        return { sessionId: session.sessionId, ticket: Redacted.value(ticket) };
      });
    return {
      origin: `ws://${origin.host}`,
      port: Number(origin.port),
      auth,
      settings,
      ticketFor,
    };
  });

const openTunnel = (url: string, clientVersion: string | null = packageJson.version) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new NodeWS.WebSocket(
          url,
          clientVersion === null
            ? undefined
            : { headers: { [CLIENT_VERSION_HEADER]: clientVersion } },
        ),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );

/** How the route turned down a tunnel: its status, and whether it marked the port as the reason. */
const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; portRefused: boolean }>((resolve, reject) => {
        client.on("unexpected-response", (_request, response) =>
          resolve({
            status: response.statusCode,
            portRefused:
              response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
          }),
        );
        client.on("open", () => reject(new Error("tunnel opened")));
        client.on("error", reject);
      }),
  );

it.effect("pipes bytes both ways between the WebSocket and the loopback port", () =>
  Effect.gen(function* () {
    const upstreamReceived: number[] = [];
    const upstream = yield* listen((socket) => {
      socket.write(Uint8Array.of(0x10, 0x11));
      socket.on("data", (chunk: Buffer) => {
        upstreamReceived.push(...chunk);
        socket.write(Buffer.concat([Uint8Array.of(0xee), chunk]));
      });
    });
    const tunnel = yield* serveTunnel();
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    const clientReceived: number[] = [];
    const done = Promise.withResolvers<void>();
    client.on("error", done.reject);
    client.on("message", (data: Buffer) => {
      clientReceived.push(...data);
      if (clientReceived.length === 2) client.send(Uint8Array.of(0x01, 0x02, 0x03));
      if (clientReceived.length === 6) done.resolve();
    });
    yield* Effect.promise(() => done.promise);
    // Compression would queue frames past the TCP buffer that backpressure watches.
    expect(client.extensions).toBe("");
    expect(upstreamReceived).toEqual([0x01, 0x02, 0x03]);
    expect(clientReceived).toEqual([0x10, 0x11, 0xee, 0x01, 0x02, 0x03]);
  }),
);

it.effect.each([
  { case: "the server's own port", target: "self", ticket: "operator", portRefused: true },
  {
    case: "a session without terminal:operate",
    target: "listed",
    ticket: "reader",
    portRefused: false,
  },
] as const)("refuses $case with 403 before dialling", ({ target, ticket, portRefused }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const countDial = (socket: NodeNet.Socket) => {
      dialled++;
      socket.destroy();
    };
    const listed = yield* listen(countDial);
    const tunnel = yield* serveTunnel();
    const { ticket: issued } = yield* tunnel.ticketFor(
      ticket === "reader"
        ? [AuthOrchestrationReadScope]
        : [AuthOrchestrationReadScope, AuthTerminalOperateScope],
    );
    const port = { listed: listed.port, self: tunnel.port }[target];
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${port}&wsTicket=${issued}`,
    );
    expect(yield* refusal(client)).toEqual({ status: 403, portRefused });
    expect(dialled).toBe(0);
  }),
);

it.effect.each([
  { case: "an IPv6 loopback address", host: "::1", status: 404 },
  { case: "a non-loopback address", host: "192.168.1.20", status: 400 },
] as const)(
  "never dials 127.0.0.1 for $case, even when a server listens there",
  ({ host, status }) =>
    Effect.gen(function* () {
      let dialled = 0;
      const listed = yield* listen((socket) => {
        dialled++;
        socket.destroy();
      });
      const tunnel = yield* serveTunnel();
      const { ticket } = yield* tunnel.ticketFor();
      const client = yield* openTunnel(
        `${tunnel.origin}/api/preview/tunnel?port=${listed.port}&host=${encodeURIComponent(host)}&wsTicket=${ticket}`,
      );
      expect((yield* refusal(client)).status).toBe(status);
      expect(dialled).toBe(0);
    }),
);

it.effect("closes an open tunnel when its session is revoked", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const tunnel = yield* serveTunnel();
    const { sessionId, ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* tunnel.auth.revokeSession(sessionId);
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);

it.effect.each([
  { case: "the setting", enabled: false, policy: undefined },
  {
    case: "a policy, whatever the setting",
    enabled: true,
    policy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { previewTunnel: false },
    } satisfies ManagedPolicySummary,
  },
])("refuses every tunnel with 403 when $case turns it off", ({ enabled, policy }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const listed = yield* listen((socket) => {
      dialled++;
      socket.destroy();
    });
    const tunnel = yield* serveTunnel({
      enablePreviewTunnel: enabled,
      ...(policy === undefined ? {} : { managedPolicy: policy }),
    });
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${listed.port}&wsTicket=${ticket}`,
    );
    const status = yield* Effect.promise(
      () =>
        new Promise<{ status: number | undefined; disabled: boolean }>((resolve, reject) => {
          client.on("unexpected-response", (_request, response) =>
            resolve({
              status: response.statusCode,
              disabled:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
            }),
          );
          client.on("open", () => reject(new Error("tunnel opened")));
          client.on("error", reject);
        }),
    );
    expect(status).toEqual({ status: 403, disabled: true });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when the setting turns it off", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const tunnel = yield* serveTunnel();
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* tunnel.settings.updateSettings({ enablePreviewTunnel: false });
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);
