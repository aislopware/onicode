import { describe, expect, it } from "@effect/vitest";
import {
  DeviceHostId,
  SecretProviderId,
  ThreadId,
  type FarmDeviceHostConfig,
} from "@onicode/contracts";
import { FarmConflict, FarmNoneFree, FarmUnauthorized } from "@onicode/devicefarm-contracts/errors";
import type {
  DeviceView,
  LeaseView,
  StatusView,
  WhoAmI,
} from "@onicode/devicefarm-contracts/views";
import { FarmClient } from "@onicode/devicefarm-core/client";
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
  handle: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response | Promise<Response>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.promise(() => Promise.resolve(handle(request, url))).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ),
  );

const baseLayer = (
  handle: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response | Promise<Response>,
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

    const currentParsed = FarmDeviceHost.parseFarmConfigToml(`
      current = "office"

      [hubs.office]
      url = "https://office.ts.example.dev/"
    `);
    expect(currentParsed.defaultHub).toBe("office");
    expect(currentParsed.hubs).toEqual([{ name: "office", url: "https://office.ts.example.dev" }]);
  });

  it("formats typed contract FarmHttpError and FarmTransportError failures", () => {
    expect(
      FarmDeviceHost.describeHubFailure(
        new FarmUnauthorized({ error: "missing token", code: "UNAUTHORIZED" }),
        HUB,
        "Office Farm",
        false,
      ),
    ).toContain("requires authentication");
    expect(
      FarmDeviceHost.describeHubFailure(
        new FarmUnauthorized({ error: "bad token", code: "UNAUTHORIZED" }),
        HUB,
        "Office Farm",
        true,
      ),
    ).toContain("refused the bearer token for Office Farm");
    expect(
      FarmDeviceHost.describeHubFailure(
        new FarmConflict({
          error: "lease id in use",
          code: "LEASE_ID_IN_USE",
          hint: "retry without reusing the id",
        }),
        HUB,
        "Office Farm",
        true,
      ),
    ).toBe("lease id in use retry without reusing the id");
    expect(
      FarmDeviceHost.describeHubFailure(
        new FarmNoneFree({ error: "all devices busy", code: "NONE_FREE", hint: "try later" }),
        HUB,
        "Office Farm",
        true,
      ),
    ).toBe("The Device Farm hub could not complete the request: all devices busy try later");
    expect(
      FarmDeviceHost.describeHubFailure(
        new FarmClient.FarmTransportError({ operation: "GET /v1/devices" }),
        HUB,
        "Office Farm",
        false,
      ),
    ).toBe(`Could not reach the Device Farm hub at ${HUB}.`);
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
        baseLayer((_request, url) => {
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
        baseLayer((request, url) => {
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
            baseLayer((request, url) => {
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
            baseLayer(async (request, url) => {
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

  it.effect(
    "decodes canonical contract views, /v1/identity fallback with legacy limits, and typed HubEvent SSE frames",
    () =>
      Effect.gen(function* () {
        const canonicalIdentity = yield* FarmDeviceHost.farmIdentity(HUB, "tok-1").pipe(
          Effect.provide(
            baseLayer((request, url) => {
              expect(request.headers.authorization).toBe("Bearer tok-1");
              if (url.pathname === "/v1/whoami") {
                return Response.json({
                  principal: "alice@example.com",
                  kind: "user",
                  display_name: "Alice",
                  node: "macbook",
                  ip: "100.64.0.10",
                  admin: false,
                  limits: { max_leases: 3, default_minutes: 30, max_minutes: 120 },
                } satisfies WhoAmI);
              }
              if (url.pathname === "/v1/status") {
                return Response.json({
                  version: "0.4.0",
                  agents: [
                    {
                      id: "mac-studio",
                      hostname: "mac-studio.local",
                      capabilities: {
                        adb: true,
                        agent_device: true,
                        stream: true,
                        mjpeg: true,
                        screenshot: true,
                      },
                      drained: false,
                    },
                  ],
                  queue: 0,
                  victorialogs: null,
                } satisfies StatusView);
              }
              if (url.pathname === "/v1/devices") {
                return Response.json([
                  {
                    id: "ios-sim-1",
                    platform: "ios",
                    kind: "virtual",
                    driver: "ios-simulator",
                    serial: "UDID-SIM-1",
                    model: "iPhone 16 Pro",
                    name: "iPhone 16 Pro",
                    os_version: "18.2",
                    class: "phone",
                    state: "ready",
                    tags: [],
                    capabilities: {
                      adb: false,
                      agent_device: true,
                      stream: true,
                      mjpeg: true,
                      screenshot: true,
                    },
                    props: {},
                    agent: "mac-studio",
                    online: true,
                    disabled: false,
                    adb_port: null,
                    leased_by: null,
                    lease_id: null,
                    lease_expires_at: null,
                    lease_created_at: null,
                    lease_purpose: null,
                  } satisfies DeviceView,
                ]);
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );
        expect(canonicalIdentity).toEqual({
          hubUrl: HUB,
          signedInAs: "alice@example.com",
          role: "user",
          authMethod: "token",
          hubVersion: "0.4.0",
          deviceCount: 1,
          onlineDeviceCount: 1,
          agentCount: 1,
          onlineAgentCount: 1,
          limits: { defaultLeaseMinutes: 30, maxLeaseMinutes: 120, maxConcurrentLeases: 3 },
        });

        const fallbackIdentity = yield* FarmDeviceHost.farmIdentity(HUB, "legacy-tok").pipe(
          Effect.provide(
            baseLayer((_request, url) => {
              if (url.pathname === "/v1/whoami") {
                return Response.json({ error: "not found", code: "NOT_FOUND" }, { status: 404 });
              }
              if (url.pathname === "/v1/identity") {
                return Response.json({
                  name: "ci-bot",
                  role: "ci",
                  limits: {
                    max_concurrent_leases: 2,
                    default_lease_minutes: 15,
                    max_lease_minutes: 60,
                  },
                });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );
        expect(fallbackIdentity).toEqual({
          hubUrl: HUB,
          signedInAs: "ci-bot",
          role: "ci",
          authMethod: "token",
          limits: { defaultLeaseMinutes: 15, maxLeaseMinutes: 60, maxConcurrentLeases: 2 },
        });

        let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let activeLeaseId: string | null = null;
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
            baseLayer((request, url) => {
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
                return Response.json({
                  version: "0.4.0",
                  agents: [
                    {
                      id: "mac-studio",
                      hostname: "mac-studio.local",
                      capabilities: {
                        adb: false,
                        agent_device: true,
                        stream: true,
                        mjpeg: true,
                        screenshot: true,
                      },
                      drained: false,
                    },
                  ],
                  queue: 0,
                  victorialogs: null,
                } satisfies StatusView);
              }
              if (url.pathname === "/v1/devices") {
                return Response.json([
                  {
                    id: "ios-sim-1",
                    platform: "ios",
                    kind: "virtual",
                    driver: "ios-simulator",
                    serial: "UDID-SIM-1",
                    model: "iPhone 16 Pro",
                    name: "iPhone 16 Pro",
                    os_version: "18.2",
                    class: "phone",
                    state: "ready",
                    tags: [],
                    capabilities: {
                      adb: false,
                      agent_device: true,
                      stream: true,
                      mjpeg: true,
                      screenshot: true,
                    },
                    props: {},
                    agent: "mac-studio",
                    online: true,
                    disabled: false,
                    adb_port: null,
                    leased_by: activeLeaseId ? "alice@example.com" : null,
                    lease_id: activeLeaseId,
                    lease_expires_at: activeLeaseId ? 1_900_003_600 : null,
                    lease_created_at: activeLeaseId ? 1_900_000_000 : null,
                    lease_purpose: activeLeaseId ? "onicode" : null,
                  } satisfies DeviceView,
                ]);
              }
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                activeLeaseId = "lse_typed";
                return Response.json({
                  id: "lse_typed",
                  device_id: "ios-sim-1",
                  platform: "ios",
                  device_name: "iPhone 16 Pro",
                  principal: "alice@example.com",
                  purpose: "onicode",
                  created_at: 1_900_000_000,
                  expires_at: 1_900_003_600,
                  ended_at: null,
                  end_reason: null,
                  sticky_hit: false,
                  access: {
                    adb: null,
                    agent_device_url:
                      "http://farm.ts.example.dev:80/v1/leases/lse_typed/agent-device",
                    agent_device_token: "ad-tok-typed",
                    device_selector: "UDID-SIM-1",
                    stream_url: "http://farm.ts.example.dev:80/v1/leases/lse_typed/stream",
                    mjpeg_url: "http://farm.ts.example.dev:80/v1/leases/lse_typed/stream.mjpeg",
                    input_ws_url: "ws://farm.ts.example.dev:80/v1/leases/lse_typed/input",
                    screenshot_url: "http://farm.ts.example.dev:80/v1/leases/lse_typed/screenshot",
                  },
                } satisfies LeaseView);
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const list = yield* ready.devices.list;
        const leaseId = yield* ready.devices.boot(list.devices[0]!);
        expect(leaseId).toBe("lse_typed");

        const encoder = new TextEncoder();
        const changesBeforeAudit = changes;
        sseController!.enqueue(
          encoder.encode(
            `id: 1\nevent: audit_added\ndata: {"type":"audit_added","id":1,"action":"lease.created"}\n\n`,
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(changes).toBe(changesBeforeAudit);

        sseController!.enqueue(
          encoder.encode(
            `id: 2\nevent: device_changed\ndata: {"type":"device_changed","device_id":"ios-sim-1"}\n\n` +
              `event: lagged\ndata: {"skipped":3}\n\n`,
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(changes).toBe(changesBeforeAudit + 2);

        const changesBeforeRevoke = changes;
        sseController!.enqueue(
          encoder.encode(
            `id: 3\nevent: lease_changed\ndata: {"type":"lease_changed","lease_id":"lse_typed","device_id":"ios-sim-1","action":"expired"}\n\n`,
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
        expect(changes).toBe(changesBeforeRevoke + 1);

        sseController!.close();
        yield* host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "coalesces concurrent fleet fetches and reuses SSE-synced cache until invalidated or stale",
    () =>
      Effect.gen(function* () {
        let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let deviceFetches = 0;
        let statusFetches = 0;
        let releaseFirstFetch: () => void = () => {};
        let holdFirstFetch = true;

        const hostConfig = makeConfig();
        const host = yield* FarmDeviceHost.make(
          hostConfig,
          Effect.succeed(hostConfig),
          Effect.void,
        ).pipe(
          Effect.provide(
            baseLayer(async (_request, url) => {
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
                statusFetches++;
                return Response.json({ version: "0.4.0", queue: 0, agents: [] });
              }
              if (url.pathname === "/v1/devices") {
                deviceFetches++;
                if (holdFirstFetch) {
                  holdFirstFetch = false;
                  await new Promise<void>((resolve) => {
                    releaseFirstFetch = resolve;
                  });
                }
                return Response.json([
                  {
                    id: "ios-1",
                    platform: "ios",
                    kind: "virtual",
                    model: "iPhone 16 Pro",
                    name: "iPhone 16 Pro",
                    os_version: "18.2",
                    class: "phone",
                    state: "ready",
                    online: true,
                    disabled: false,
                  },
                ]);
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // 5 parallel callers share a single GET /v1/devices + GET /v1/status pair.
        const concurrent = yield* Effect.forkChild(
          Effect.all(
            [
              ready.devices.listDevices!(),
              ready.devices.listDevices!(),
              ready.devices.listDevices!(),
              host.platformAvailability("ios"),
              host.platformAvailability("android"),
            ],
            { concurrency: "unbounded" },
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        releaseFirstFetch();
        yield* Fiber.join(concurrent);
        expect(deviceFetches).toBe(1);
        expect(statusFetches).toBe(1);

        // Subsequent cache-aware list + platformAvailability hit the SSE-synced cache.
        yield* ready.devices.listDevices!();
        yield* host.platformAvailability("ios");
        expect(deviceFetches).toBe(1);

        // SSE invalidation forces the next listDevices() to refetch.
        sseController!.enqueue(
          new TextEncoder().encode(
            `id: 1\nevent: device_changed\ndata: {"type":"device_changed","device_id":"ios-1"}\n\n`,
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* ready.devices.listDevices!();
        expect(deviceFetches).toBe(2);

        // Cache expires after 30s even without SSE events.
        yield* TestClock.adjust(Duration.seconds(31));
        yield* ready.devices.listDevices!();
        expect(deviceFetches).toBe(3);

        sseController!.close();
        yield* host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "exposes catalog templates when enrolled devices are leased, forwards all farm lease params, and preserves pool-busy diagnostics",
    () =>
      Effect.gen(function* () {
        const leasePayloads: Array<Record<string, unknown>> = [];
        let leaseMode: "ok" | "busy" | "timeout" = "ok";

        const hostConfig = makeConfig({ maxLeaseMinutes: 120 });
        const host = yield* FarmDeviceHost.make(hostConfig, Effect.succeed(hostConfig)).pipe(
          Effect.provide(
            baseLayer((request, url) => {
              if (url.pathname === "/v1/status") {
                return Response.json({ version: "0.4.0", queue: 0, agents: [] });
              }
              if (url.pathname === "/v1/devices") {
                return Response.json([
                  {
                    id: "ios-busy-1",
                    platform: "ios",
                    kind: "real",
                    model: "iPhone 15",
                    name: "iPhone 15",
                    os_version: "18.1",
                    class: "phone",
                    state: "leased",
                    online: true,
                    disabled: false,
                    leased_by: "other@example.com",
                    lease_id: "lse_other",
                  },
                ]);
              }
              if (url.pathname === "/v1/catalog") {
                return Response.json({
                  templates: [
                    {
                      id: "sim-iphone16",
                      platform: "ios",
                      driver: "ios-simulator",
                      model: "iPhone 16 Pro",
                      class: "phone",
                      os_version: "18.2",
                      agents: ["mac-studio"],
                    },
                  ],
                });
              }
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                const body = JSON.parse(
                  new TextDecoder().decode(
                    request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
                  ),
                ) as Record<string, unknown>;
                leasePayloads.push(body);
                if (leaseMode === "busy") {
                  return Response.json(
                    {
                      error: "all iOS devices matching iPhone 16 Pro are leased",
                      code: "NONE_FREE",
                      hint: "pass wait to queue",
                    },
                    { status: 503 },
                  );
                }
                if (leaseMode === "timeout") {
                  return Response.json(
                    { error: "waited 60s in queue", code: "QUEUE_TIMEOUT" },
                    { status: 504 },
                  );
                }
                return Response.json({
                  id: "lse_sel_1",
                  device_id: "ios-sim-new",
                  platform: "ios",
                  device_name: "iPhone 16 Pro",
                  expires_at: 1_900_003_600,
                  access: {
                    agent_device_url: `${HUB}/v1/leases/lse_sel_1/agent-device`,
                    agent_device_token: "ad-sel-1",
                    stream_url: `${HUB}/v1/leases/lse_sel_1/stream`,
                    mjpeg_url: `${HUB}/v1/leases/lse_sel_1/stream.mjpeg`,
                    input_ws_url: `wss://farm.ts.example.dev/v1/leases/lse_sel_1/input`,
                    screenshot_url: `${HUB}/v1/leases/lse_sel_1/screenshot`,
                  },
                });
              }
              if (url.pathname.startsWith("/v1/leases/") && request.method === "DELETE") {
                return Response.json({ ok: true });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const listed = yield* ready.devices.list;
        // Catalog template is visible even though an enrolled iOS device is leased by someone else.
        expect(listed.devices.some((d) => d.id === "farm-tpl:sim-iphone16")).toBe(true);

        // Selector lease forwards every farm.* parameter cleanly.
        const leaseId = yield* ready.devices.boot(
          {
            id: `${FarmDeviceHost.FARM_SELECTOR_PREFIX}ios`,
            platform: "ios",
            name: "iPhone 16 Pro",
            version: "iOS 18.2",
            booted: false,
            physical: false,
          },
          {
            threadId: ThreadId.make("t-farm"),
            farm: {
              model: "iPhone 16 Pro",
              os: "18.2",
              minOs: "18",
              kind: "virtual",
              driver: "ios-simulator",
              wait: 60,
              minutes: 90,
              baseline: "clean-state",
              ephemeral: true,
              sticky: false,
              excludeDevices: ["ios-bad-1"],
              runId: "run-42",
              label: "nightly-ios",
            },
          },
        );
        expect(leaseId).toBe("lse_sel_1");
        expect(leasePayloads[0]).toMatchObject({
          platform: "ios",
          device: null,
          model: "iPhone 16 Pro",
          os: "18.2",
          min_os: 18,
          kind: "virtual",
          requires: ["ios-simulator"],
          wait: 60,
          minutes: 90,
          baseline: "clean-state",
          ephemeral: true,
          sticky: false,
          exclude_devices: ["ios-bad-1"],
          run_id: "run-42",
          label: "nightly-ios",
          agent_device: true,
        });

        // 503 NONE_FREE preserves structured code, message, and wait recovery hint.
        leaseMode = "busy";
        const busyErr = yield* ready.devices
          .boot({
            id: `${FarmDeviceHost.FARM_SELECTOR_PREFIX}ios`,
            platform: "ios",
            name: "iPhone 16 Pro",
            version: "iOS",
            booted: false,
            physical: false,
          })
          .pipe(Effect.flip);
        expect(busyErr._tag).toBe("DeviceBootError");
        if (busyErr._tag === "DeviceBootError") {
          expect(busyErr.reason).toBe("launch_failed");
          expect(busyErr.diagnostics).toContain("NONE_FREE");
          expect(busyErr.diagnostics).toContain("wait: 60");
          expect(FarmDeviceHost.classifyFarmLeaseFailure(busyErr)).toMatchObject({
            status: 503,
            code: "NONE_FREE",
            retryable: true,
          });
        }

        // 504 QUEUE_TIMEOUT maps DeviceBootError.reason to "timeout".
        leaseMode = "timeout";
        const timeoutErr = yield* ready.devices
          .boot({
            id: `${FarmDeviceHost.FARM_SELECTOR_PREFIX}ios`,
            platform: "ios",
            name: "iPhone 16 Pro",
            version: "iOS",
            booted: false,
            physical: false,
          })
          .pipe(Effect.flip);
        expect(timeoutErr._tag).toBe("DeviceBootError");
        if (timeoutErr._tag === "DeviceBootError") {
          expect(timeoutErr.reason).toBe("timeout");
          expect(timeoutErr.diagnostics).toContain("QUEUE_TIMEOUT");
        }

        yield* host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retries transient renewal failures with backoff and defers max-age release while lease is actively used",
    () =>
      Effect.gen(function* () {
        let renewCalls = 0;
        let renewSuccesses = 0;
        let releaseCalls = 0;

        const hostConfig = makeConfig({ maxLeaseMinutes: 5 });
        const host = yield* FarmDeviceHost.make(hostConfig, Effect.succeed(hostConfig)).pipe(
          Effect.provide(
            baseLayer((request, url) => {
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                return Response.json({
                  id: "lse_renew",
                  device_id: "ios-1",
                  platform: "ios",
                  device_name: "iPhone 16",
                  expires_at: 1_900_000_600,
                });
              }
              if (url.pathname === "/v1/leases/lse_renew/renew") {
                renewCalls++;
                // Fail the first 2 attempts with 503, then succeed on the 3rd attempt.
                if (renewCalls <= 2) {
                  return Response.json(
                    { error: "transient outage", code: "INTERNAL_ERROR" },
                    { status: 503 },
                  );
                }
                renewSuccesses++;
                return Response.json({
                  id: "lse_renew",
                  device_id: "ios-1",
                  platform: "ios",
                  expires_at: 1_900_001_500,
                });
              }
              if (url.pathname === "/v1/leases/lse_renew" && request.method === "DELETE") {
                releaseCalls++;
                return Response.json({ ok: true });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const leaseId = yield* ready.devices.boot({
          id: "ios-1",
          platform: "ios",
          name: "iPhone 16",
          version: "iOS 18",
          booted: false,
          physical: false,
        });

        // First renewal at 2m fails twice (503) and succeeds after 2s + 5s backoff.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* TestClock.adjust(Duration.seconds(2));
        yield* TestClock.adjust(Duration.seconds(5));
        expect(renewCalls).toBe(3);
        expect(renewSuccesses).toBe(1);

        // Touch the lease so it stays alive past the initial 5m maxLeaseMinutes cap.
        yield* ready.devices.touchLease!(leaseId);
        yield* TestClock.adjust(Duration.minutes(4));
        expect(releaseCalls).toBe(0);
        expect(
          yield* ready.upstream!(
            `/vendor/serve-sim/helper/${leaseId}/stream.avcc`,
            new URLSearchParams(),
          ),
        ).not.toBeNull();

        // Once idle past the active window, renewLoop releases the lease cleanly.
        yield* TestClock.adjust(Duration.minutes(15));
        expect(releaseCalls).toBe(1);

        yield* host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "honors smaller requested minutes, clamps oversized minutes to maxLeaseMinutes, ignores read-only endpoint lookups for activity, and enforces hardDeadlineMs",
    () =>
      Effect.gen(function* () {
        const leasePayloads: Array<Record<string, unknown>> = [];
        const releasedIds: Array<string> = [];
        let leaseCounter = 0;

        const runScenario = (maxLeaseMinutes: number) =>
          Effect.gen(function* () {
            const hostConfig = makeConfig({ maxLeaseMinutes, maxLeases: 4 });
            const host = yield* FarmDeviceHost.make(hostConfig, Effect.succeed(hostConfig)).pipe(
              Effect.provide(
                baseLayer((request, url) => {
                  if (url.pathname === "/v1/leases" && request.method === "POST") {
                    const body = JSON.parse(
                      new TextDecoder().decode(
                        request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
                      ),
                    ) as Record<string, unknown>;
                    leasePayloads.push(body);
                    const id = `lse_budget_${++leaseCounter}`;
                    return Response.json({
                      id,
                      device_id: String(body.device ?? "ios-1"),
                      platform: "ios",
                      device_name: "iPhone 16",
                      expires_at: 1_900_003_600,
                      access: {
                        agent_device_url: `${HUB}/v1/leases/${id}/agent-device`,
                        agent_device_token: `tok-${id}`,
                        stream_url: `${HUB}/v1/leases/${id}/stream`,
                        mjpeg_url: `${HUB}/v1/leases/${id}/stream.mjpeg`,
                        input_ws_url: `wss://farm.ts.example.dev/v1/leases/${id}/input`,
                        screenshot_url: `${HUB}/v1/leases/${id}/screenshot`,
                      },
                    });
                  }
                  if (url.pathname.endsWith("/renew")) {
                    return Response.json({
                      id: url.pathname.split("/")[3],
                      device_id: "ios-1",
                      platform: "ios",
                      expires_at: 1_900_007_200,
                    });
                  }
                  if (url.pathname.startsWith("/v1/leases/") && request.method === "DELETE") {
                    releasedIds.push(url.pathname.split("/")[3]!);
                    return Response.json({ ok: true });
                  }
                  return new Response("not found", { status: 404 });
                }),
              ),
            );
            const ready = yield* host.ensureReady(() => Effect.void);
            return { host, ready };
          });

        // 1. Smaller explicit minutes (5) is honored on a host with maxLeaseMinutes: 60,
        // and read-only agentEndpoint / upstream lookups do not count as activity.
        const small = yield* runScenario(60);
        const shortLease = yield* small.ready.devices.boot(
          {
            id: "ios-short",
            platform: "ios",
            name: "iPhone 16",
            version: "iOS 18",
            booted: false,
            physical: false,
          },
          { threadId: ThreadId.make("t-short"), farm: { minutes: 5 } },
        );
        expect(leasePayloads.at(-1)?.minutes).toBe(5);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* small.ready.devices.agentEndpoint!(shortLease);
        yield* small.ready.upstream!(
          `/vendor/serve-sim/helper/${shortLease}/stream.avcc`,
          new URLSearchParams(),
        );
        yield* TestClock.adjust(Duration.minutes(3));
        expect(releasedIds).not.toContain(shortLease);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(releasedIds).toContain(shortLease);
        yield* small.host.stop;

        // 2. Oversized requested minutes (10_000) is clamped to maxLeaseMinutes (10),
        // and active touchLease extensions still stop at hardDeadlineMs (20m).
        const capped = yield* runScenario(10);
        const idleHugeLease = yield* capped.ready.devices.boot(
          {
            id: "ios-huge",
            platform: "ios",
            name: "iPhone 16",
            version: "iOS 18",
            booted: false,
            physical: false,
          },
          { threadId: ThreadId.make("t-huge"), farm: { minutes: 10_000 } },
        );
        expect(leasePayloads.at(-1)?.minutes).toBe(10);
        const activeLease = yield* capped.ready.devices.boot(
          {
            id: "ios-active",
            platform: "ios",
            name: "iPhone 16",
            version: "iOS 18",
            booted: false,
            physical: false,
          },
          { threadId: ThreadId.make("t-active") },
        );
        expect(leasePayloads.at(-1)?.minutes).toBe(10);

        for (let step = 0; step < 5; step++) {
          yield* TestClock.adjust(Duration.minutes(2));
          yield* capped.ready.devices.touchLease!(activeLease);
        }
        expect(releasedIds).toContain(idleHugeLease);
        expect(releasedIds).not.toContain(activeLease);

        for (let step = 0; step < 4; step++) {
          yield* TestClock.adjust(Duration.minutes(2));
          yield* capped.ready.devices.touchLease!(activeLease);
        }
        expect(releasedIds).not.toContain(activeLease);

        yield* TestClock.adjust(Duration.minutes(2));
        expect(releasedIds).toContain(activeLease);

        yield* capped.host.stop;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "routes Farm actions, detail, HTTP logs, and artifact upload installApp through lease endpoints",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "oni-farm-install-" });
        const apkPath = path.join(tmp, "app.apk");
        yield* fs.writeFileString(apkPath, "fake-apk-binary");

        const rpcCalls: Array<Record<string, unknown>> = [];
        const logQueries: Array<string> = [];
        let putBytes = 0;
        let finalizedId: string | undefined;

        const hostConfig = makeConfig();
        const host = yield* FarmDeviceHost.make(hostConfig, Effect.succeed(hostConfig)).pipe(
          Effect.provide(
            baseLayer((request, url) => {
              if (url.pathname === "/v1/leases" && request.method === "POST") {
                return Response.json({
                  id: "lse_ops",
                  device_id: "android-1",
                  platform: "android",
                  device_name: "Pixel 9",
                  expires_at: 1_900_003_600,
                  access: {
                    agent_device_url: `${HUB}/v1/leases/lse_ops/agent-device`,
                    agent_device_token: "ad-tok-ops",
                    stream_url: `${HUB}/v1/leases/lse_ops/stream`,
                    mjpeg_url: `${HUB}/v1/leases/lse_ops/stream.mjpeg`,
                    input_ws_url: `wss://farm.ts.example.dev/v1/leases/lse_ops/input`,
                    screenshot_url: `${HUB}/v1/leases/lse_ops/screenshot`,
                  },
                });
              }
              if (url.pathname === "/v1/leases/lse_ops/logs") {
                logQueries.push(url.search);
                return new Response("line-1\nline-2", { status: 200 });
              }
              if (url.pathname === "/v1/leases/lse_ops/agent-device/upload/preflight") {
                return Response.json({
                  ok: true,
                  uploadId: "up-99",
                  upload: {
                    url: `${HUB}/v1/leases/lse_ops/agent-device/upload/direct/up-99`,
                    headers: {},
                  },
                });
              }
              if (
                url.pathname === "/v1/leases/lse_ops/agent-device/upload/direct/up-99" &&
                request.method === "PUT"
              ) {
                putBytes = request.body._tag === "Uint8Array" ? request.body.body.byteLength : 0;
                return new Response("", { status: 200 });
              }
              if (url.pathname === "/v1/leases/lse_ops/agent-device/upload/finalize") {
                const body = JSON.parse(
                  new TextDecoder().decode(
                    request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
                  ),
                ) as { uploadId?: string };
                finalizedId = body.uploadId;
                return Response.json({ ok: true, uploadId: body.uploadId });
              }
              if (url.pathname === "/v1/leases/lse_ops/agent-device/rpc") {
                const body = JSON.parse(
                  new TextDecoder().decode(
                    request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
                  ),
                ) as { params: Record<string, unknown> };
                rpcCalls.push(body.params);
                if (body.params.command === "appstate") {
                  return Response.json({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      ok: true,
                      data: { platform: "android", package: "com.acme.app", activity: ".Main" },
                    },
                  });
                }
                if (
                  body.params.command === "settings" &&
                  Array.isArray(body.params.positionals) &&
                  body.params.positionals.length === 1
                ) {
                  return Response.json({
                    jsonrpc: "2.0",
                    id: 1,
                    result: { ok: true, data: { category: "large" } },
                  });
                }
                if (body.params.command === "install") {
                  return Response.json({
                    jsonrpc: "2.0",
                    id: 1,
                    result: { ok: true, data: { packageName: "com.acme.app" } },
                  });
                }
                return Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } });
              }
              if (url.pathname.startsWith("/v1/leases/") && request.method === "DELETE") {
                return Response.json({ ok: true });
              }
              return new Response("not found", { status: 404 });
            }),
          ),
        );

        const ready = yield* host.ensureReady(() => Effect.void);
        const leaseId = yield* ready.devices.boot({
          id: "android-1",
          platform: "android",
          name: "Pixel 9",
          version: "Android 15",
          booted: false,
          physical: false,
          farm: { agentDevice: true },
        });
        const leasedDevice = {
          id: leaseId,
          platform: "android" as const,
          name: "Pixel 9",
          version: "Android 15",
          booted: true,
          physical: false,
        };

        // Portable action routes through agent-device RPC; host-only action returns DeviceActionUnavailableError.
        yield* ready.devices.action!(leasedDevice, {
          type: "setAppearance",
          deviceId: leaseId,
          value: "dark",
        });
        const unavailableErr = yield* ready.devices.action!(leasedDevice, {
          type: "setLiquidGlass",
          deviceId: leaseId,
          value: "tinted",
        }).pipe(Effect.flip);
        expect(unavailableErr._tag).toBe("DeviceActionUnavailableError");

        // Detail merges applied settings + agent-device appstate + text-size without failing.
        const det = yield* ready.devices.detail!(leasedDevice);
        expect(det.settings).toMatchObject({ appearance: "dark", textSize: "default" });
        expect(det.foregroundApp).toEqual({ id: "com.acme.app" });

        // Logs route through GET /v1/leases/:id/logs.
        const logs = yield* ready.devices.logs!(leasedDevice, { lines: 50, filter: "crash" });
        expect(logs).toBe("line-1\nline-2");
        expect(logQueries[0]).toContain("lines=50");
        expect(logQueries[0]).toContain("filter=crash");

        // installApp uploads via preflight + direct PUT + finalize, then calls install RPC.
        const installed = yield* ready.devices.installApp!(leasedDevice, { path: apkPath });
        expect(putBytes).toBe("fake-apk-binary".length);
        expect(finalizedId).toBe("up-99");
        expect(installed).toEqual({ appId: "com.acme.app" });
        expect(rpcCalls.at(-1)).toMatchObject({
          command: "install",
          positionals: ["app.apk"],
          meta: { uploadedArtifactId: "up-99" },
        });

        yield* host.stop;
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  );
});
