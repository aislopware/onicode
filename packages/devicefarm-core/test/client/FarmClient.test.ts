import { AgentDeviceHeader, RPC_PROTOCOL_VERSION } from "@onicode/devicefarm-contracts/agentDevice";
import { IDEMPOTENCY_KEY_HEADER } from "@onicode/devicefarm-contracts/api";
import type { Access, LeaseView } from "@onicode/devicefarm-contracts/views";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as FarmClient from "../../src/client/FarmClient.ts";

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeSampleLease = (overrides?: Partial<LeaseView>): LeaseView => ({
  id: "lease-42",
  device_id: "ios-sim-1",
  platform: "ios",
  device_name: "iPhone 16",
  principal: "alice",
  purpose: "test",
  created_at: 1000,
  expires_at: 2800,
  ended_at: null,
  end_reason: null,
  sticky_hit: false,
  access: {
    adb: null,
    agent_device_url: "http://farm.example.ts.net:80/v1/leases/lease-42/agent-device",
    agent_device_token: "ad-secret",
    device_selector: "UDID-1",
    stream_url: "ws://farm.example.ts.net/v1/leases/lease-42/stream",
    mjpeg_url: "http://other.host.ts.net:8080/mjpeg",
  },
  ...overrides,
});

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

const parseBodyJson = (request: HttpClientRequest.HttpClientRequest): unknown => {
  if (request.body._tag !== "Uint8Array") return undefined;
  return JSON.parse(new TextDecoder().decode(request.body.body));
};

describe("FarmClient HTTP API, errors, media, and agent-device RPC", () => {
  it.effect(
    "attaches Bearer auth, Idempotency-Key, and normalizes proxy-downgraded access URLs",
    () => {
      const seenHeaders: Array<Readonly<Record<string, string>>> = [];
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) => {
          seenHeaders.push({ ...request.headers });
          if (url.pathname === "/v1/leases" && request.method === "POST") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, jsonResponse(makeSampleLease())),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              jsonResponse({ error: "not found", code: "NOT_FOUND" }, 404),
            ),
          );
        }),
      );

      return Effect.gen(function* () {
        const client = yield* FarmClient.makeFarmClient({
          baseUrl: "https://farm.example.ts.net/",
          token: "my-bearer-token",
        });
        const lease = yield* client.createLease(
          { platform: "ios", agent_device: true },
          { idempotencyKey: "idem-key-1" },
        );

        expect(seenHeaders[0]?.authorization).toBe("Bearer my-bearer-token");
        expect(seenHeaders[0]?.[IDEMPOTENCY_KEY_HEADER]).toBe("idem-key-1");
        expect(lease.access?.agent_device_url).toBe(
          "https://farm.example.ts.net/v1/leases/lease-42/agent-device",
        );
        expect(lease.access?.stream_url).toBe(
          "wss://farm.example.ts.net/v1/leases/lease-42/stream",
        );
        expect(lease.access?.mjpeg_url).toBe("http://other.host.ts.net:8080/mjpeg");
      }).pipe(Effect.provide(httpLayer));
    },
  );

  it.effect("maps contract error codes to typed FarmHttpError variants and CLI exit codes", () => {
    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) => {
        if (url.pathname === "/v1/leases/missing") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              jsonResponse({ error: "no such lease", code: "LEASE_NOT_FOUND" }, 404),
            ),
          );
        }
        if (url.pathname === "/v1/leases/gone/renew") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              jsonResponse({ error: "lease already ended", code: "LEASE_ENDED" }, 410),
            ),
          );
        }
        if (url.pathname === "/v1/leases" && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              jsonResponse(
                { error: "no free iOS devices", code: "NONE_FREE", hint: "try --wait 60" },
                503,
              ),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<html>Bad Gateway</html>", { status: 502 }),
          ),
        );
      }),
    );

    return Effect.gen(function* () {
      const client = yield* FarmClient.makeFarmClient({ baseUrl: "http://127.0.0.1:8780" });

      const notFound = yield* client.getLease("missing").pipe(Effect.result);
      expect(Result.isFailure(notFound)).toBe(true);
      if (Result.isFailure(notFound)) {
        expect(notFound.failure._tag).toBe("FarmNotFound");
        expect(FarmClient.isNotFoundError(notFound.failure)).toBe(true);
        expect(FarmClient.farmErrorExitCode(notFound.failure)).toBe(10);
      }

      const gone = yield* client.renewLease("gone", 30).pipe(Effect.result);
      expect(Result.isFailure(gone)).toBe(true);
      if (Result.isFailure(gone)) {
        expect(gone.failure._tag).toBe("FarmGone");
        expect(FarmClient.isGoneError(gone.failure)).toBe(true);
        expect(FarmClient.farmErrorExitCode(gone.failure)).toBe(14);
      }

      const noneFree = yield* client.createLease({ platform: "ios" }).pipe(Effect.result);
      expect(Result.isFailure(noneFree)).toBe(true);
      if (Result.isFailure(noneFree)) {
        expect(noneFree.failure._tag).toBe("FarmNoneFree");
        expect(FarmClient.farmErrorHint(noneFree.failure)).toBe("try --wait 60");
        expect(FarmClient.farmErrorExitCode(noneFree.failure)).toBe(11);
      }

      const proxy502 = yield* client.whoami().pipe(Effect.result);
      expect(Result.isFailure(proxy502)).toBe(true);
      if (Result.isFailure(proxy502)) {
        expect(proxy502.failure._tag).toBe("FarmHttpResponseError");
        expect(FarmClient.farmErrorStatus(proxy502.failure)).toBe(502);
      }
    }).pipe(Effect.provide(httpLayer));
  });

  it.effect("fetches binary screenshots with image sniffing and clamps lease log lines", () => {
    const seenUrls: Array<string> = [];
    const seenAuth: Array<string | undefined> = [];
    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) => {
        seenUrls.push(url.toString());
        seenAuth.push(request.headers.authorization);
        if (url.pathname === "/v1/devices/dev-1/screenshot") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(PNG_HEADER, { status: 200, headers: { "content-type": "image/png" } }),
            ),
          );
        }
        if (url.pathname === "/v1/leases/l-1/screenshot") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JPEG_HEADER, { status: 200, headers: { "content-type": "image/jpeg" } }),
            ),
          );
        }
        if (url.pathname === "/v1/leases/l-1/logs") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("line-1\nline-2\n", {
                status: 200,
                headers: { "content-type": "text/plain" },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 })),
        );
      }),
    );

    return Effect.gen(function* () {
      const client = yield* FarmClient.makeFarmClient({
        baseUrl: "http://127.0.0.1:8780",
        token: "default-tok",
      });

      const devShot = yield* client.deviceScreenshot("dev-1");
      expect(devShot.mimeType).toBe("image/png");
      expect(Array.from(devShot.bytes)).toStrictEqual(Array.from(PNG_HEADER));

      const leaseShot = yield* client.leaseScreenshot("l-1", {
        format: "jpeg",
        bearerToken: "handover-tok",
      });
      expect(leaseShot.mimeType).toBe("image/jpeg");
      expect(seenAuth[1]).toBe("Bearer handover-tok");

      const logs = yield* client.leaseLogs("l-1", { lines: 999_999, filter: "crash" });
      expect(logs).toBe("line-1\nline-2\n");
      expect(seenUrls[2]).toContain("lines=10000");
      expect(seenUrls[2]).toContain("filter=crash");
    }).pipe(Effect.provide(httpLayer));
  });

  it.effect("sends leaseIosDiag POST body and preserves content-type and raw bytes", () => {
    let seenUrl = "";
    let seenBody: unknown;
    let seenAuth: string | undefined;

    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) => {
        seenUrl = url.toString();
        seenBody = parseBodyJson(request);
        seenAuth = request.headers.authorization;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(new Uint8Array([0x01, 0x02, 0x03]), {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            }),
          ),
        );
      }),
    );

    return Effect.gen(function* () {
      const client = yield* FarmClient.makeFarmClient({
        baseUrl: "https://farm.example",
        token: "tok-1",
      });
      const res = yield* client.leaseIosDiag(
        "l-ios-1",
        { op: "memgraph", bundle_id: "com.onicode.dev" },
        { bearerToken: "handover-tok" },
      );
      expect(seenUrl).toBe("https://farm.example/v1/leases/l-ios-1/ios/diag");
      expect(seenAuth).toBe("Bearer handover-tok");
      expect(seenBody).toEqual({ op: "memgraph", bundle_id: "com.onicode.dev" });
      expect(res.contentType).toBe("application/octet-stream");
      expect(Array.from(res.bytes)).toEqual([1, 2, 3]);
    }).pipe(Effect.provide(httpLayer));
  });

  it.effect(
    "invokes /rpc and /rpc/checked with protocol v3 header and maps JSON-RPC errors",
    () => {
      const calls: Array<{
        readonly path: string;
        readonly protocol: string | undefined;
        readonly auth: string | undefined;
        readonly adToken: string | undefined;
        readonly body: unknown;
      }> = [];

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) => {
          calls.push({
            path: url.pathname,
            protocol: request.headers[AgentDeviceHeader.rpcProtocol],
            auth: request.headers.authorization,
            adToken: request.headers[AgentDeviceHeader.token],
            body: parseBodyJson(request),
          });
          if (url.pathname.endsWith("/rpc/checked")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                jsonResponse({
                  jsonrpc: "2.0",
                  id: 1,
                  error: { code: -32602, message: "bad params" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              jsonResponse({ jsonrpc: "2.0", id: 1, result: { ok: true, tree: [] } }),
            ),
          );
        }),
      );

      return Effect.gen(function* () {
        const client = yield* FarmClient.makeFarmClient({
          baseUrl: "https://farm.example.ts.net",
        });
        const access: Access = {
          adb: null,
          agent_device_url: "http://farm.example.ts.net/v1/leases/l-1/agent-device",
          agent_device_token: "lease-ad-tok",
          device_selector: "UDID-1",
        };

        const res = yield* client.agentDeviceRpc(access, "agent_device.command", {
          command: "snapshot",
        });
        expect(res).toStrictEqual({ ok: true, tree: [] });
        expect(calls[0]?.path).toBe("/v1/leases/l-1/agent-device/rpc");
        expect(calls[0]?.protocol).toBe(String(RPC_PROTOCOL_VERSION));
        expect(calls[0]?.auth).toBe("Bearer lease-ad-tok");
        expect(calls[0]?.adToken).toBe("lease-ad-tok");

        const checkedErr = yield* client
          .agentDeviceRpc(access, "agent_device.command", { command: "bad" }, { checked: true })
          .pipe(Effect.result);
        expect(Result.isFailure(checkedErr)).toBe(true);
        expect(calls[1]?.path).toBe("/v1/leases/l-1/agent-device/rpc/checked");
        if (Result.isFailure(checkedErr)) {
          expect(checkedErr.failure._tag).toBe("FarmAgentDeviceRpcError");
          expect(FarmClient.farmErrorStatus(checkedErr.failure)).toBe(400);
          expect(FarmClient.farmErrorCode(checkedErr.failure)).toBe("JSONRPC_-32602");
        }
      }).pipe(Effect.provide(httpLayer));
    },
  );
});

describe("FarmClient SSE /v1/events and reconnect backoff", () => {
  it.effect(
    "decodes hub events, lagged notices, Last-Event-ID, and 1,2,5,15,30s backoff via TestClock",
    () => {
      const seenLastIds: Array<string | undefined> = [];
      const recordedDelays: Array<number> = [];
      let callCount = 0;

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          callCount += 1;
          seenLastIds.push(request.headers["last-event-id"]);
          if (callCount === 1) {
            const body = [
              "id: 10",
              "event: device_changed",
              'data: {"type":"device_changed","device_id":"ios-1"}',
              "",
              "event: lagged",
              'data: {"skipped":3}',
              "",
              "",
            ].join("\n");
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(body, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                }),
              ),
            );
          }
          if (callCount <= 6) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: "connection reset",
                }),
              }),
            );
          }
          const body = [
            "id: 11",
            "event: queue_changed",
            'data: {"type":"queue_changed","waiting":2}',
            "",
            "",
          ].join("\n");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
            ),
          );
        }),
      );

      return Effect.gen(function* () {
        const client = yield* FarmClient.makeFarmClient({ baseUrl: "http://127.0.0.1:8780" });
        const reconnectDelays = yield* Queue.unbounded<number>();
        const fiber = yield* client
          .eventsWithReconnect({
            onReconnectError: (_err, _attempt, delaySeconds) => {
              recordedDelays.push(delaySeconds);
              Queue.offerUnsafe(reconnectDelays, delaySeconds);
            },
          })
          .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);

        for (const expectedSeconds of [1, 2, 5, 15, 30, 30]) {
          const delaySeconds = yield* Queue.take(reconnectDelays);
          expect(delaySeconds).toBe(expectedSeconds);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.seconds(expectedSeconds));
        }

        const messages = yield* Fiber.join(fiber);
        expect(messages).toHaveLength(3);
        expect(messages[0]).toStrictEqual({
          _tag: "Event",
          id: "10",
          event: { type: "device_changed", device_id: "ios-1" },
        });
        expect(messages[1]).toStrictEqual({
          _tag: "Lagged",
          skipped: 3,
        });
        expect(messages[2]).toStrictEqual({
          _tag: "Event",
          id: "11",
          event: { type: "queue_changed", waiting: 2 },
        });
        expect(recordedDelays).toStrictEqual([1, 2, 5, 15, 30, 30]);
        expect(seenLastIds[0]).toBeUndefined();
        expect(seenLastIds[1]).toBe("10");
        expect(seenLastIds[6]).toBe("10");
      }).pipe(Effect.provide(httpLayer));
    },
  );
});
