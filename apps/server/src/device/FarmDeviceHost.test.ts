import { describe, expect, it } from "@effect/vitest";
import {
  DeviceHostId,
  SecretProviderId,
  ThreadId,
  type FarmDeviceHostConfig,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import * as FarmDeviceHost from "./FarmDeviceHost.ts";

const HUB = "https://farm.ts.example.dev";

const makeConfig = (overrides: Partial<FarmDeviceHostConfig> = {}): FarmDeviceHostConfig => ({
  kind: "farm",
  id: DeviceHostId.make("office-farm"),
  label: "Office Farm",
  hubUrl: HUB,
  token: "",
  sticky: true,
  stopOnRelease: false,
  iosMode: "slim",
  maxLeases: 2,
  maxLeaseMinutes: 60,
  ...overrides,
});

const makeSecretResolver = (
  values: Readonly<Record<string, string>>,
): SecretResolver.SecretResolver["Service"] =>
  SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) => Effect.succeed(references.map(({ reference }) => values[reference])),
    invalidate: () => Effect.void,
  });

const makeHttpLayer = (
  handle: (request: HttpClientRequest.HttpClientRequest) => Response | Promise<Response>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.promise(() => Promise.resolve(handle(request))).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ),
  );

const baseLayer = (
  handle: (request: HttpClientRequest.HttpClientRequest) => Response | Promise<Response>,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly secrets?: Readonly<Record<string, string>>;
  } = {},
) =>
  Layer.mergeAll(
    NodeFileSystem.layer,
    NodePath.layer,
    makeHttpLayer(handle),
    Layer.succeed(HostProcess.Environment, options.env ?? {}),
    Layer.succeed(SecretResolver.SecretResolver, makeSecretResolver(options.secrets ?? {})),
  );

const MINIMAL_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("FarmDeviceHost helpers", () => {
  it("normalizes proxy-downgraded http/ws access URLs for https hubs", () => {
    expect(
      FarmDeviceHost.normalizeProxyUrl(
        "https://devicefarm.ts.example.dev",
        "http://devicefarm.ts.example.dev:80/v1/leases/l1/agent-device",
      ),
    ).toBe("https://devicefarm.ts.example.dev/v1/leases/l1/agent-device");
    expect(
      FarmDeviceHost.normalizeProxyUrl(
        "https://devicefarm.ts.example.dev",
        "ws://devicefarm.ts.example.dev:80/v1/leases/l1/input",
      ),
    ).toBe("wss://devicefarm.ts.example.dev/v1/leases/l1/input");
    expect(
      FarmDeviceHost.normalizeProxyUrl(
        "http://127.0.0.1:57380",
        "http://127.0.0.1:57380/v1/leases/l1/stream",
      ),
    ).toBe("http://127.0.0.1:57380/v1/leases/l1/stream");
  });

  it("parses farm CLI config.toml hub profiles and legacy keys", () => {
    const parsed = FarmDeviceHost.parseFarmConfigToml(`
      # comment
      default_hub = "office"
      hub = "https://legacy.example.dev/"
      token = "legacy-tok"

      [hubs.office]
      url = "https://office.ts.example.dev/"
      token_file = "~/.config/farm/office.token"

      [hubs."staging-eu"]
      url = 'https://staging.example.dev'
      token = "stg-tok" # inline comment
    `);
    expect(parsed.defaultHub).toBe("office");
    expect(parsed.legacyHub).toBe("https://legacy.example.dev");
    expect(parsed.legacyToken).toBe("legacy-tok");
    expect(parsed.hubs).toEqual([
      {
        name: "office",
        url: "https://office.ts.example.dev",
        tokenFile: "~/.config/farm/office.token",
      },
      {
        name: "staging-eu",
        url: "https://staging.example.dev",
        token: "stg-tok",
      },
    ]);
  });

  it("formats device names using model for generic labels and serial suffixes for duplicates", () => {
    const names = FarmDeviceHost.formatFarmDeviceNames([
      { id: "android-1", name: "samsung SM-G980F", model: "SM-G980F", serial: "RF8N129TV6L" },
      { id: "android-2", name: "samsung SM-G980F", model: "SM-G980F", serial: "RF8N12EQM1K" },
      { id: "ios-1", name: "iPhone", model: "iPhone 12", serial: "00008101" },
      { id: "ios-vp1", name: "duo-ios272", model: "iPhone19,4", serial: null },
    ]);
    expect(
      FarmDeviceHost.normalizeProxyUrl(HUB, "https://attacker.example/v1/leases/lse_1/stream"),
    ).toBeNull();
    expect(FarmDeviceHost.normalizeProxyUrl(HUB, "file:///etc/passwd")).toBeNull();
    expect(FarmDeviceHost.normalizeHubUrl(`${HUB}/subpath`)).toBeNull();
    expect(names.get("android-1")).toBe("samsung SM-G980F · TV6L");
    expect(names.get("android-2")).toBe("samsung SM-G980F · QM1K");
    expect(names.get("ios-1")).toBe("iPhone 12");
    expect(names.get("ios-vp1")).toBe("duo-ios272");
  });

  it.effect("resolves token priority, isolates origins, and discovers local + config hubs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "oni-farm-test-" });
      const configPath = path.join(tmp, "config.toml");
      const tokenFile = path.join(tmp, "office.token");
      const localDir = path.join(tmp, "local-farm");
      yield* fs.makeDirectory(localDir, { recursive: true });
      yield* fs.writeFileString(tokenFile, "file-secret\n");
      yield* fs.writeFileString(
        configPath,
        `default_hub = "office"\n[hubs.office]\nurl = "${HUB}"\ntoken_file = "${tokenFile}"\n`,
      );
      yield* fs.writeFileString(path.join(localDir, "local.url"), "http://127.0.0.1:57380\n");
      yield* fs.writeFileString(path.join(localDir, "local.token"), "local-secret\n");

      const env: NodeJS.ProcessEnv = {
        FARM_CONFIG: configPath,
        FARM_LOCAL_DIR: localDir,
      };
      const secrets = makeSecretResolver({ "farm#tok": "resolved-secret" });

      // Saved secret wins for same origin, but never leaks to another origin.
      const saved = {
        hubUrl: HUB,
        token: { provider: SecretProviderId.make("homelab"), reference: "farm#tok" },
      };
      expect(yield* FarmDeviceHost.resolveFarmToken(secrets, HUB, saved, env)).toEqual({
        token: "resolved-secret",
        source: "settings",
      });
      expect(
        yield* FarmDeviceHost.resolveFarmToken(secrets, "https://other.example.dev", saved, env),
      ).toBeNull();

      // Config token_file applies when no settings token is stored.
      expect(yield* FarmDeviceHost.resolveFarmToken(secrets, HUB, undefined, env)).toEqual({
        token: "file-secret",
        source: "config",
      });

      // Local daemon token applies to matching loopback hub.
      expect(
        yield* FarmDeviceHost.resolveFarmToken(secrets, "http://127.0.0.1:57380", undefined, env),
      ).toEqual({
        token: "local-secret",
        source: "local",
      });

      // Discovery probes both hubs and never exposes tokens.
      const discovered = yield* FarmDeviceHost.discoverFarmHubs(env);
      expect(discovered.hubs).toEqual([
        {
          name: "office",
          hubUrl: HUB,
          source: "config",
          hasToken: true,
          isDefault: true,
          reachable: true,
          hubVersion: "0.3.0",
          deviceCount: 1,
        },
        {
          name: "local",
          hubUrl: "http://127.0.0.1:57380",
          source: "local",
          hasToken: true,
          isDefault: false,
          reachable: false,
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        baseLayer((request) => {
          const url = new URL(request.url);
          if (url.origin === HUB && url.pathname === "/healthz") {
            return Response.json({ ok: true, version: "0.3.0" });
          }
          if (url.origin === HUB && url.pathname === "/v1/devices") {
            return Response.json([
              { id: "d1", platform: "android", kind: "real", online: true, disabled: false },
            ]);
          }
          return new Response("unreachable", { status: 503 });
        }),
      ),
    ),
  );
});

describe("FarmDeviceHost lifecycle", () => {
  it.effect("checks zero-token Tailscale WhoIs identity and omits unlimited admin max_leases", () =>
    Effect.gen(function* () {
      const identity = yield* FarmDeviceHost.farmIdentity(HUB, null);
      expect(identity).toEqual({
        hubUrl: HUB,
        signedInAs: "dev@example.com",
        role: "admin",
        authMethod: "tailscale",
        hubVersion: "0.3.0",
        deviceCount: 2,
        onlineDeviceCount: 1,
        agentCount: 1,
        onlineAgentCount: 1,
        limits: { defaultLeaseMinutes: 60, maxLeaseMinutes: 1440 },
      });
    }).pipe(
      Effect.provide(
        baseLayer((request) => {
          const url = new URL(request.url);
          expect(request.headers.authorization).toBeUndefined();
          if (url.pathname === "/v1/whoami") {
            return Response.json({
              principal: "dev@example.com",
              kind: "user",
              admin: true,
              limits: { max_leases: 4294967295, default_minutes: 60, max_minutes: 1440 },
            });
          }
          if (url.pathname === "/v1/status") {
            return Response.json({
              version: "0.3.0",
              queue: 0,
              agents: [{ id: "mac-studio", drained: false }],
            });
          }
          if (url.pathname === "/v1/devices") {
            return Response.json([
              { id: "a", platform: "ios", kind: "virtual", online: true, disabled: false },
              { id: "b", platform: "ios", kind: "real", online: false, disabled: true },
            ]);
          }
          return new Response("not found", { status: 404 });
        }),
      ),
    ),
  );

  it.effect(
    "lists devices, leases with capability-aware agent_device, streams, screenshots, renews, and releases",
    () =>
      Effect.gen(function* () {
        const leasePayloads: Array<Record<string, unknown>> = [];
        const deleteUrls: Array<string> = [];
        let renewStatus = 200;
        let leaseCounter = 0;
        let activeLeases: Record<string, string> = {};
        let changes = 0;

        const hostConfig = makeConfig({ maxLeases: 2, stopOnRelease: true });
        const host = yield* FarmDeviceHost.make(
          hostConfig,
          Effect.succeed(hostConfig),
          Effect.sync(() => {
            changes++;
          }),
        ).pipe(
          Effect.provide(
            baseLayer((request) => {
              const url = new URL(request.url);
              if (url.pathname === "/v1/events") {
                return new Response("", {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                });
              }
              if (url.pathname === "/v1/status") {
                return Response.json({
                  version: "0.3.0",
                  queue: 1,
                  agents: [
                    { id: "minipc", drained: false },
                    { id: "mac-studio", drained: false },
                    { id: "drained-box", drained: true },
                  ],
                });
              }
              if (url.pathname === "/v1/devices") {
                return Response.json([
                  {
                    id: "android-1",
                    platform: "android",
                    kind: "real",
                    driver: "android-usb",
                    serial: "RF8N129TV6L",
                    model: "SM-G980F",
                    name: "samsung SM-G980F",
                    os_version: "16",
                    class: "phone",
                    state: "ready",
                    agent: "minipc",
                    online: true,
                    disabled: false,
                    lease_id: activeLeases["android-1"] ?? null,
                    capabilities: {
                      adb: true,
                      agent_device: false,
                      stream: true,
                      mjpeg: true,
                      screenshot: true,
                    },
                  },
                  {
                    id: "ios-vphone-1",
                    platform: "ios",
                    kind: "virtual",
                    driver: "vphone",
                    model: "iPhone17,3",
                    name: "ip16-ios272",
                    os_version: "27.2.1",
                    class: "phone",
                    state: "stopped",
                    agent: "mac-studio",
                    online: true,
                    disabled: false,
                    lease_id: activeLeases["ios-vphone-1"] ?? null,
                    capabilities: {
                      adb: false,
                      agent_device: true,
                      stream: true,
                      mjpeg: true,
                      screenshot: true,
                    },
                  },
                  {
                    id: "android-busy",
                    platform: "android",
                    kind: "real",
                    driver: "android-usb",
                    name: "Busy Phone",
                    os_version: "16",
                    state: "leased",
                    agent: "minipc",
                    online: true,
                    disabled: false,
                    leased_by: "other@example.com",
                    lease_id: "lse_other",
                  },
                  {
                    id: "android-drained",
                    platform: "android",
                    kind: "real",
                    name: "Drained Phone",
                    os_version: "16",
                    state: "ready",
                    agent: "drained-box",
                    online: true,
                    disabled: false,
                  },
                ]);
              }
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                return (async () => {
                  const body = JSON.parse(
                    new TextDecoder().decode(
                      request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
                    ),
                  ) as Record<string, unknown>;
                  leasePayloads.push(body);
                  const id = `lse_${++leaseCounter}`;
                  const devId = String(body.device);
                  activeLeases[devId] = id;
                  const withAd = body.agent_device === true;
                  return Response.json({
                    id,
                    device_id: devId,
                    platform: devId.startsWith("ios") ? "ios" : "android",
                    device_name: devId,
                    expires_at: 1_900_000_000,
                    access: {
                      stream_url: `http://farm.ts.example.dev:80/v1/leases/${id}/stream`,
                      mjpeg_url: `http://farm.ts.example.dev:80/v1/leases/${id}/stream.mjpeg`,
                      input_ws_url: `ws://farm.ts.example.dev:80/v1/leases/${id}/input`,
                      screenshot_url: `http://farm.ts.example.dev:80/v1/leases/${id}/screenshot`,
                      ...(withAd
                        ? {
                            agent_device_url: `http://farm.ts.example.dev:80/v1/leases/${id}/agent-device`,
                            agent_device_token: `ad-tok-${id}`,
                          }
                        : {}),
                    },
                  });
                })();
              }
              if (url.pathname.endsWith("/screenshot")) {
                expect(url.searchParams.get("format")).toBe("png");
                return new Response(MINIMAL_PNG, {
                  status: 200,
                  headers: { "content-type": "image/png" },
                });
              }
              if (url.pathname.endsWith("/renew")) {
                return renewStatus === 200
                  ? Response.json({
                      id: url.pathname.split("/")[3],
                      device_id: "android-1",
                      platform: "android",
                      expires_at: 1_900_000_900,
                    })
                  : Response.json({ error: "lease ended", code: "LEASE_ENDED" }, { status: 410 });
              }
              if (url.pathname.startsWith("/v1/leases/") && request.method === "DELETE") {
                deleteUrls.push(`${url.pathname}${url.search}`);
                const endedId = url.pathname.split("/")[3];
                activeLeases = Object.fromEntries(
                  Object.entries(activeLeases).filter(([, value]) => value !== endedId),
                );
                return Response.json({ ok: true });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const firstList = yield* ready.devices.list;
        expect(firstList.devices.map((d) => [d.id, d.name, d.version, d.physical])).toEqual([
          ["android-1", "samsung SM-G980F", "Android 16", true],
          ["ios-vphone-1", "ip16-ios272", "iOS 27.2.1", false],
        ]);
        const summary = yield* host.summary;
        expect(summary.kind).toBe("farm");
        if (summary.kind === "farm") {
          expect(summary.hubVersion).toBe("0.3.0");
          expect(summary.queueWaiting).toBe(1);
          expect(summary.agents?.length).toBe(3);
        }

        // Lease Android phone without agent-device: requests agent_device: false.
        const androidLease = yield* ready.devices.boot(firstList.devices[0]!, {
          threadId: ThreadId.make("t-1"),
        });
        expect(androidLease).toBe("lse_1");
        expect(leasePayloads[0]).toMatchObject({
          device: "android-1",
          agent_device: false,
          purpose: "onicode:t-1",
        });

        // Upstreams route AVCC, MJPEG, and input WS with normalized https/wss URLs and no auth header (Tailscale WhoIs).
        const avcc = yield* ready.upstream!(
          `/vendor/serve-sim/helper/${androidLease}/stream.avcc`,
          new URLSearchParams(),
        );
        expect(avcc).toEqual({
          url: `${HUB}/v1/leases/lse_1/stream`,
          headers: {},
          protocols: [],
        });
        const mjpeg = yield* ready.upstream!(
          `/vendor/serve-sim/helper/${androidLease}/stream.mjpeg`,
          new URLSearchParams(),
        );
        expect(mjpeg?.url).toBe(`${HUB}/v1/leases/lse_1/stream.mjpeg`);
        const input = yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: androidLease }),
        );
        expect(input?.url).toBe("wss://farm.ts.example.dev/v1/leases/lse_1/input");

        // Screenshot works directly via GET /v1/leases/{id}/screenshot?format=png.
        const shot = yield* ready.devices.screenshot({
          ...firstList.devices[0]!,
          id: androidLease,
          booted: true,
        });
        expect(Array.from(shot.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

        // agentEndpoint explains clearly when agent-device is disabled on that agent.
        const adErr = yield* ready.devices.agentEndpoint!(androidLease).pipe(Effect.flip);
        expect(adErr.reason).toContain("agent-device");

        // Lease vphone with agent-device: requests agent_device: true and exposes normalized agentEndpoint.
        const iosLease = yield* ready.devices.boot(firstList.devices[1]!, {
          threadId: ThreadId.make("t-2"),
        });
        expect(iosLease).toBe("lse_2");
        expect(leasePayloads[1]).toMatchObject({
          device: "ios-vphone-1",
          ephemeral: false,
          agent_device: true,
          mode: "slim",
        });
        expect(yield* ready.devices.agentEndpoint!(iosLease)).toEqual({
          baseUrl: `${HUB}/v1/leases/lse_2/agent-device`,
          token: "ad-tok-lse_2",
          agentDeviceId: null,
          session: "farm-lse_2",
        });

        // Re-opening the same farmDeviceId reuses the existing lease without double-leasing.
        expect(yield* ready.devices.boot(firstList.devices[1]!)).toBe(iosLease);

        // Shutting down virtual device with stopOnRelease sends ?stop=true without deleting it.
        yield* ready.devices.shutdown({ id: iosLease, platform: "ios" });
        expect(deleteUrls).toEqual(["/v1/leases/lse_2?stop=true"]);

        // Renewing a lease that returns 410 forgets it immediately and notifies onChange.
        renewStatus = 410;
        yield* TestClock.adjust(Duration.minutes(3));
        const afterExpiry = yield* ready.devices.list;
        expect(afterExpiry.devices.some((d) => d.id === androidLease)).toBe(false);
        expect(changes).toBeGreaterThan(0);

        yield* host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps leases alive on SSE created events, forgets them on terminal SSE actions, and ignores stale list snapshots",
    () =>
      Effect.gen(function* () {
        let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let activeLeaseId: string | null = null;
        let holdDevicesResolve: () => void = () => {};
        let holdNextDevices = false;
        let deviceListInFlightResolve: () => void = () => {};
        let changes = 0;

        const hostConfig = makeConfig({ maxLeases: 2 });
        const host = yield* FarmDeviceHost.make(
          hostConfig,
          Effect.succeed(hostConfig),
          Effect.sync(() => {
            changes++;
          }),
        ).pipe(
          Effect.provide(
            baseLayer(async (request) => {
              const url = new URL(request.url);
              if (url.pathname === "/v1/events") {
                const stream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    sseController = controller;
                  },
                });
                return new Response(stream, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                });
              }
              if (url.pathname === "/v1/status") {
                return Response.json({ version: "0.3.0", queue: 0, agents: [] });
              }
              if (url.pathname === "/v1/devices") {
                const snapshotLeaseId = activeLeaseId;
                if (holdNextDevices) {
                  holdNextDevices = false;
                  deviceListInFlightResolve();
                  await new Promise<void>((resolve) => {
                    holdDevicesResolve = resolve;
                  });
                }
                return Response.json([
                  {
                    id: "android-1",
                    platform: "android",
                    kind: "real",
                    driver: "android-usb",
                    model: "SM-G980F",
                    name: "samsung SM-G980F",
                    os_version: "16",
                    class: "phone",
                    state: "ready",
                    online: true,
                    disabled: false,
                    lease_id: snapshotLeaseId,
                    capabilities: { stream: true, mjpeg: true, screenshot: true },
                  },
                ]);
              }
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                activeLeaseId = "lse_live";
                return Response.json({
                  id: "lse_live",
                  device_id: "android-1",
                  platform: "android",
                  device_name: "samsung SM-G980F",
                  expires_at: 1_900_000_000,
                  access: {
                    stream_url: `${HUB}/v1/leases/lse_live/stream`,
                    mjpeg_url: `${HUB}/v1/leases/lse_live/stream.mjpeg`,
                    input_ws_url: `wss://farm.ts.example.dev/v1/leases/lse_live/input`,
                    screenshot_url: `${HUB}/v1/leases/lse_live/screenshot`,
                  },
                });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const initial = yield* ready.devices.list;
        const android = initial.devices[0]!;

        // Start a slow /v1/devices fetch (captured before leasing) while openLease runs concurrently.
        holdNextDevices = true;
        const inFlight = new Promise<void>((resolve) => {
          deviceListInFlightResolve = resolve;
        });
        const staleListFiber = yield* Effect.forkChild(ready.devices.list);
        yield* Effect.promise(() => inFlight);

        const leaseId = yield* ready.devices.boot(android);
        expect(leaseId).toBe("lse_live");

        // Release the stale /v1/devices snapshot (which had lease_id: null).
        holdDevicesResolve();
        yield* Fiber.join(staleListFiber);

        // The fresh lease must survive the stale snapshot!
        expect(
          yield* ready.upstream!(
            `/vendor/serve-sim/helper/${leaseId}/stream.avcc`,
            new URLSearchParams(),
          ),
        ).not.toBeNull();

        // Hub emits SSE `created` after POST /v1/leases returns — must NOT drop the lease!
        const encoder = new TextEncoder();
        sseController!.enqueue(
          encoder.encode(
            `event: lease_changed\ndata: {"lease_id":"lse_live","device_id":"android-1","action":"created"}\n\n`,
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(
          yield* ready.upstream!(
            `/vendor/serve-sim/helper/${leaseId}/stream.avcc`,
            new URLSearchParams(),
          ),
        ).not.toBeNull();

        // Hub emits terminal SSE `revoked` — must forget the lease immediately and notify!
        const changesBeforeRevoke = changes;
        sseController!.enqueue(
          encoder.encode(
            `event: lease_changed\ndata: {"lease_id":"lse_live","device_id":"android-1","action":"revoked"}\n\n`,
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(
          yield* ready.upstream!(
            `/vendor/serve-sim/helper/${leaseId}/stream.avcc`,
            new URLSearchParams(),
          ),
        ).toBeNull();
        expect(changes).toBeGreaterThan(changesBeforeRevoke);

        sseController!.close();
        yield* host.stop;
      }).pipe(Effect.scoped),
  );
});
