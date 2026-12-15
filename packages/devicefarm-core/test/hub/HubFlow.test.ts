// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-fetch-in-effect, effecttsgo/abort-controller-in-effect -- Live HTTP/WS end-to-end test uses native fetch, AbortController, and Node fixtures against the real server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AgentDeviceHeader } from "@onicode/devicefarm-contracts/agentDevice";
import type { AgentMsg, HubMsg } from "@onicode/devicefarm-contracts/agentProtocol";
import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import {
  CLOSE_LEASE_ENDED,
  decodeVideoFrame,
  encodeLenPrefixed,
  encodeVideoFrame,
  LenPrefixDecoder,
  VideoTag,
} from "@onicode/devicefarm-contracts/serveSim";
import { TailscaleWhoisCache } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type RawData, WebSocket } from "ws";

import * as FarmDb from "../../src/hub/FarmDb.ts";
import { PROM_CONTENT_TYPE } from "../../src/hub/FarmMetrics.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { HubServer } from "../../src/hub/HubServer.ts";
import { sha256Hex } from "../../src/hub/util.ts";

const PNG_BYTES = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
const JPEG_BYTES = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46);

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

interface FakeAgentOptions {
  readonly port: number;
  readonly agentId: string;
  readonly token: string;
  readonly devices: ReadonlyArray<DeviceInfo>;
  readonly agentDeviceVersion?: string | undefined;
  readonly onOpenStream?: (
    msg: Extract<HubMsg, { readonly type: "open_stream" }>,
    ws: WebSocket,
  ) => void;
  readonly interceptOpenStream?: (
    msg: Extract<HubMsg, { readonly type: "open_stream" }>,
  ) => boolean;
}

class FakeAgent {
  readonly ws: WebSocket;
  readonly received: Array<HubMsg> = [];
  readonly #waiters: Array<(msg: HubMsg) => boolean> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static connect(options: FakeAgentOptions): Promise<FakeAgent> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${options.port}/agent/connect`, {
        headers: { authorization: `Bearer ${options.token}` },
      });
      const agent = new FakeAgent(ws);
      ws.once("error", reject);
      ws.once("open", () => {
        ws.removeListener("error", reject);
        const hello: AgentMsg = {
          type: "hello",
          agent_id: options.agentId,
          hostname: `${options.agentId}.local`,
          version: "0.99.0",
          ...(options.agentDeviceVersion !== undefined
            ? { agent_device_version: options.agentDeviceVersion }
            : {}),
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
        const inv: AgentMsg = {
          type: "inventory",
          devices: options.devices,
          catalog: [],
        };
        ws.send(JSON.stringify(inv));
        resolve(agent);
      });

      ws.on("message", (data) => {
        const msg = JSON.parse(Buffer.from(rawToBytes(data)).toString("utf8")) as HubMsg;
        agent.received.push(msg);
        for (let i = agent.#waiters.length - 1; i >= 0; i--) {
          if (agent.#waiters[i]!(msg)) {
            agent.#waiters.splice(i, 1);
          }
        }
        if (msg.type === "lease_start") {
          const reply: AgentMsg = {
            type: "lease_ready",
            lease_id: msg.lease_id,
            ok: true,
            error: null,
            agent_device_token: msg.options.agent_device ? `ad-tok-${msg.lease_id}` : null,
          };
          ws.send(JSON.stringify(reply));
        } else if (msg.type === "open_stream") {
          if (options.interceptOpenStream?.(msg) === true) return;
          const streamWs = new WebSocket(
            `ws://127.0.0.1:${options.port}/agent/stream/${msg.stream_id}`,
            { headers: { authorization: `Bearer ${options.token}` } },
          );
          streamWs.once("open", () => {
            if (options.onOpenStream !== undefined) {
              options.onOpenStream(msg, streamWs);
              return;
            }
            if (msg.kind.kind === "screenshot") {
              streamWs.send(PNG_BYTES, { binary: true }, () => streamWs.close(1000, ""));
            } else if (msg.kind.kind === "logs") {
              streamWs.send("line-1\nline-2\n", { binary: false }, () => streamWs.close(1000, ""));
            }
          });
        }
      });
    });
  }

  waitFor(predicate: (msg: HubMsg) => boolean): Promise<HubMsg> {
    const existing = this.received.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.ws.readyState === WebSocket.CLOSED) {
      return Promise.reject(new Error("FakeAgent closed before matching HubMsg"));
    }
    return new Promise((resolve, reject) => {
      const onClose = () => reject(new Error("FakeAgent closed before matching HubMsg"));
      this.ws.once("close", onClose);
      this.#waiters.push((msg) => {
        if (!predicate(msg)) return false;
        this.ws.removeListener("close", onClose);
        resolve(msg);
        return true;
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once("close", () => resolve());
      this.ws.close(1000, "");
    });
  }
}

const makeDevice = (id: string, platform: "android" | "ios" = "android"): DeviceInfo => ({
  id,
  platform,
  kind: platform === "android" ? "real" : "virtual",
  driver: platform === "android" ? "android-usb" : "ios-simulator",
  serial: platform === "android" ? `SER-${id}` : "11111111-1111-4111-8111-111111111111",
  model: platform === "android" ? "Pixel 9" : "iPhone 16",
  name: id,
  os_version: platform === "android" ? "15.0" : "18.5",
  state: "ready",
  tags: [],
  capabilities: {
    adb: platform === "android",
    agent_device: true,
    stream: true,
    mjpeg: true,
    screenshot: true,
  },
  props: platform === "ios" ? { simctl_device_set: "/var/lib/farm/ios" } : {},
});

/** Writes one HTTP/1.1 response over an agent-device WebSocket stream tunnel. */
const handleFakeAdTunnel = (
  ws: WebSocket,
  onRequest: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  }) => { readonly status: number; readonly body: unknown },
) => {
  let buf = Buffer.alloc(0);
  let responded = false;
  ws.on("message", (data) => {
    if (responded) return;
    buf = Buffer.concat([buf, Buffer.from(rawToBytes(data))]);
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
    responded = true;
    const reply = onRequest({ method, path, headers, body });
    const replyBytes = Buffer.from(JSON.stringify(reply.body), "utf8");
    const rawResp = Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${reply.status} OK\r\nContent-Type: application/json\r\nContent-Length: ${replyBytes.length}\r\nConnection: close\r\n\r\n`,
        "utf8",
      ),
      replyBytes,
    ]);
    ws.send(rawResp, { binary: true }, () => ws.close(1000, ""));
  });
};

const rawHttpUpgradeStatus = (port: number, path: string, token: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });

describe("Hub end-to-end flow", () => {
  it.live(
    "covers auth, handover, idempotency, SSE, streams, proxy, unified AD, F11, and metrics",
    () =>
      Effect.gen(function* () {
        const adminTok = "admin-token-secret";
        const userTok = "user-token-secret";
        const agentATok = "agent-a-secret";
        const agentBTok = "agent-b-secret";

        const cfg: HubConfig.HubConfig["Service"] = {
          ...HubConfig.defaults("0.99.0-e2e"),
          listen: "127.0.0.1:0",
          metricsListen: "127.0.0.1:0",
          db: ":memory:",
          agents: [
            { id: "agent-a", tokenSha256: sha256Hex(agentATok) },
            { id: "agent-b", tokenSha256: sha256Hex(agentBTok) },
          ],
          tokens: [
            {
              name: "admin",
              sha256: sha256Hex(adminTok),
              admin: true,
              role: undefined,
              maxLeases: undefined,
              maxMinutes: undefined,
            },
            {
              name: "user",
              sha256: sha256Hex(userTok),
              admin: false,
              role: undefined,
              maxLeases: 4,
              maxMinutes: 60,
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
          const base = `http://127.0.0.1:${server.listenAddress.port}`;
          const metricsBase = `http://127.0.0.1:${server.metricsAddress!.port}`;
          const capturedAdRequests: Array<{ path: string; body: string; auth: string }> = [];
          let hijackStreamDeferred: Deferred.Deferred<string> | undefined = undefined;
          const videoOpened = yield* Deferred.make<void>();

          const agentA = yield* Effect.promise(() =>
            FakeAgent.connect({
              port: server.listenAddress.port,
              agentId: "agent-a",
              token: agentATok,
              agentDeviceVersion: "0.21.40", // < 0.21.46 to exercise /rpc/checked downgrade!
              devices: [makeDevice("and-1", "android"), makeDevice("ios-1", "ios")],
              interceptOpenStream: (msg) => {
                if (hijackStreamDeferred === undefined) return false;
                Deferred.doneUnsafe(hijackStreamDeferred, Effect.succeed(msg.stream_id));
                return true;
              },
              onOpenStream: (msg, ws) => {
                if (msg.kind.kind === "screenshot") {
                  ws.send(PNG_BYTES, { binary: true }, () => ws.close(1000, ""));
                } else if (msg.kind.kind === "logs") {
                  ws.send("log-line-1\nlog-line-2\n", { binary: false }, () => ws.close(1000, ""));
                } else if (msg.kind.kind === "video") {
                  ws.send(encodeVideoFrame(VideoTag.avcc, Uint8Array.of(1, 2)), { binary: true });
                  ws.send(
                    encodeVideoFrame(VideoTag.keyframe, Uint8Array.of(3, 4)),
                    { binary: true },
                    () => {
                      Deferred.doneUnsafe(videoOpened, Effect.void);
                    },
                  );
                } else if (msg.kind.kind === "mjpeg") {
                  ws.send(encodeLenPrefixed(JPEG_BYTES), { binary: true });
                  ws.send(encodeLenPrefixed(PNG_BYTES), { binary: true }, () => ws.close(1000, ""));
                } else if (msg.kind.kind === "input") {
                  const dec = new LenPrefixDecoder();
                  ws.on("message", (data) => {
                    for (const frame of dec.push(rawToBytes(data))) {
                      ws.send(encodeLenPrefixed(frame), { binary: true });
                    }
                  });
                } else if (msg.kind.kind === "agent_device") {
                  handleFakeAdTunnel(ws, (req) => {
                    capturedAdRequests.push({
                      path: req.path,
                      body: req.body,
                      auth: req.headers.authorization ?? "",
                    });
                    if (req.path.includes("upload/preflight")) {
                      return {
                        status: 200,
                        body: {
                          uploadId: "up-9",
                          upload: {
                            url: "http://127.0.0.1:4321/agent-device/upload/direct/up-9?k=1",
                            headers: {
                              authorization: "Bearer LEAK-ME-NOT",
                              "x-custom": "keep",
                            },
                          },
                        },
                      };
                    }
                    return {
                      status: 200,
                      body: { jsonrpc: "2.0", id: 1, result: { ok: true, echoedPath: req.path } },
                    };
                  });
                }
              },
            }),
          );

          yield* Effect.addFinalizer(() => Effect.promise(() => agentA.close()));

          // Wait until inventory is applied.
          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const res = await fetch(`${base}/v1/devices`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  const devs = (await res.json()) as Array<{ id: string; online: boolean }>;
                  return devs.filter((d) => d.online).length;
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(2),
          );

          // 1. Healthz, HEAD, 405+Allow, 404 envelope, bad token 401, /install.sh, bad JSON 400.
          const health = yield* Effect.promise(() => fetch(`${base}/healthz`));
          expect(health.status).toBe(200);
          expect(yield* Effect.promise(() => health.text())).toBe("ok");

          const headHealth = yield* Effect.promise(() =>
            fetch(`${base}/healthz`, { method: "HEAD" }),
          );
          expect(headHealth.status).toBe(200);

          const wrongMethod = yield* Effect.promise(() =>
            fetch(`${base}/healthz`, { method: "DELETE" }),
          );
          expect(wrongMethod.status).toBe(405);
          expect(wrongMethod.headers.get("allow")).toBe("GET,HEAD");

          const notFound = yield* Effect.promise(() => fetch(`${base}/metrics`));
          expect(notFound.status).toBe(404);
          expect(((yield* Effect.promise(() => notFound.json())) as { code: string }).code).toBe(
            "NOT_FOUND",
          );

          const badAuth = yield* Effect.promise(() =>
            fetch(`${base}/v1/whoami`, { headers: { authorization: "Bearer nope" } }),
          );
          expect(badAuth.status).toBe(401);

          const badJson = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${userTok}`,
                "content-type": "application/json",
              },
              body: "{not-json",
            }),
          );
          expect(badJson.status).toBe(400);
          expect(((yield* Effect.promise(() => badJson.json())) as { code: string }).code).toBe(
            "INVALID_REQUEST",
          );

          const install = yield* Effect.promise(() => fetch(`${base}/install.sh`));
          expect(install.status).toBe(200);
          expect(yield* Effect.promise(() => install.text())).toContain("farm: downloading");

          // 2. SSE /v1/events receives live lease_changed events.
          const sseAbort = new AbortController();
          const sseResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/events`, {
              headers: { authorization: `Bearer ${adminTok}` },
              signal: sseAbort.signal,
            }),
          );
          expect(sseResp.status).toBe(200);
          const sseReader = sseResp.body!.getReader();

          // 3. Idempotency-Key deduplicates concurrent POST /v1/leases.
          const [cr1, cr2] = yield* Effect.promise(() =>
            Promise.all([
              fetch(`${base}/v1/leases`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${userTok}`,
                  "content-type": "application/json",
                  "idempotency-key": "idem-abc",
                },
                body: JSON.stringify({
                  device: "and-1",
                  agent_device: true,
                  lease_id: "custom-l1",
                }),
              }),
              fetch(`${base}/v1/leases`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${userTok}`,
                  "content-type": "application/json",
                  "idempotency-key": "idem-abc",
                },
                body: JSON.stringify({
                  device: "and-1",
                  agent_device: true,
                  lease_id: "custom-l1",
                }),
              }),
            ]),
          );
          expect(cr1.status).toBe(200);
          expect(cr2.status).toBe(200);
          const lease1 = (yield* Effect.promise(() => cr1.json())) as {
            id: string;
            access: { agent_device_token: string; agent_device_url: string };
          };
          const lease2 = (yield* Effect.promise(() => cr2.json())) as { id: string };
          expect(lease1.id).toBe("custom-l1");
          expect(lease2.id).toBe("custom-l1");
          expect(lease1.access.agent_device_token).toBe("ad-tok-custom-l1");

          // Read at least one SSE frame confirming lease_changed was emitted.
          let sseText = "";
          yield* Effect.promise(async () => {
            const dec = new TextDecoder();
            while (!sseText.includes("event: lease_changed")) {
              const { value, done } = await sseReader.read();
              if (done) break;
              sseText += dec.decode(value, { stream: true });
            }
            sseAbort.abort();
          });
          expect(sseText).toContain("event: lease_changed");
          expect(sseText).toContain("custom-l1");

          // Duplicate custom lease_id -> 409 LEASE_ID_IN_USE.
          const dupId = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${userTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "ios-1", lease_id: "custom-l1" }),
            }),
          );
          expect(dupId.status).toBe(409);
          expect(((yield* Effect.promise(() => dupId.json())) as { code: string }).code).toBe(
            "LEASE_ID_IN_USE",
          );

          // 4. Handover matrix.
          const hoResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/handover`, {
              method: "POST",
              headers: { authorization: `Bearer ${userTok}` },
            }),
          );
          expect(hoResp.status).toBe(200);
          const ho = (yield* Effect.promise(() => hoResp.json())) as { token: string };

          const hoWhoami = yield* Effect.promise(() =>
            fetch(`${base}/v1/whoami`, { headers: { authorization: `Bearer ${ho.token}` } }),
          );
          expect(hoWhoami.status).toBe(200);
          expect(
            ((yield* Effect.promise(() => hoWhoami.json())) as { limits: { max_leases: number } })
              .limits.max_leases,
          ).toBe(0);

          const hoDevices = yield* Effect.promise(() =>
            fetch(`${base}/v1/devices`, { headers: { authorization: `Bearer ${ho.token}` } }),
          );
          expect(hoDevices.status).toBe(403);
          expect(((yield* Effect.promise(() => hoDevices.json())) as { code: string }).code).toBe(
            "HANDOVER_RESTRICTED",
          );

          const hoRenew = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/renew`, {
              method: "POST",
              headers: { authorization: `Bearer ${ho.token}` },
            }),
          );
          expect(hoRenew.status).toBe(403);
          expect(((yield* Effect.promise(() => hoRenew.json())) as { code: string }).code).toBe(
            "HANDOVER_RESTRICTED",
          );

          // 5. Screenshot + logs with ?token= auth.
          const shot = yield* Effect.promise(() =>
            fetch(
              `${base}/v1/leases/custom-l1/screenshot?token=${lease1.access.agent_device_token}`,
            ),
          );
          expect(shot.status).toBe(200);
          expect(shot.headers.get("content-type")).toBe("image/png");

          const logs = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/logs?token=${ho.token}&lines=10`),
          );
          expect(logs.status).toBe(200);
          expect(yield* Effect.promise(() => logs.text())).toContain("log-line-1");

          // 6. Per-lease agent-device: unauthenticated /health, /rpc/checked protocol check + downgrade + preflight rewrite.
          const adHealth = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/agent-device/health`),
          );
          expect(adHealth.status).toBe(200);
          expect(((yield* Effect.promise(() => adHealth.json())) as { ok: boolean }).ok).toBe(true);

          const badProto = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/agent-device/rpc/checked`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${lease1.access.agent_device_token}`,
                [AgentDeviceHeader.rpcProtocol]: "99",
                "content-type": "application/json",
              },
              body: JSON.stringify({ method: "agent_device.command", params: {} }),
            }),
          );
          expect(badProto.status).toBe(400);
          expect(((yield* Effect.promise(() => badProto.json())) as { code: string }).code).toBe(
            "UNSUPPORTED_RPC_PROTOCOL",
          );

          const rpcChecked = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/agent-device/rpc/checked`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${ho.token}`,
                [AgentDeviceHeader.rpcProtocol]: "3",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "agent_device.command",
                params: { command: "tap", flags: { serial: "HOSTILE" } },
              }),
            }),
          );
          expect(rpcChecked.status).toBe(200);
          const lastAdReq = capturedAdRequests[capturedAdRequests.length - 1]!;
          // Downgraded from /rpc/checked to /rpc because agentA is 0.21.40 < 0.21.46!
          expect(lastAdReq.path).toBe("/agent-device/rpc");
          expect(lastAdReq.auth).toBe("Bearer ad-tok-custom-l1");
          const pinnedSent = JSON.parse(lastAdReq.body) as {
            params: { flags: { serial: string; androidDeviceAllowlist: string } };
          };
          expect(pinnedSent.params.flags.serial).toBe("SER-and-1");
          expect(pinnedSent.params.flags.androidDeviceAllowlist).toBe("SER-and-1");

          const preflight = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/agent-device/upload/preflight`, {
              method: "POST",
              headers: { authorization: `Bearer ${lease1.access.agent_device_token}` },
            }),
          );
          expect(preflight.status).toBe(200);
          const pfBody = (yield* Effect.promise(() => preflight.json())) as {
            upload: { url: string; headers: Record<string, string> };
          };
          expect(pfBody.upload.url).toBe(
            `${base}/v1/leases/custom-l1/agent-device/upload/direct/up-9?k=1`,
          );
          expect(pfBody.upload.headers.authorization).toBeUndefined();
          expect(pfBody.upload.headers["x-custom"]).toBe("keep");

          // 7. MJPEG stream sniffs JPEG & PNG parts.
          const mjpegResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/stream.mjpeg?token=${ho.token}`),
          );
          expect(mjpegResp.status).toBe(200);
          expect(mjpegResp.headers.get("content-type")).toContain("multipart/x-mixed-replace");
          const mjpegBody = yield* Effect.promise(() => mjpegResp.text());
          expect(mjpegBody).toContain("Content-Type: image/jpeg");
          expect(mjpegBody).toContain("Content-Type: image/png");

          // 8. F11 cross-agent stream hijack rejected with 403 before WS upgrade.
          hijackStreamDeferred = yield* Deferred.make<string>();
          const pendingShot = fetch(
            `${base}/v1/leases/custom-l1/screenshot?token=${ho.token}`,
          ).catch(() => undefined);
          const hijackStreamId = yield* Deferred.await(hijackStreamDeferred);
          hijackStreamDeferred = undefined;
          const hijackStatus = yield* Effect.promise(() =>
            rawHttpUpgradeStatus(
              server.listenAddress.port,
              `/agent/stream/${hijackStreamId}`,
              agentBTok,
            ),
          );
          expect(hijackStatus).toBe(403);
          // Complete the stream with the rightful owner so pendingShot finishes cleanly.
          const legitWs = new WebSocket(
            `ws://127.0.0.1:${server.listenAddress.port}/agent/stream/${hijackStreamId}`,
            { headers: { authorization: `Bearer ${agentATok}` } },
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                legitWs.once("open", () => {
                  legitWs.send(PNG_BYTES, { binary: true }, () => {
                    legitWs.close(1000, "");
                    resolve();
                  });
                });
              }),
          );
          yield* Effect.promise(() => pendingShot);

          // 9. AVCC video stream receives tag-7 end frame & input WS closes 4001 on lease release!
          const videoResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/stream?token=${ho.token}`),
          );
          expect(videoResp.status).toBe(200);
          let resolveInputOpened!: () => void;
          const inputOpened = new Promise<void>((resolve) => {
            resolveInputOpened = resolve;
          });
          const inputCloseCode = new Promise<number>((resolve, reject) => {
            const inputWs = new WebSocket(
              `ws://127.0.0.1:${server.listenAddress.port}/v1/leases/custom-l1/input?token=${ho.token}`,
            );
            inputWs.once("open", () => {
              inputWs.send(Uint8Array.of(0x04, 0x7b, 0x7d));
              resolveInputOpened();
            });
            inputWs.once("error", reject);
            inputWs.once("close", (code) => resolve(code));
          });
          yield* Deferred.await(videoOpened);
          yield* Effect.promise(() => inputOpened);

          // Release custom-l1 -> terminates video with tag-7, closes input WS 4001, invalidates handover!
          const relResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${userTok}` },
            }),
          );
          expect(relResp.status).toBe(200);

          const videoBytes = new Uint8Array(yield* Effect.promise(() => videoResp.arrayBuffer()));
          const tags: Array<number> = [];
          let offset = 0;
          while (offset < videoBytes.length) {
            const decoded = decodeVideoFrame(videoBytes, offset);
            if (decoded === undefined) break;
            tags.push(decoded.tag);
            offset += decoded.consumed;
          }
          expect(tags).toContain(VideoTag.avcc);
          expect(tags[tags.length - 1]).toBe(VideoTag.end);
          expect(yield* Effect.promise(() => inputCloseCode)).toBe(CLOSE_LEASE_ENDED);

          // Ended lease: handover returns 401, /agent-device/health returns 410, reusing custom-l1 returns 409 LEASE_ENDED.
          const hoAfter = yield* Effect.promise(() =>
            fetch(`${base}/v1/whoami`, { headers: { authorization: `Bearer ${ho.token}` } }),
          );
          expect(hoAfter.status).toBe(401);
          const healthGone = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/custom-l1/agent-device/health`),
          );
          expect(healthGone.status).toBe(410);
          const reuseCustom = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${userTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "and-1", lease_id: "custom-l1" }),
            }),
          );
          expect(reuseCustom.status).toBe(409);
          expect(((yield* Effect.promise(() => reuseCustom.json())) as { code: string }).code).toBe(
            "LEASE_ENDED",
          );

          // 10. Unified /v1/agent-device RPC lifecycle: allocate -> heartbeat -> command -> release.
          const unifiedRpc = (method: string, params: Record<string, unknown>) =>
            fetch(`${base}/v1/agent-device/rpc`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${userTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: "u1", method, params }),
            });

          const uAlloc = yield* Effect.promise(() =>
            unifiedRpc("agent_device.lease.allocate", { platform: "ios", session: "s1" }),
          );
          expect(uAlloc.status).toBe(200);
          const uAllocBody = (yield* Effect.promise(() => uAlloc.json())) as {
            result: { leaseId: string; deviceId: string };
          };
          expect(uAllocBody.result.deviceId).toBe("ios-1");

          const uHb = yield* Effect.promise(() =>
            unifiedRpc("agent_device.lease.heartbeat", { session: "s1", minutes: 15 }),
          );
          expect(uHb.status).toBe(200);

          const uCmd = yield* Effect.promise(() =>
            unifiedRpc("agent_device.command", { session: "s1", command: "snapshot" }),
          );
          expect(uCmd.status).toBe(200);

          const uRel = yield* Effect.promise(() =>
            unifiedRpc("agent_device.lease.release", { session: "s1" }),
          );
          expect(uRel.status).toBe(200);

          // 11. DELETE /v1/leases?run=... cancels queued waiter and releases active run lease.
          const runLeaseResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${userTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "and-1", run_id: "run-99" }),
            }),
          );
          expect(runLeaseResp.status).toBe(200);
          const queuedWaiterPromise = fetch(`${base}/v1/leases`, {
            method: "POST",
            headers: { authorization: `Bearer ${userTok}`, "content-type": "application/json" },
            body: JSON.stringify({ device: "and-1", run_id: "run-99", wait: 60 }),
          });
          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const q = await fetch(`${base}/v1/queue`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  const body = (await q.json()) as { waiting: Array<unknown> };
                  return body.waiting.length;
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(1),
          );
          const delRun = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases?run=run-99`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${userTok}` },
            }),
          );
          expect(delRun.status).toBe(200);
          const delRunBody = (yield* Effect.promise(() => delRun.json())) as {
            released_leases: Array<string>;
            cancelled_waiters: number;
          };
          expect(delRunBody.released_leases.length).toBe(1);
          expect(delRunBody.cancelled_waiters).toBe(1);
          const waiterResp = yield* Effect.promise(() => queuedWaiterPromise);
          expect(waiterResp.status).toBe(503);

          // 12. Dedicated metrics_listen renders Prometheus text without auth.
          const metricsResp = yield* Effect.promise(() => fetch(`${metricsBase}/metrics`));
          expect(metricsResp.status).toBe(200);
          expect(metricsResp.headers.get("content-type")).toBe(PROM_CONTENT_TYPE);
          const metricsText = yield* Effect.promise(() => metricsResp.text());
          expect(metricsText).toContain('farm_hub_info{version="0.99.0-e2e"} 1');
          expect(metricsText).toContain('farm_agent_connected{agent="agent-a"} 1');
          expect(metricsText).toContain(
            'farm_leases_created_total{platform="android",kind="real"}',
          );
          expect(metricsText).toContain('farm_leases_ended_total{reason="released"}');
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "persists agent drain across reconnect AND hub restart, and flushes offline LeaseEnd (F11)",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "farm-hub-test-"))),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(tmpDir, "farm.db");
        const adminTok = "admin-restart-tok";
        const agentTok = "agent-restart-tok";

        const makeHubLayer = () => {
          const cfg: HubConfig.HubConfig["Service"] = {
            ...HubConfig.defaults("0.99.0-restart"),
            listen: "127.0.0.1:0",
            db: dbPath,
            agents: [{ id: "agent-r", tokenSha256: sha256Hex(agentTok) }],
            tokens: [
              {
                name: "admin",
                sha256: sha256Hex(adminTok),
                admin: true,
                role: undefined,
                maxLeases: undefined,
                maxMinutes: undefined,
              },
            ],
          };
          return HubServer.layer.pipe(
            Layer.provideMerge(Hub.coreLayer),
            Layer.provideMerge(
              Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(dbPath), emptyWhoisLayer),
            ),
          );
        };

        // Boot 1: connect agent, create lease, disconnect agent, release lease offline, reconnect -> LeaseEnd replayed; drain agent.
        yield* Effect.gen(function* () {
          const server = yield* HubServer;
          const base = `http://127.0.0.1:${server.listenAddress.port}`;
          const dev = makeDevice("persist-dev", "android");
          const agent1 = yield* Effect.promise(() =>
            FakeAgent.connect({
              port: server.listenAddress.port,
              agentId: "agent-r",
              token: agentTok,
              devices: [dev],
            }),
          );
          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const r = await fetch(`${base}/v1/devices`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  return ((await r.json()) as Array<{ online: boolean }>).some((d) => d.online);
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(true),
          );

          const created = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "persist-dev" }),
            }),
          );
          expect(created.status).toBe(200);
          const lease = (yield* Effect.promise(() => created.json())) as { id: string };

          // Disconnect agent, then release lease while offline.
          yield* Effect.promise(() => agent1.close());
          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const r = await fetch(`${base}/v1/status`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  return ((await r.json()) as { agents: Array<unknown> }).agents.length;
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(0),
          );
          const rel = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${lease.id}`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${adminTok}` },
            }),
          );
          expect(rel.status).toBe(200);

          // Reconnect agent -> Hub MUST flush the queued LeaseEnd on Hello (F11)!
          const agent2 = yield* Effect.promise(() =>
            FakeAgent.connect({
              port: server.listenAddress.port,
              agentId: "agent-r",
              token: agentTok,
              devices: [dev],
            }),
          );
          const flushedEnd = yield* Effect.promise(() =>
            agent2.waitFor((m) => m.type === "lease_end" && m.lease_id === lease.id),
          );
          expect(flushedEnd.type).toBe("lease_end");

          // Drain agent-r -> verify drained status survives reconnect AND hub restart.
          const drain = yield* Effect.promise(() =>
            fetch(`${base}/v1/agents/agent-r/drain`, {
              method: "POST",
              headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
              body: JSON.stringify({ note: "patching host" }),
            }),
          );
          expect(drain.status).toBe(204);
          yield* Effect.promise(() => agent2.close());
        }).pipe(Effect.provide(makeHubLayer()));

        // Boot 2 on the SAME SQLite file: agent-r reconnects and MUST STILL BE DRAINED!
        yield* Effect.gen(function* () {
          const server = yield* HubServer;
          const base = `http://127.0.0.1:${server.listenAddress.port}`;
          const agent3 = yield* Effect.promise(() =>
            FakeAgent.connect({
              port: server.listenAddress.port,
              agentId: "agent-r",
              token: agentTok,
              devices: [makeDevice("persist-dev", "android")],
            }),
          );
          yield* Effect.addFinalizer(() => Effect.promise(() => agent3.close()));

          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const r = await fetch(`${base}/v1/devices`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  return ((await r.json()) as Array<{ online: boolean }>).some((d) => d.online);
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(true),
          );

          const status = (yield* Effect.promise(async () =>
            (
              await fetch(`${base}/v1/status`, {
                headers: { authorization: `Bearer ${adminTok}` },
              })
            ).json(),
          )) as { agents: Array<{ id: string; drained: boolean; drain_note?: string }> };
          expect(status.agents[0]?.drained).toBe(true);
          expect(status.agents[0]?.drain_note).toBe("patching host");

          // Allocation fails with 503 NONE_FREE while drained.
          const blocked = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "persist-dev" }),
            }),
          );
          expect(blocked.status).toBe(503);

          // Undrain -> allocation immediately succeeds!
          const undrain = yield* Effect.promise(() =>
            fetch(`${base}/v1/agents/agent-r/undrain`, {
              method: "POST",
              headers: { authorization: `Bearer ${adminTok}` },
            }),
          );
          expect(undrain.status).toBe(204);

          const ok = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases`, {
              method: "POST",
              headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
              body: JSON.stringify({ device: "persist-dev" }),
            }),
          );
          expect(ok.status).toBe(200);
        }).pipe(Effect.provide(makeHubLayer()));
      }),
  );

  it.live("streams POST /v1/leases/:id/ios/diag and advertises v0.22 /health capabilities", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "farm-ios-diag-test-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
        );

        const dbPath = NodePath.join(tmpDir, "hub.db");
        const adminTok = "admin-diag-tok";
        const agentTok = "agent-diag-tok";
        const cfg: HubConfig.HubConfig["Service"] = {
          ...HubConfig.defaults("0.99.0-diag"),
          listen: "127.0.0.1:0",
          db: dbPath,
          agents: [{ id: "agent-ios", tokenSha256: sha256Hex(agentTok) }],
          tokens: [
            {
              name: "admin",
              sha256: sha256Hex(adminTok),
              admin: true,
              role: undefined,
              maxLeases: undefined,
              maxMinutes: undefined,
            },
          ],
        };

        const hubLayer = HubServer.layer.pipe(
          Layer.provideMerge(Hub.coreLayer),
          Layer.provideMerge(
            Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(dbPath), emptyWhoisLayer),
          ),
        );

        yield* Effect.gen(function* () {
          const server = yield* HubServer;
          const base = `http://127.0.0.1:${server.listenAddress.port}`;
          const iosDev: DeviceInfo = {
            ...makeDevice("ios-401E", "ios"),
            kind: "real",
            driver: "ios-physical",
          };
          const androidDev = makeDevice("pixel-9", "android");

          const agent = yield* Effect.promise(() =>
            FakeAgent.connect({
              port: server.listenAddress.port,
              agentId: "agent-ios",
              token: agentTok,
              agentDeviceVersion: "0.22.4",
              devices: [iosDev, androidDev],
              onOpenStream: (msg, ws) => {
                if (msg.kind.kind === "ios_diag") {
                  if (msg.kind.op.op === "fps") {
                    ws.send(
                      Buffer.from('{"fps":60,"timestamp":"2026-12-15T00:00:00Z"}\n', "utf8"),
                      { binary: true },
                      () => ws.close(1000, ""),
                    );
                    return;
                  }
                  if (msg.kind.op.op === "memgraph") {
                    ws.send(Buffer.from([0x4d, 0x47, 0x01, 0x02]), { binary: true }, () => {
                      ws.send(JSON.stringify({ eof: true, bytes: 4 }), { binary: false }, () =>
                        ws.close(1000, ""),
                      );
                    });
                    return;
                  }
                  if (msg.kind.op.op === "processes") {
                    // Partial bytes followed by abnormal 1011 close must fail with 502, never 200.
                    ws.send(Buffer.from('{"partial":', "utf8"), { binary: true }, () =>
                      ws.close(1011, "mid-stream crash"),
                    );
                    return;
                  }
                  if (msg.kind.op.op === "crash_list") {
                    // Mismatched EOF byte count must fail with 502 truncation error.
                    ws.send(Buffer.from("{}", "utf8"), { binary: true }, () => {
                      ws.send(JSON.stringify({ eof: true, bytes: 999 }), { binary: false }, () =>
                        ws.close(1000, ""),
                      );
                    });
                    return;
                  }
                  ws.close(1011, "device locked");
                }
              },
            }),
          );
          yield* Effect.addFinalizer(() => Effect.promise(() => agent.close()));

          yield* Effect.promise(() =>
            expect
              .poll(
                async () => {
                  const r = await fetch(`${base}/v1/devices`, {
                    headers: { authorization: `Bearer ${adminTok}` },
                  });
                  return ((await r.json()) as Array<{ online: boolean }>).filter((d) => d.online)
                    .length;
                },
                { timeout: 5_000, interval: 20 },
              )
              .toBe(2),
          );

          // Unified /v1/agent-device/health advertises v0.22 capabilities.
          const unifiedHealth = (yield* Effect.promise(async () =>
            (
              await fetch(`${base}/v1/agent-device/health`, {
                headers: { authorization: `Bearer ${adminTok}` },
              })
            ).json(),
          )) as { capabilities: Array<string> };
          expect(unifiedHealth.capabilities).toEqual([
            "checked-rpc",
            "script-artifacts",
            "android-dp-coordinates",
            "session-lease-id",
          ]);

          const iosLease = (yield* Effect.promise(async () =>
            (
              await fetch(`${base}/v1/leases`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${adminTok}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ device: "ios-401E", agent_device: true }),
              })
            ).json(),
          )) as { id: string };

          // Per-lease /health also advertises v0.22 capabilities.
          const perLeaseHealth = (yield* Effect.promise(async () =>
            (await fetch(`${base}/v1/leases/${iosLease.id}/agent-device/health`)).json(),
          )) as { capabilities: Array<string> };
          expect(perLeaseHealth.capabilities).toEqual([
            "checked-rpc",
            "script-artifacts",
            "android-dp-coordinates",
            "session-lease-id",
          ]);

          // NDJSON FPS stream succeeds with application/x-ndjson content-type.
          const fpsResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "fps", duration_secs: 5 }),
            }),
          );
          expect(fpsResp.status).toBe(200);
          expect(fpsResp.headers.get("content-type")).toContain("application/x-ndjson");
          expect(yield* Effect.promise(() => fpsResp.text())).toContain('"fps":60');

          // Binary memgraph succeeds with application/octet-stream.
          const mgResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "memgraph", bundle_id: "com.onicode.dev" }),
            }),
          );
          expect(mgResp.status).toBe(200);
          expect(mgResp.headers.get("content-type")).toBe("application/octet-stream");
          expect(
            Array.from(new Uint8Array(yield* Effect.promise(() => mgResp.arrayBuffer()))),
          ).toEqual([0x4d, 0x47, 0x01, 0x02]);

          // Agent stream failure maps to 502 IOS_DIAG_FAILED with reason.
          const failResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "sysmon" }),
            }),
          );
          expect(failResp.status).toBe(502);
          const failBody = (yield* Effect.promise(() => failResp.json())) as {
            code: string;
            error: string;
          };
          expect(failBody.code).toBe("IOS_DIAG_FAILED");
          expect(failBody.error).toContain("device locked");

          // Mid-stream abnormal close after partial bytes returns 502, never truncated 200 OK.
          const partialFailResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "processes" }),
            }),
          );
          expect(partialFailResp.status).toBe(502);
          const partialBody = (yield* Effect.promise(() => partialFailResp.json())) as {
            code: string;
            error: string;
          };
          expect(partialBody.code).toBe("IOS_DIAG_FAILED");
          expect(partialBody.error).toContain("mid-stream crash");

          // Truncated EOF trailer mismatch also returns 502 IOS_DIAG_FAILED.
          const truncResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "crash_list" }),
            }),
          );
          expect(truncResp.status).toBe(502);
          const truncBody = (yield* Effect.promise(() => truncResp.json())) as {
            code: string;
            error: string;
          };
          expect(truncBody.code).toBe("IOS_DIAG_FAILED");
          expect(truncBody.error).toContain("truncated");

          // Invalid path traversal op rejected with 400 INVALID_IOS_DIAG_OP.
          const badResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${iosLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "crash_pull", path: "../secret" }),
            }),
          );
          expect(badResp.status).toBe(400);

          // Android lease rejected with 400 IOS_ONLY.
          const androidLease = (yield* Effect.promise(async () =>
            (
              await fetch(`${base}/v1/leases`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${adminTok}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ device: "pixel-9" }),
              })
            ).json(),
          )) as { id: string };
          const androidResp = yield* Effect.promise(() =>
            fetch(`${base}/v1/leases/${androidLease.id}/ios/diag`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${adminTok}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ op: "fps" }),
            }),
          );
          expect(androidResp.status).toBe(400);
        }).pipe(Effect.provide(hubLayer));
      }),
    ),
  );
});
