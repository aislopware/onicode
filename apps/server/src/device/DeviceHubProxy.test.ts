import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CLIENT_VERSION_HEADER,
  LOCAL_DEVICE_HOST_ID,
  type AuthEnvironmentScope,
} from "@onicode/contracts";
import packageJson from "../../package.json" with { type: "json" };
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  fail = false,
  authError?: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
  upstream?: DeviceHost.DeviceHostReady["upstream"],
  stream?: ReadableStream<Uint8Array>,
  invalidated?: Promise<void>,
  endsDevices = false,
) => {
  let finalized = 0;
  const requests: string[] = [];
  const screenshots: Array<Parameters<DeviceService.DeviceService["Service"]["screenshot"]>[0]> =
    [];
  const reconciliations: Array<{ hostId: string; deviceId: string }> = [];
  const headers: Array<Readonly<Record<string, string>>> = [];
  const unexpectedOperation = Effect.die("Unexpected device operation");
  const client = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      requests.push(request.url);
      headers.push(request.headers);
      signal.addEventListener("abort", () => {
        finalized++;
      });
      if (fail) return yield* Effect.die(new Error("upstream failed"));
      return HttpClientResponse.fromWeb(
        request,
        new Response(stream ?? "frame", {
          headers: {
            "set-cookie": "upstream=1",
            "clear-site-data": '"*"',
            "content-type": "text/html",
            "content-security-policy": "script-src *",
          },
        }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    DeviceHubProxy.layer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            authError
              ? Effect.fail(authError)
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  scopes,
                }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(DeviceService.DeviceService)({
          currentReadiness: (hostId) =>
            Effect.succeed({
              hostId: hostId ?? LOCAL_DEVICE_HOST_ID,
              nodePath: "node",
              hub: { origin: "http://hub.test", token: "hub-token" },
              devices: {
                list: unexpectedOperation,
                boot: () => unexpectedOperation,
                attach: () => unexpectedOperation,
                shutdown: () => unexpectedOperation,
                screenshot: () => unexpectedOperation,
                ...(endsDevices ? { endsDevices: true } : {}),
              },
              run: () => unexpectedOperation,
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(upstream ? { upstream } : {}),
            }),
          reconcileEndedDevices: (hostId, deviceId) =>
            Effect.sync(() => {
              reconciliations.push({ hostId, deviceId });
            }),
          retryHost: () => Effect.die("retryHost must not be called from media route miss"),
          screenshot: (input) =>
            Effect.sync(() => {
              screenshots.push(input);
              return {
                device: {
                  hostId: input.hostId ?? LOCAL_DEVICE_HOST_ID,
                  id: input.deviceId,
                  platform: "ios",
                  name: "Phone",
                  version: "27.0",
                  booted: true,
                  physical: false,
                },
                png: new Uint8Array([137, 80, 78, 71]),
              };
            }),
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          awaitInvalidation: () => (invalidated ? Effect.promise(() => invalidated) : Effect.never),
        }),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  const versionedHandler = (request: Request) => {
    if (request.headers.has(CLIENT_VERSION_HEADER)) return handler(request);
    const nextHeaders = new Headers(request.headers);
    nextHeaders.set(CLIENT_VERSION_HEADER, packageJson.version);
    return handler(new Request(request, { headers: nextHeaders }));
  };
  return {
    handler: versionedHandler,
    rawHandler: handler,
    requests,
    screenshots,
    reconciliations,
    headers,
    finalized: () => finalized,
  };
};

describe("device hub proxy", () => {
  it("releases the upstream response after forwarding its body and strips tickets", async () => {
    const { handler, requests, finalized } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(
      new Request("http://onicode.test/api/device-hub/api/devices?wsTicket=secret"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("frame");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("clear-site-data")).toBeNull();
    // Opened as a page, a hub response gets an opaque origin and no script.
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(requests).toEqual(["http://hub.test/api/devices"]);
    expect(finalized()).toBe(1);
  });

  it("rejects Bearer-authenticated media requests missing or mismatching client version with 426", async () => {
    const { rawHandler, requests } = fixture([AuthOrchestrationReadScope]);
    const missingVersion = await rawHandler(
      new Request("http://onicode.test/api/device-hub/api/devices"),
    );
    expect(missingVersion.status).toBe(426);
    const outdatedVersion = await rawHandler(
      new Request("http://onicode.test/api/device-hub/api/devices", {
        headers: { [CLIENT_VERSION_HEADER]: "0.0.1" },
      }),
    );
    expect(outdatedVersion.status).toBe(426);
    expect(requests).toEqual([]);
  });

  it("stops an open HTTP stream and releases its upstream on session invalidation", async () => {
    const invalidated = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array([1])),
    });
    const { handler, finalized } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      undefined,
      stream,
      invalidated.promise,
    );
    const response = await handler(
      new Request("http://onicode.test/api/device-hub/vendor/serve-sim/helper/device/stream.avcc"),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1]) });
    invalidated.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(finalized()).toBe(1);
  });

  it.each(["/vendor/serve-sim/helper/ws", "/vendor/serve-emu/ws"])(
    "rejects input socket %s for a read-only session",
    async (path) => {
      const { handler, requests } = fixture([AuthOrchestrationReadScope]);
      const response = await handler(
        new Request(`http://onicode.test/api/device-hub${path}`, {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(response.status).toBe(403);
      expect(requests).toEqual([]);
    },
  );

  it("requires operate scope for stream tuning", async () => {
    const readOnly = fixture([AuthOrchestrationReadScope]);
    const path = "http://onicode.test/api/device-hub/vendor/serve-emu/api/stream-settings";
    expect((await readOnly.handler(new Request(path, { method: "POST" }))).status).toBe(403);
    const operator = fixture([AuthOrchestrationOperateScope]);
    const response = await operator.handler(new Request(path, { method: "POST" }));
    expect(response.status).toBe(200);
    await response.text();
  });

  it("lets a viewer negotiate a WebRTC stream with read scope", async () => {
    const { handler, requests, headers } = fixture([AuthOrchestrationReadScope]);
    const offer = await handler(
      new Request(
        "http://onicode.test/api/device-hub/vendor/serve-sim/helper/udid-1/webrtc/offer",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"type":"offer"}',
        },
      ),
    );
    expect(offer.status).toBe(200);
    await offer.text();
    expect(requests).toEqual(["http://hub.test/vendor/serve-sim/helper/udid-1/webrtc/offer"]);
    expect(headers[0]?.["content-type"]).toBe("application/json");
  });

  it("lets a viewer read Android stream capabilities and signal WebRTC with read scope", async () => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const hub = "http://onicode.test/api/device-hub/vendor/serve-emu";
    const api = await handler(new Request(`${hub}/api?device=session-1`));
    expect(api.status).toBe(200);
    await api.text();
    for (const action of ["offer", "close"]) {
      const signal = await handler(
        new Request(`${hub}/webrtc/${action}?device=session-1`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"sessionId":"viewer"}',
        }),
      );
      expect(signal.status).toBe(200);
      await signal.text();
    }
    expect(requests).toEqual([
      "http://hub.test/vendor/serve-emu/api?device=session-1",
      "http://hub.test/vendor/serve-emu/webrtc/offer?device=session-1",
      "http://hub.test/vendor/serve-emu/webrtc/close?device=session-1",
    ]);
    expect((await handler(new Request(`${hub}/api`, { method: "POST" }))).status).toBe(405);
    expect((await handler(new Request(`${hub}/webrtc/offer`))).status).toBe(405);
  });

  it("sends requests a host routes itself to its upstream with its credentials", async () => {
    const { handler, requests, headers } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      (hubPath, search) =>
        Effect.succeed(
          hubPath === "/vendor/serve-sim/api"
            ? {
                url: `https://session.test${hubPath.slice("/vendor/serve-sim".length)}?${search}`,
                headers: { authorization: "Bearer session-token" },
                protocols: [],
              }
            : null,
        ),
    );
    const routed = await handler(
      new Request(
        "http://onicode.test/api/device-hub/vendor/serve-sim/api?device=udid-1&hostId=eas",
        {
          headers: { authorization: "Bearer environment-token" },
        },
      ),
    );
    expect(routed.status).toBe(200);
    expect(routed.headers.get("set-cookie")).toBeNull();
    await routed.text();
    expect(requests).toEqual(["https://session.test/api?device=udid-1"]);
    expect(headers[0]?.authorization).toBe("Bearer session-token");
    const unrouted = await handler(
      new Request("http://onicode.test/api/device-hub/vendor/serve-sim/helper/udid-2/stream.mjpeg"),
    );
    expect(unrouted.status).toBe(404);
    expect(requests).toHaveLength(1);
  });

  it("reconciles ended-device hosts asynchronously with the requested device id without calling retryHost", async () => {
    const { handler, reconciliations } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      () => Effect.succeed(null),
      undefined,
      undefined,
      true,
    );
    const avccMiss = await handler(
      new Request(
        "http://onicode.test/api/device-hub/vendor/serve-sim/helper/lease%201/stream.avcc?hostId=farm-1",
      ),
    );
    expect(avccMiss.status).toBe(404);
    const queryMiss = await handler(
      new Request(
        "http://onicode.test/api/device-hub/vendor/serve-emu/api?device=eas-2&hostId=eas",
      ),
    );
    expect(queryMiss.status).toBe(404);
    const malformed = await handler(
      new Request(
        "http://onicode.test/api/device-hub/vendor/serve-sim/helper/%E0%A4%A/stream.avcc?hostId=farm-1",
      ),
    );
    expect(malformed.status).toBe(404);
    const deviceless = await handler(
      new Request("http://onicode.test/api/device-hub/vendor/serve-sim/api?hostId=farm-1"),
    );
    expect(deviceless.status).toBe(404);
    expect(reconciliations).toEqual([
      { hostId: "farm-1", deviceId: "lease 1" },
      { hostId: "eas", deviceId: "eas-2" },
    ]);
  });

  it("never forwards the vendor shell endpoint", async () => {
    const { handler, requests } = fixture([AuthOrchestrationOperateScope]);
    expect(
      (
        await handler(
          new Request("http://onicode.test/api/device-hub/vendor/serve-sim/exec", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(404);
    expect(requests).toEqual([]);
  });

  it.each(["serve-sim", "serve-emu"])(
    "captures %s screenshots through hosts with their own stream routing",
    async (vendor) => {
      const { handler, requests, screenshots } = fixture(
        [AuthOrchestrationReadScope],
        false,
        undefined,
        () => Effect.succeed(null),
      );
      const response = await handler(
        new Request(
          `http://onicode.test/api/device-hub/vendor/${vendor}/api/screenshot?device=udid-1&hostId=pool`,
          {
            method: "POST",
          },
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(
        new Uint8Array([137, 80, 78, 71]),
      );
      expect(requests).toEqual([]);
      expect(screenshots).toEqual([{ hostId: "pool", deviceId: "udid-1" }]);
    },
  );
});

it.each([
  [new EnvironmentAuth.ServerAuthMissingCredentialError({}), 401],
  [
    new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
      cause: new Error("private credential diagnostic"),
    }),
    500,
  ],
] as const)("translates authentication failure to HTTP %s", async (error, status) => {
  const { handler, requests } = fixture([], false, error);
  const response = await handler(new Request("http://onicode.test/api/device-hub/api/devices"));
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("private credential diagnostic");
  expect(requests).toEqual([]);
});
