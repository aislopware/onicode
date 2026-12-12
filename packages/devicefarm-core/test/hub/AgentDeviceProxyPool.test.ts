// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-fetch-in-effect -- Live proxy pooling test uses native fetch and raw WebSockets against HubServer.
import * as NodeHttp from "node:http";

import type { AgentMsg, HubMsg } from "@onicode/devicefarm-contracts/agentProtocol";
import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import { TailscaleWhoisCache } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { type RawData, WebSocket } from "ws";

import {
  AgentDeviceProxy,
  isKeepAliveEligible,
  POOL_IDLE_TTL_MS,
  POOL_MAX_IDLE_PER_LEASE,
} from "../../src/hub/AgentDeviceProxy.ts";
import { AgentRegistry, STALE_STATE_TTL_SECS } from "../../src/hub/AgentRegistry.ts";
import * as FarmDb from "../../src/hub/FarmDb.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { HubServer } from "../../src/hub/HubServer.ts";
import { LeaseAllocator } from "../../src/hub/LeaseAllocator.ts";
import { LeaseLifecycle } from "../../src/hub/LeaseLifecycle.ts";
import { LeaseSignals } from "../../src/hub/LeaseSignals.ts";
import type { LeaseRow, Principal } from "../../src/hub/model.ts";
import { StreamBroker } from "../../src/hub/StreamBroker.ts";
import { sha256Hex } from "../../src/hub/util.ts";
import type { WsCloseInfo, WsConn, WsMessage } from "../../src/hub/WsConn.ts";

const emptyWhoisLayer = Layer.succeed(TailscaleWhoisCache, {
  whois: () => Effect.succeedNone,
  invalidate: () => Effect.void,
  invalidateAll: Effect.void,
});

const rawToBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
};

const makeDevice = (id: string): DeviceInfo => ({
  id,
  platform: "android",
  kind: "real",
  driver: "android-usb",
  serial: `SER-${id}`,
  model: "Pixel 9",
  name: id,
  os_version: "15.0",
  state: "ready",
  tags: [],
  capabilities: { adb: true, agent_device: true, stream: true, mjpeg: true, screenshot: true },
  props: {},
});

const handleKeepAliveAdTunnel = (
  ws: WebSocket,
  onRequest: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  }) => {
    readonly status: number;
    readonly body: unknown;
    readonly closeAfter?: boolean;
    readonly dropBeforeReply?: boolean;
  },
) => {
  let buf = Buffer.alloc(0);
  ws.on("message", (data) => {
    buf = Buffer.concat([buf, Buffer.from(rawToBytes(data))]);
    while (true) {
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const headStr = buf.subarray(0, sep).toString("utf8");
      const lines = headStr.split("\r\n");
      const [method = "GET", path = "/"] = (lines[0] ?? "").split(" ");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).toLowerCase()] = line.slice(idx + 1).trim();
      }
      const contentLen = Number(headers["content-length"] ?? "0");
      const bodyStart = sep + 4;
      if (buf.length < bodyStart + contentLen) return;
      const body = buf.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
      buf = buf.subarray(bodyStart + contentLen);

      const reply = onRequest({ method, path, headers, body });
      if (reply.dropBeforeReply) {
        ws.terminate();
        return;
      }
      const replyBytes = Buffer.from(JSON.stringify(reply.body), "utf8");
      const conn = reply.closeAfter ? "close" : "keep-alive";
      const rawResp = Buffer.concat([
        Buffer.from(
          `HTTP/1.1 ${reply.status} OK\r\nContent-Type: application/json\r\nContent-Length: ${replyBytes.length}\r\nConnection: ${conn}\r\n\r\n`,
          "utf8",
        ),
        replyBytes,
      ]);
      if (reply.closeAfter) {
        ws.send(rawResp, { binary: true }, () => ws.close(1000, ""));
        return;
      }
      ws.send(rawResp, { binary: true });
    }
  });
};

describe("isKeepAliveEligible", () => {
  it("allows framed HTTP/1.1 keep-alive responses and rejects close-delimited or Connection: close", () => {
    expect(POOL_IDLE_TTL_MS).toBe(60_000);
    expect(POOL_MAX_IDLE_PER_LEASE).toBe(4);

    expect(
      isKeepAliveEligible({
        method: "POST",
        requestConnection: "keep-alive",
        responseStatus: 200,
        responseHttpVersion: "1.1",
        responseHeaders: { "content-length": "12", connection: "keep-alive" },
      }),
    ).toBe(true);

    expect(
      isKeepAliveEligible({
        method: "POST",
        requestConnection: "keep-alive",
        responseStatus: 200,
        responseHttpVersion: "1.1",
        responseHeaders: { "transfer-encoding": "chunked" },
      }),
    ).toBe(true);

    expect(
      isKeepAliveEligible({
        method: "GET",
        requestConnection: "keep-alive",
        responseStatus: 204,
        responseHttpVersion: "1.1",
        responseHeaders: {},
      }),
    ).toBe(true);

    expect(
      isKeepAliveEligible({
        method: "POST",
        requestConnection: "keep-alive",
        responseStatus: 200,
        responseHttpVersion: "1.1",
        responseHeaders: {},
      }),
    ).toBe(false);

    expect(
      isKeepAliveEligible({
        method: "POST",
        requestConnection: "close",
        responseStatus: 200,
        responseHttpVersion: "1.1",
        responseHeaders: { "content-length": "12" },
      }),
    ).toBe(false);

    expect(
      isKeepAliveEligible({
        method: "POST",
        requestConnection: "keep-alive",
        responseStatus: 200,
        responseHttpVersion: "1.1",
        responseHeaders: { "content-length": "12", connection: "close" },
      }),
    ).toBe(false);

    expect(
      isKeepAliveEligible({
        method: "GET",
        requestConnection: "keep-alive",
        responseStatus: 200,
        responseHttpVersion: "1.0",
        responseHeaders: { "content-length": "12" },
      }),
    ).toBe(false);

    expect(
      isKeepAliveEligible({
        method: "GET",
        requestConnection: "keep-alive",
        responseStatus: 101,
        responseHttpVersion: "1.1",
        responseHeaders: { upgrade: "websocket", connection: "Upgrade" },
      }),
    ).toBe(false);

    expect(
      isKeepAliveEligible({
        method: "GET",
        requestConnection: "keep-alive",
        responseStatus: 101,
        responseHttpVersion: "1.1",
        responseHeaders: { "content-length": "0" },
      }),
    ).toBe(false);
  });
});

describe("AgentDeviceProxy persistent tunnel pooling", () => {
  it.live(
    "reuses one keep-alive tunnel across sequential RPCs, retries stale GETs, handles legacy close, and evicts on lease end & agent disconnect",
    () =>
      Effect.gen(function* () {
        const userTok = "user-pool-tok";
        const agentTok = "agent-pool-tok";
        const cfg: HubConfig.HubConfig["Service"] = {
          ...HubConfig.defaults("0.99.0-pool"),
          listen: "127.0.0.1:0",
          db: ":memory:",
          agents: [{ id: "agent-p", tokenSha256: sha256Hex(agentTok) }],
          tokens: [
            {
              name: "alice",
              sha256: sha256Hex(userTok),
              admin: true,
              role: undefined,
              maxLeases: undefined,
              maxMinutes: undefined,
            },
          ],
        };

        const layer = HubServer.layer.pipe(
          Layer.provideMerge(Hub.coreLayer),
          Layer.provideMerge(
            Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhoisLayer),
          ),
        );

        yield* Effect.gen(function* () {
          const server = yield* HubServer;
          const proxy = yield* AgentDeviceProxy;
          const registry = yield* AgentRegistry;
          const base = `http://127.0.0.1:${server.listenAddress.port}`;

          let openStreamCount = 0;
          let closeMode = false;
          let dropNextGet = false;
          let dropNextPost = false;
          let droppedPostCount = 0;
          const streamSockets: Array<WebSocket> = [];
          const seenConnHeaders: Array<string | undefined> = [];
          const seenGetContentLengths: Array<string | undefined> = [];
          let streamClosedDeferred = yield* Deferred.make<void>();

          const connectAgent = () =>
            new Promise<WebSocket>((resolve, reject) => {
              const ws = new WebSocket(
                `ws://127.0.0.1:${server.listenAddress.port}/agent/connect`,
                { headers: { authorization: `Bearer ${agentTok}` } },
              );
              ws.once("error", reject);
              ws.once("open", () => {
                ws.removeListener("error", reject);
                const hello: AgentMsg = {
                  type: "hello",
                  agent_id: "agent-p",
                  hostname: "pool.local",
                  version: "0.99.0",
                  agent_device_version: "0.21.50",
                  capabilities: {
                    adb: true,
                    agent_device: true,
                    stream: true,
                    mjpeg: true,
                    screenshot: true,
                  },
                  catalog: [],
                };
                ws.send(JSON.stringify(hello));
                ws.send(
                  JSON.stringify({
                    type: "inventory",
                    devices: [makeDevice("dev-pool")],
                    catalog: [],
                  } satisfies AgentMsg),
                );
                resolve(ws);
              });
              ws.on("message", (data) => {
                const msg = JSON.parse(Buffer.from(rawToBytes(data)).toString("utf8")) as HubMsg;
                if (msg.type === "lease_start") {
                  ws.send(
                    JSON.stringify({
                      type: "lease_ready",
                      lease_id: msg.lease_id,
                      ok: true,
                      error: null,
                      agent_device_token: `ad-${msg.lease_id}`,
                    } satisfies AgentMsg),
                  );
                } else if (msg.type === "open_stream" && msg.kind.kind === "agent_device") {
                  openStreamCount += 1;
                  const streamWs = new WebSocket(
                    `ws://127.0.0.1:${server.listenAddress.port}/agent/stream/${msg.stream_id}`,
                    { headers: { authorization: `Bearer ${agentTok}` } },
                  );
                  streamSockets.push(streamWs);
                  streamWs.once("close", () => {
                    Deferred.doneUnsafe(streamClosedDeferred, Effect.void);
                  });
                  streamWs.once("open", () => {
                    handleKeepAliveAdTunnel(streamWs, (req) => {
                      seenConnHeaders.push(req.headers.connection);
                      if (req.method === "GET") {
                        seenGetContentLengths.push(req.headers["content-length"]);
                      }
                      if (dropNextGet && req.method === "GET") {
                        dropNextGet = false;
                        return { status: 200, body: {}, dropBeforeReply: true };
                      }
                      if (dropNextPost && req.method === "POST") {
                        dropNextPost = false;
                        droppedPostCount += 1;
                        return { status: 200, body: {}, dropBeforeReply: true };
                      }
                      return {
                        status: 200,
                        body: { ok: true, path: req.path, stream: openStreamCount },
                        closeAfter: closeMode,
                      };
                    });
                  });
                }
              });
            });

          const closeWs = (ws: WebSocket) =>
            new Promise<void>((resolve) => {
              if (ws.readyState === WebSocket.CLOSED) {
                resolve();
                return;
              }
              ws.once("close", () => resolve());
              ws.close(1000, "");
            });

          const agent1 = yield* Effect.promise(() => connectAgent());
          yield* Effect.addFinalizer(() => Effect.promise(() => closeWs(agent1)));

          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const r = await fetch(`${base}/v1/devices`, {
                    headers: { authorization: `Bearer ${userTok}` },
                  });
                  return ((await r.json()) as Array<{ online: boolean }>).some((d) => d.online);
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(true),
          );

          const createLease = (leaseId: string) =>
            Effect.promise(async () => {
              const resp = await fetch(`${base}/v1/leases`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${userTok}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  device: "dev-pool",
                  agent_device: true,
                  lease_id: leaseId,
                }),
              });
              expect(resp.status).toBe(200);
              return (await resp.json()) as { id: string; access: { agent_device_token: string } };
            });

          const callRpc = (leaseId: string, token: string, id: number) =>
            Effect.promise(async () => {
              const resp = await fetch(`${base}/v1/leases/${leaseId}/agent-device/rpc`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  method: "agent_device.command",
                  params: { command: "snapshot" },
                }),
              });
              expect(resp.status).toBe(200);
              return (await resp.json()) as { ok: boolean; stream: number };
            });

          // 1. Three sequential RPCs reuse a single keep-alive tunnel (1 open_stream total).
          const l1 = yield* createLease("lease-keepalive");
          const r1 = yield* callRpc(l1.id, l1.access.agent_device_token, 1);
          const r2 = yield* callRpc(l1.id, l1.access.agent_device_token, 2);
          const r3 = yield* callRpc(l1.id, l1.access.agent_device_token, 3);
          expect(r1.stream).toBe(1);
          expect(r2.stream).toBe(1);
          expect(r3.stream).toBe(1);
          expect(openStreamCount).toBe(1);
          expect(seenConnHeaders.every((h) => h === "keep-alive")).toBe(true);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(1);

          // 1b. GET with stray Content-Length strips it and keeps the pooled tunnel synchronized.
          const strayGet = yield* Effect.promise(
            () =>
              new Promise<{
                readonly status: number;
                readonly body: { ok: boolean; stream: number };
              }>((resolve, reject) => {
                const req = NodeHttp.request(
                  {
                    hostname: "127.0.0.1",
                    port: server.listenAddress.port,
                    method: "GET",
                    path: `/v1/leases/${l1.id}/agent-device/artifacts/stray-cl`,
                    agent: false,
                    headers: {
                      authorization: `Bearer ${l1.access.agent_device_token}`,
                      "content-length": "50",
                      connection: "keep-alive",
                    },
                  },
                  (res) => {
                    const chunks: Array<Buffer> = [];
                    res.on("data", (chunk: Buffer | string) => {
                      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
                    });
                    res.once("error", reject);
                    res.once("end", () => {
                      res.socket?.destroy();
                      resolve({
                        status: res.statusCode ?? 0,
                        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                          ok: boolean;
                          stream: number;
                        },
                      });
                    });
                  },
                );
                req.once("error", reject);
                req.end("x".repeat(50));
              }),
          );
          expect(strayGet.status).toBe(200);
          expect(strayGet.body.ok).toBe(true);
          expect(strayGet.body.stream).toBe(1);
          expect(seenGetContentLengths).toEqual([undefined]);
          const r4 = yield* callRpc(l1.id, l1.access.agent_device_token, 4);
          expect(r4.stream).toBe(1);
          expect(openStreamCount).toBe(1);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(1);

          // 2. Stale pooled tunnel dropping before response on idempotent GET transparently retries once.
          dropNextGet = true;
          const artResp = yield* Effect.promise(async () => {
            const resp = await fetch(`${base}/v1/leases/${l1.id}/agent-device/artifacts/shot-1`, {
              headers: { authorization: `Bearer ${l1.access.agent_device_token}` },
            });
            expect(resp.status).toBe(200);
            return (await resp.json()) as { ok: boolean; stream: number };
          });
          expect(artResp.ok).toBe(true);
          expect(artResp.stream).toBe(2);
          expect(openStreamCount).toBe(2);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(1);

          // 2b. Non-idempotent POST dropping mid-flight on a pooled tunnel does NOT retry.
          dropNextPost = true;
          const droppedPostStatus = yield* Effect.promise(async () => {
            const resp = await fetch(`${base}/v1/leases/${l1.id}/agent-device/rpc`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${l1.access.agent_device_token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 5,
                method: "agent_device.command",
                params: { command: "snapshot" },
              }),
            });
            return resp.status;
          });
          expect(droppedPostStatus).toBe(502);
          expect(droppedPostCount).toBe(1);
          expect(openStreamCount).toBe(2);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(0);
          const r5 = yield* callRpc(l1.id, l1.access.agent_device_token, 6);
          expect(r5.stream).toBe(3);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(1);

          // 3. Releasing the lease immediately evicts & closes the pooled idle stream.
          streamClosedDeferred = yield* Deferred.make<void>();
          const activeStreamWs = streamSockets[streamSockets.length - 1]!;
          if (activeStreamWs.readyState !== WebSocket.CLOSED) {
            activeStreamWs.once("close", () =>
              Deferred.doneUnsafe(streamClosedDeferred, Effect.void),
            );
          } else {
            Deferred.doneUnsafe(streamClosedDeferred, Effect.void);
          }
          const rel1 = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${l1.id}`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${userTok}` },
            }),
          );
          expect(rel1.status).toBe(200);
          yield* Deferred.await(streamClosedDeferred);
          expect(yield* proxy.idleTunnelCount(l1.id)).toBe(0);

          // 4. Legacy agent sending Connection: close is never pooled; each request opens cleanly.
          closeMode = true;
          const l2 = yield* createLease("lease-legacy");
          const beforeLegacy = openStreamCount;
          const leg1 = yield* callRpc(l2.id, l2.access.agent_device_token, 10);
          const leg2 = yield* callRpc(l2.id, l2.access.agent_device_token, 11);
          expect(leg1.stream).toBe(beforeLegacy + 1);
          expect(leg2.stream).toBe(beforeLegacy + 2);
          expect(yield* proxy.idleTunnelCount(l2.id)).toBe(0);

          // 5. Disconnecting the agent immediately evicts pooled idle streams for that agent.
          closeMode = false;
          yield* callRpc(l2.id, l2.access.agent_device_token, 12);
          expect(yield* proxy.idleTunnelCount(l2.id)).toBe(1);
          const agentDisconnected = yield* Deferred.make<void>();
          yield* registry.onDisconnect(() =>
            Deferred.succeed(agentDisconnected, undefined).pipe(Effect.asVoid),
          );
          yield* Effect.promise(() => closeWs(agent1));
          yield* Deferred.await(agentDisconnected);
          expect(yield* proxy.idleTunnelCount(l2.id)).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "does not retry a non-idempotent POST once ws.send is invoked on a pooled tunnel that errors mid-flight",
    () =>
      Effect.gen(function* () {
        let openStreamCalls = 0;
        let postSendCalls = 0;
        let failNextSend = false;

        const makeFakeWsConn = () =>
          Effect.gen(function* () {
            openStreamCalls += 1;
            const messages = yield* Queue.bounded<WsMessage, Cause.Done>(16);
            const heartbeats = yield* Queue.bounded<void, Cause.Done>(4);
            const closed = yield* Deferred.make<WsCloseInfo>();
            let readyState = 1;
            let reqBuf = Buffer.alloc(0);

            const fakeSocket = {
              get readyState() {
                return readyState;
              },
              send: (
                data: Buffer | Uint8Array | string,
                _opts: { readonly binary?: boolean },
                cb?: (err?: Error) => void,
              ) => {
                if (failNextSend) {
                  postSendCalls += 1;
                  setImmediate(() => {
                    readyState = 3;
                    Queue.endUnsafe(messages);
                    cb?.(new Error("EPIPE: tunnel reset mid-flight"));
                  });
                  return;
                }
                const chunk =
                  typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
                reqBuf = Buffer.concat([reqBuf, chunk]);
                const sep = reqBuf.indexOf("\r\n\r\n");
                if (sep >= 0) {
                  reqBuf = reqBuf.subarray(sep + 4);
                  setImmediate(() => {
                    cb?.(undefined);
                    Queue.offerUnsafe(messages, {
                      _tag: "Binary",
                      data: Buffer.from(
                        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: keep-alive\r\n\r\n{"ok":true}',
                        "utf8",
                      ),
                    });
                  });
                } else {
                  setImmediate(() => cb?.(undefined));
                }
              },
              close: () => {
                readyState = 3;
                Queue.endUnsafe(messages);
              },
            } as unknown as WebSocket;

            const conn: WsConn = {
              socket: fakeSocket,
              messages,
              heartbeats,
              closed,
              lastActivity: () => 0,
              send: () => Effect.void,
              ping: Effect.void,
              close: () =>
                Effect.sync(() => {
                  readyState = 3;
                  Queue.endUnsafe(messages);
                }),
            };
            return conn;
          });

        const cfg: HubConfig.HubConfig["Service"] = {
          ...HubConfig.defaults("0.99.0-no-retry"),
          db: ":memory:",
        };
        const coreLayer = Hub.coreLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhoisLayer),
          ),
        );
        const mockBrokerLayer = Layer.succeed(StreamBroker, {
          openStream: () => makeFakeWsConn(),
          verifyStreamOwner: () => Effect.void,
          deliverStream: () => Effect.succeed(false),
          pendingCount: Effect.succeed(0),
        });

        const lease: LeaseRow = {
          id: "lease-no-retry",
          device_id: "dev-no-retry",
          principal: "alice",
          principal_kind: "user",
          node_id: null,
          node_name: null,
          bound_ip: null,
          purpose: null,
          options: "{}",
          agent_device_token: "tok-no-retry",
          sticky_hit: 0,
          created_at: 1_700_000_000,
          expires_at: 1_700_003_600,
          ended_at: null,
          end_reason: null,
        };

        yield* Effect.gen(function* () {
          const signals = yield* LeaseSignals;
          const proxy = yield* AgentDeviceProxy;
          yield* signals.open(lease.id);

          const warm = yield* proxy.forwardBuffered({
            lease,
            method: "GET",
            rest: "artifacts/warm",
            publicBase: undefined,
            mountPrefix: `/v1/leases/${lease.id}/agent-device`,
          });
          expect(warm.status).toBe(200);
          expect(openStreamCalls).toBe(1);
          expect(yield* proxy.idleTunnelCount(lease.id)).toBe(1);

          failNextSend = true;
          const postRes = yield* proxy
            .forwardBuffered({
              lease,
              method: "POST",
              rest: "upload/direct/item-1",
              body: new TextEncoder().encode("payload"),
              publicBase: undefined,
              mountPrefix: `/v1/leases/${lease.id}/agent-device`,
            })
            .pipe(Effect.result);

          expect(postRes._tag).toBe("Failure");
          if (postRes._tag === "Failure") {
            expect(postRes.failure._tag).toBe("FarmBadGateway");
          }
          expect(openStreamCalls).toBe(1);
          expect(postSendCalls).toBe(1);
          expect(yield* proxy.idleTunnelCount(lease.id)).toBe(0);
        }).pipe(
          Effect.provide(
            Layer.merge(
              coreLayer,
              Layer.fresh(AgentDeviceProxy.layer).pipe(
                Layer.provide(Layer.merge(coreLayer, mockBrokerLayer)),
              ),
            ),
          ),
        );
      }),
  );
});

describe("AgentRegistry bounded TTL stale state cleanup", () => {
  const START_EPOCH = 1_700_000_000;

  const alice: Principal = {
    name: "alice",
    kind: "user",
    tags: [],
    ip: "127.0.0.1",
    admin: true,
  };

  const makeCoreTestLayer = () => {
    const cfg: HubConfig.HubConfig["Service"] = {
      ...HubConfig.defaults("0.99.0-ttl"),
      db: ":memory:",
      agents: [
        { id: "agent-gone", tokenSha256: "a".repeat(64) },
        { id: "agent-alive", tokenSha256: "b".repeat(64) },
      ],
    };
    return Hub.coreLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhoisLayer),
      ),
    );
  };

  it.effect(
    "prunes stale pendingLeaseEnds and inactive leaseTargets past 1h while keeping fresh & active entries",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const registry = yield* AgentRegistry;
        const allocator = yield* LeaseAllocator;
        const lifecycle = yield* LeaseLifecycle;
        const signals = yield* LeaseSignals;

        const connect = (agentId: string, deviceIds: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const outbox = yield* registry.makeOutbox;
            const connId = yield* registry.nextConnId;
            yield* registry.registerHello(agentId, connId, outbox, Effect.void, {
              type: "hello",
              agent_id: agentId,
              hostname: `${agentId}.local`,
              version: "1.0.0",
              capabilities: {
                adb: true,
                agent_device: true,
                stream: true,
                mjpeg: true,
                screenshot: true,
              },
              catalog: [],
            });
            yield* registry.applyInventory(agentId, deviceIds.map(makeDevice), []);
            return { connId, outbox };
          });

        const gone = yield* connect("agent-gone", ["dev-gone"]);
        yield* connect("agent-alive", ["dev-alive", "dev-active"]);

        const defaultReq = (device: string) => ({
          platform: null,
          kind: null,
          class: null,
          model: null,
          min_os: null,
          os: null,
          device,
          minutes: 180,
          sticky: null,
          wait: null,
          purpose: null,
          agent_device: false,
          mode: null,
          except: [],
          baseline: null,
          image_tag: null,
          requires: [],
          ephemeral: false,
          run_id: null,
          label: null,
          lease_id: null,
          requester: null,
          exclude_devices: [],
        });

        const goneLease = yield* allocator.allocate(alice, defaultReq("dev-gone"));
        const aliveLease = yield* allocator.allocate(alice, defaultReq("dev-alive"));

        // Record target overrides for both leases via handleLeaseReady.
        yield* registry.handleLeaseReady("agent-gone", {
          type: "lease_ready",
          lease_id: goneLease.id,
          ok: true,
          error: null,
          agent_device_token: null,
          effective_serial: "CLONE-GONE",
        });
        yield* registry.handleLeaseReady("agent-alive", {
          type: "lease_ready",
          lease_id: aliveLease.id,
          ok: true,
          error: null,
          agent_device_token: null,
          effective_serial: "CLONE-ALIVE",
        });
        expect(yield* registry.leaseTargetCount).toBe(2);

        // Disconnect agent-gone, then end its lease so a pendingLeaseEnd is queued offline.
        yield* registry.disconnect("agent-gone", gone.connId);
        yield* lifecycle.endLease(goneLease, "released", alice, false);
        expect(yield* registry.pendingLeaseEndCount).toBe(1);

        // Simulate a stale target override whose lease is no longer active in LeaseSignals.
        yield* signals.end(aliveLease.id, "test-inactive");
        expect(yield* registry.leaseTargetCount).toBe(1);

        // Also create a second active lease whose target MUST survive past 1h because it is active.
        const activeLong = yield* allocator.allocate(alice, defaultReq("dev-active"));
        yield* registry.handleLeaseReady("agent-alive", {
          type: "lease_ready",
          lease_id: activeLong.id,
          ok: true,
          error: null,
          agent_device_token: null,
          effective_serial: "CLONE-LONG-ACTIVE",
        });
        expect(yield* registry.leaseTargetCount).toBe(2);

        // Before TTL (59m): heartbeat keeps both pendingLeaseEnds and leaseTargets intact.
        yield* TestClock.adjust((STALE_STATE_TTL_SECS - 60) * 1000);
        yield* registry.updateHostHealth("agent-alive", { memory_pressure: 0, disks: [] });
        expect(yield* registry.pendingLeaseEndCount).toBe(1);
        expect(yield* registry.leaseTargetCount).toBe(2);

        // Past TTL (60m + 1s): heartbeat prunes stale pendingLeaseEnd and inactive leaseTarget,
        // while preserving the still-active lease's target override.
        yield* TestClock.adjust(61 * 1000);
        yield* registry.updateHostHealth("agent-alive", { memory_pressure: 0, disks: [] });
        expect(yield* registry.pendingLeaseEndCount).toBe(0);
        expect(yield* registry.leaseTargetCount).toBe(1);
        expect(yield* registry.getLeaseTarget(aliveLease.id)).toBeUndefined();
        expect(yield* registry.getLeaseTarget(activeLong.id)).toEqual({
          serial: "CLONE-LONG-ACTIVE",
        });

        // Reconnecting agent-gone after pruning receives zero stale lease_end replays.
        const reconnected = yield* connect("agent-gone", ["dev-gone"]);
        const replayed: Array<HubMsg> = [];
        while (true) {
          const next = yield* Queue.poll(reconnected.outbox);
          if (Option.isNone(next)) break;
          replayed.push(next.value);
        }
        expect(replayed.some((m) => m.type === "lease_end")).toBe(false);
      }).pipe(Effect.provide(makeCoreTestLayer())),
  );
});
