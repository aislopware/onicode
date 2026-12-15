import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@onicode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { type DeviceInfo, NO_CAPABILITIES } from "@onicode/devicefarm-contracts/domain";
import {
  CLOSE_STREAM_OPEN_FAILED,
  decodeVideoFrame,
  LenPrefixDecoder,
  VideoTag,
} from "@onicode/devicefarm-contracts/serveSim";

import * as ByteChannel from "../../src/adb/ByteChannel.ts";
import * as Agent from "../../src/agent/Agent.ts";
import * as AgentConfig from "../../src/agent/AgentConfig.ts";
import * as AgentDeviceProcess from "../../src/agent/AgentDeviceProcess.ts";
import * as CommandRunner from "../../src/agent/CommandRunner.ts";
import * as FrameSource from "../../src/agent/FrameSource.ts";
import * as LeaseManager from "../../src/agent/LeaseManager.ts";
import * as StreamServer from "../../src/agent/StreamServer.ts";
import { type Driver, driverError } from "../../src/agent/drivers/Driver.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const sampleDevice = (id: string): DeviceInfo => ({
  id,
  platform: "android",
  kind: "real",
  driver: "android-usb",
  serial: id,
  model: "Pixel 9",
  name: "Pixel 9",
  os_version: "15",
  class: "phone",
  state: "ready",
  tags: [],
  capabilities: NO_CAPABILITIES,
  props: {},
});

const nextBinary = (socket: StreamServer.StreamSocket) =>
  Effect.gen(function* () {
    for (;;) {
      const msg = yield* Queue.take(socket.incoming).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
      );
      if (msg === undefined) return undefined;
      if (msg._tag === "Binary") return msg.data;
    }
  });

describe("FrameDeduper", () => {
  it("suppresses byte-identical frames until the 5s keepalive and immediately emits changes", () => {
    const deduper = new FrameSource.FrameDeduper(FrameSource.STREAM_KEEPALIVE_INTERVAL_MS);
    const frameA = utf8("frame-A");
    const frameB = utf8("frame-B");

    expect(deduper.shouldSend(frameA, 0)).toBe(true);
    expect(deduper.shouldSend(frameA, 200)).toBe(false);
    expect(deduper.shouldSend(frameA, 4_000)).toBe(false);
    expect(deduper.shouldSend(frameA, 5_000)).toBe(true);
    expect(deduper.shouldSend(frameA, 6_000)).toBe(false);
    expect(deduper.shouldSend(frameB, 6_000)).toBe(true);
    expect(deduper.shouldSend(frameB, 10_000)).toBe(false);
    expect(deduper.shouldSend(frameB, 11_000)).toBe(true);
  });
});

describe("FrameSource (F1 shared capture loop)", () => {
  it.effect(
    "shares one 200ms capture loop across multiple subscribers and stops when all leave",
    () =>
      Effect.gen(function* () {
        let captures = 0;
        const source = yield* FrameSource.make({
          capture: () =>
            Effect.sync(() => {
              captures += 1;
              return utf8(`frame-${captures}`);
            }),
        });

        const scope1 = yield* Scope.make();
        const sub1 = yield* source.subscribe("dev-1", "live").pipe(Scope.provide(scope1));
        const first = yield* PubSub.take(sub1);
        expect(text(first)).toBe("frame-1");
        expect(captures).toBe(1);

        // Attach a second subscriber for the same (device, format): must share the single loop.
        const scope2 = yield* Scope.make();
        const sub2 = yield* source.subscribe("dev-1", "live").pipe(Scope.provide(scope2));

        const take1 = yield* PubSub.take(sub1).pipe(Effect.forkScoped);
        const take2 = yield* PubSub.take(sub2).pipe(Effect.forkScoped);
        yield* TestClock.adjust("200 millis");
        expect(text(yield* Fiber.join(take1))).toBe("frame-2");
        expect(text(yield* Fiber.join(take2))).toBe("frame-2");
        expect(captures).toBe(2);

        // Closing first subscriber keeps loop alive for second subscriber.
        yield* Scope.close(scope1, Exit.void);
        const take2Next = yield* PubSub.take(sub2).pipe(Effect.forkScoped);
        yield* TestClock.adjust("200 millis");
        expect(text(yield* Fiber.join(take2Next))).toBe("frame-3");
        expect(captures).toBe(3);

        // Closing last subscriber immediately tears down the capture loop.
        yield* Scope.close(scope2, Exit.void);
        yield* TestClock.adjust("1 second");
        expect(captures).toBe(3);
      }),
  );

  it.effect(
    "interrupts an in-flight slow capture immediately when the last subscriber closes",
    () =>
      Effect.gen(function* () {
        const captureStarted = yield* Deferred.make<void>();
        const captureInterrupted = yield* Deferred.make<void>();

        const source = yield* FrameSource.make({
          capture: () =>
            Deferred.succeed(captureStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(captureInterrupted, undefined)),
            ),
        });

        const [server, client] = yield* StreamServer.makeMemorySocketPair();
        const viewerFiber = yield* Effect.gen(function* () {
          const sub = yield* source.subscribe("dev-slow", "live");
          yield* StreamServer.serveVideo(server, sub);
        }).pipe(Effect.scoped, Effect.forkScoped);

        yield* Deferred.await(captureStarted);
        yield* client.close();
        yield* Fiber.join(viewerFiber);
        yield* Deferred.await(captureInterrupted);
      }),
  );

  it.effect("returns fresh cached frames while age < 200ms and clears cache on unsubscribe", () =>
    Effect.gen(function* () {
      const pngFrame = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4);
      let captures = 0;
      const source = yield* FrameSource.make({
        interval: Duration.seconds(1),
        capture: () =>
          Effect.sync(() => {
            captures += 1;
            return pngFrame;
          }),
      });

      expect(yield* source.freshFrame("dev-cache", "live")).toBeUndefined();

      const scope = yield* Scope.make();
      const sub = yield* source.subscribe("dev-cache", "live").pipe(Scope.provide(scope));
      yield* PubSub.take(sub);
      expect(captures).toBe(1);

      // Fresh at 0ms and 199ms (< 200ms).
      expect(yield* source.freshFrame("dev-cache", "live")).toEqual(pngFrame);
      yield* TestClock.adjust("199 millis");
      expect(yield* source.freshFrame("dev-cache", "live")).toEqual(pngFrame);

      // Stale at 200ms.
      yield* TestClock.adjust("1 millis");
      expect(yield* source.freshFrame("dev-cache", "live")).toBeUndefined();

      // Next capture refreshes the cache, and closing the last subscriber clears it immediately.
      yield* TestClock.adjust("800 millis");
      expect(captures).toBe(2);
      expect(yield* source.freshFrame("dev-cache", "live")).toEqual(pngFrame);

      yield* Scope.close(scope, Exit.void);
      expect(yield* source.freshFrame("dev-cache", "live")).toBeUndefined();
    }),
  );
});

describe("StreamServer framing", () => {
  it.effect("serveVideo and serveMjpeg deduplicate identical frames and emit 5s keepalives", () =>
    Effect.gen(function* () {
      let tick = 0;
      const source = yield* FrameSource.make({
        capture: () =>
          Effect.sync(() => {
            tick += 1;
            return tick <= 6 ? utf8("FRAME_A") : utf8("FRAME_B");
          }),
      });

      const [srvVideo, cliVideo] = yield* StreamServer.makeMemorySocketPair();
      const videoFiber = yield* Effect.gen(function* () {
        const sub = yield* source.subscribe("dev-v", "live");
        yield* StreamServer.serveVideo(srvVideo, sub);
      }).pipe(Effect.scoped, Effect.forkScoped);

      const f1 = yield* nextBinary(cliVideo);
      const d1 = decodeVideoFrame(f1!);
      expect(d1?.tag).toBe(VideoTag.seedImage);
      expect(text(d1!.payload)).toBe("FRAME_A");

      const f2Fiber = yield* nextBinary(cliVideo).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1200 millis");
      const f2 = yield* Fiber.join(f2Fiber);
      expect(text(decodeVideoFrame(f2!)!.payload)).toBe("FRAME_B");

      const f3Fiber = yield* nextBinary(cliVideo).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5200 millis");
      const f3 = yield* Fiber.join(f3Fiber);
      expect(text(decodeVideoFrame(f3!)!.payload)).toBe("FRAME_B");

      yield* cliVideo.close();
      yield* Fiber.join(videoFiber);

      // MJPEG stream emits length-prefixed payloads with the same dedup + 5s keepalive.
      let mTick = 0;
      const mSource = yield* FrameSource.make({
        capture: () =>
          Effect.sync(() => {
            mTick += 1;
            return mTick <= 4 ? utf8("MJPEG_1") : utf8("MJPEG_2");
          }),
      });
      const [srvMjpeg, cliMjpeg] = yield* StreamServer.makeMemorySocketPair();
      const mjpegFiber = yield* Effect.gen(function* () {
        const sub = yield* mSource.subscribe("dev-m", "live");
        yield* StreamServer.serveMjpeg(srvMjpeg, sub);
      }).pipe(Effect.scoped, Effect.forkScoped);

      const decoder = new LenPrefixDecoder();
      const m1 = decoder.push((yield* nextBinary(cliMjpeg))!);
      expect(text(m1[0]!)).toBe("MJPEG_1");

      const m2Fiber = yield* nextBinary(cliMjpeg).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1000 millis");
      expect(text(decoder.push((yield* Fiber.join(m2Fiber))!)[0]!)).toBe("MJPEG_2");

      const m3Fiber = yield* nextBinary(cliMjpeg).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5200 millis");
      expect(text(decoder.push((yield* Fiber.join(m3Fiber))!)[0]!)).toBe("MJPEG_2");

      yield* cliMjpeg.close();
      yield* Fiber.join(mjpegFiber);
    }),
  );

  it.effect(
    "chunks screenshots at 1 MiB and logs at 64 KiB, closing 1011 with <=120B reason on error",
    () =>
      Effect.gen(function* () {
        const [srvShot, cliShot] = yield* StreamServer.makeMemorySocketPair();
        const bigShot = new Uint8Array(StreamServer.SCREENSHOT_CHUNK_BYTES + 123).fill(0x5a);
        yield* StreamServer.serveScreenshot(srvShot, bigShot);
        const c1 = yield* nextBinary(cliShot);
        const c2 = yield* nextBinary(cliShot);
        const c3 = yield* nextBinary(cliShot);
        expect(c1?.length).toBe(StreamServer.SCREENSHOT_CHUNK_BYTES);
        expect(c2?.length).toBe(123);
        expect(c3).toBeUndefined();

        const [srvLogs, cliLogs] = yield* StreamServer.makeMemorySocketPair();
        const bigLogs = "a".repeat(StreamServer.LOGS_CHUNK_BYTES + 42);
        yield* StreamServer.serveLogs(srvLogs, Effect.succeed(bigLogs));
        const l1 = yield* nextBinary(cliLogs);
        const l2 = yield* nextBinary(cliLogs);
        expect(l1?.length).toBe(StreamServer.LOGS_CHUNK_BYTES);
        expect(l2?.length).toBe(42);

        // Multi-byte UTF-8 error reason truncates cleanly to <=120 bytes and closes with 1011.
        const [srvErr, cliErr] = yield* StreamServer.makeMemorySocketPair();
        const longEmojiError = "🔥".repeat(50);
        const failed = yield* Effect.result(
          StreamServer.serveLogs(
            srvErr,
            Effect.fail(driverError("android-usb", "logs", undefined, longEmojiError)),
          ),
        );
        expect(failed._tag).toBe("Failure");
        const close = cliErr.closeInfo();
        expect(close?.code).toBe(CLOSE_STREAM_OPEN_FAILED);
        const reasonBytes = utf8(close?.reason ?? "");
        expect(reasonBytes.length).toBeLessThanOrEqual(StreamServer.MAX_CLOSE_REASON_BYTES);
        expect(reasonBytes.length % 4).toBe(0);
      }),
  );
});

describe("LeaseManager and Agent backoff (F11 fixes)", () => {
  it.effect(
    "serializes LeaseStart and LeaseEnd per device while running different devices concurrently",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const gateA = yield* Deferred.make<void>();
        const startAEntered = yield* Deferred.make<void>();
        const startBEntered = yield* Deferred.make<void>();

        const fakeDriver: Driver = {
          kinds: ["android-usb"],
          scan: Effect.succeed({ devices: [], catalog: [] }),
          prepare: (device) =>
            Effect.gen(function* () {
              events.push(`prepare-start:${device.id}`);
              if (device.id === "dev-a") {
                yield* Deferred.succeed(startAEntered, undefined);
                yield* Deferred.await(gateA);
              } else {
                yield* Deferred.succeed(startBEntered, undefined);
              }
              events.push(`prepare-end:${device.id}`);
            }),
          release: (device) =>
            Effect.sync(() => {
              events.push(`release:${device.id}`);
            }),
          screenshot: () => Effect.succeed(new Uint8Array(0)),
          liveFrame: () => Effect.succeed(new Uint8Array(0)),
          logs: () => Effect.succeed(""),
        };

        const devices = new Map<string, DeviceInfo>([
          ["dev-a", sampleDevice("dev-a")],
          ["dev-b", sampleDevice("dev-b")],
        ]);
        const manager = LeaseManager.make({
          resolveDevice: (id) => Effect.sync(() => devices.get(id)),
          driverFor: () => fakeDriver,
          agentDevice: undefined,
        });

        const opts = { agent_device: false, except: [], ephemeral: false };
        const startA = yield* manager
          .start({ leaseId: "l-a", deviceId: "dev-a", holder: "alice", options: opts })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startAEntered);

        // Concurrent LeaseEnd for dev-a must wait until LeaseStart for dev-a finishes.
        const endA = yield* manager
          .end({ leaseId: "l-a", deviceId: "dev-a", reason: "released", stop: false })
          .pipe(Effect.forkScoped);

        // LeaseStart for dev-b runs without waiting on dev-a's lock.
        const startB = yield* manager
          .start({ leaseId: "l-b", deviceId: "dev-b", holder: "bob", options: opts })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startBEntered);
        expect((yield* Fiber.join(startB)).ok).toBe(true);
        expect(events).not.toContain("release:dev-a");

        // Unblock dev-a prepare -> prepare-end completes before release runs.
        yield* Deferred.succeed(gateA, undefined);
        expect((yield* Fiber.join(startA)).ok).toBe(true);
        yield* Fiber.join(endA);

        const startEndIdx = events.indexOf("prepare-end:dev-a");
        const releaseIdx = events.indexOf("release:dev-a");
        expect(startEndIdx).toBeGreaterThanOrEqual(0);
        expect(releaseIdx).toBeGreaterThan(startEndIdx);
      }),
  );

  it("resets reconnect backoff after >60s healthy sessions and computes inventoryDue", () => {
    expect(Agent.nextBackoffSeconds(1)).toBe(2);
    expect(Agent.nextBackoffSeconds(16)).toBe(30);
    expect(Agent.nextBackoffSeconds(30)).toBe(30);

    expect(Agent.sessionBackoffSeconds(16, 10_000, false)).toBe(30);
    expect(Agent.sessionBackoffSeconds(30, 60_000, false)).toBe(30);
    expect(Agent.sessionBackoffSeconds(30, 60_001, false)).toBe(1);
    expect(Agent.sessionBackoffSeconds(30, 100, true)).toBe(1);

    expect(Agent.inventoryDue(false, undefined, 1000)).toBe(true);
    expect(Agent.inventoryDue(true, 1000, 1000)).toBe(true);
    expect(Agent.inventoryDue(false, 1000, 61_000)).toBe(false);
    expect(Agent.inventoryDue(false, 1000, 61_001)).toBe(true);
    expect(Agent.buildHubWsUrl("https://hub.example/", "/agent/connect")).toBe(
      "wss://hub.example/agent/connect",
    );
  });

  it.effect(
    "pumpSocketAndChannel stays open across multiple keep-alive exchanges and closes on idle timeout",
    () =>
      Effect.gen(function* () {
        const [srv, cli] = yield* StreamServer.makeMemorySocketPair();
        const toChannel = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const fromChannel = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        let channelEnded = false;

        const channel = ByteChannel.make({
          pull: Queue.take(fromChannel).pipe(
            Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
          ),
          write: (bytes) => Queue.offer(toChannel, bytes).pipe(Effect.asVoid),
          end: Effect.sync(() => {
            channelEnded = true;
            Queue.endUnsafe(toChannel);
            Queue.endUnsafe(fromChannel);
          }),
        });

        const pumpFiber = yield* StreamServer.pumpSocketAndChannel(srv, channel, {
          idleTimeout: Duration.seconds(5),
        }).pipe(Effect.forkScoped);

        // Exchange 1
        yield* cli.sendBinary(utf8("GET /one HTTP/1.1\r\n\r\n"));
        expect(text(yield* Queue.take(toChannel))).toBe("GET /one HTTP/1.1\r\n\r\n");
        yield* Queue.offer(fromChannel, utf8("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n1"));
        expect(text((yield* nextBinary(cli))!)).toBe(
          "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n1",
        );

        // Advance 4s (< 5s idle timeout) then do Exchange 2 — activity resets the idle timer.
        yield* TestClock.adjust("4 seconds");
        yield* cli.sendBinary(utf8("GET /two HTTP/1.1\r\n\r\n"));
        expect(text(yield* Queue.take(toChannel))).toBe("GET /two HTTP/1.1\r\n\r\n");
        yield* Queue.offer(fromChannel, utf8("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n2"));
        expect(text((yield* nextBinary(cli))!)).toBe(
          "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n2",
        );

        // Another 4s idle is still alive; crossing 5s idle closes both ends cleanly.
        yield* TestClock.adjust("4 seconds");
        expect(channelEnded).toBe(false);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(pumpFiber);
        expect(channelEnded).toBe(true);
        expect(cli.closeInfo()?.code).toBe(1000);
      }),
  );
});

describe("AgentDeviceProcess health backoff and vphone env isolation", () => {
  it("computes exponential health poll backoff 50 -> 100 -> 200 -> 400 -> 800 -> 1000ms", () => {
    const delays: Array<number> = [];
    let delay = AgentDeviceProcess.HEALTH_POLL_INITIAL_MS;
    for (let i = 0; i < 7; i += 1) {
      delays.push(delay);
      delay = AgentDeviceProcess.nextHealthPollDelayMs(delay);
    }
    expect(delays).toEqual([50, 100, 200, 400, 800, 1_000, 1_000]);
    expect(AgentDeviceProcess.HEALTH_POLL_MAX_MS).toBe(1_000);
  });

  it("isolates vphone signing env and derived path while preserving ios-physical Team signing", () => {
    const config = {
      state_root: "/var/lib/farm/agent-device",
      env: {
        AGENT_DEVICE_IOS_TEAM_ID: "TEAM12345",
        AGENT_DEVICE_IOS_PROVISIONING_PROFILE: "profile-uuid",
        AGENT_DEVICE_IOS_SIGNING_IDENTITY: "Apple Development: Team",
        AGENT_DEVICE_IOS_BUNDLE_ID: "com.jmango.agentdevice.runner",
        SHARED_VAR: "keep-me",
      },
      virtual_env: {
        VPHONE_ONLY: "1",
      },
    };
    const pathApi = {
      join: (...parts: ReadonlyArray<string>) => parts.join("/"),
      dirname: (p: string) => p.slice(0, p.lastIndexOf("/")),
    };

    const vphoneEnv = AgentDeviceProcess.buildProxyEnv({
      config,
      hostEnv: { HOME: "/Users/farm", USER: "farm" },
      pathEnv: "/opt/vphone-shims:/usr/bin",
      device: { driver: "vphone" },
      stateDir: "/var/lib/farm/agent-device/ios-vphone-1",
      pathApi,
    });
    expect(vphoneEnv.AGENT_DEVICE_IOS_TEAM_ID).toBeUndefined();
    expect(vphoneEnv.AGENT_DEVICE_IOS_PROVISIONING_PROFILE).toBeUndefined();
    expect(vphoneEnv.AGENT_DEVICE_IOS_SIGNING_IDENTITY).toBeUndefined();
    expect(vphoneEnv.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH).toBe(
      "/var/lib/farm/agent-device/apple-runner-vphone",
    );
    expect(vphoneEnv.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.jmango.agentdevice.runner.vphone");
    expect(vphoneEnv.SHARED_VAR).toBe("keep-me");
    expect(vphoneEnv.VPHONE_ONLY).toBe("1");

    const alreadySuffixedEnv = AgentDeviceProcess.buildProxyEnv({
      config: {
        ...config,
        env: { ...config.env, AGENT_DEVICE_IOS_BUNDLE_ID: "com.jmango.runner.vphone" },
      },
      hostEnv: { HOME: "/Users/farm", USER: "farm" },
      pathEnv: "/opt/vphone-shims:/usr/bin",
      device: { driver: "vphone" },
      pathApi,
    });
    expect(alreadySuffixedEnv.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.jmango.runner.vphone");

    const vphoneOverrideEnv = AgentDeviceProcess.buildProxyEnv({
      config: {
        ...config,
        virtual_env: {
          AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: "/custom/vphone-derived",
          AGENT_DEVICE_IOS_BUNDLE_ID: "com.custom.vphone.runner",
        },
      },
      hostEnv: { HOME: "/Users/farm", USER: "farm" },
      pathEnv: "/opt/vphone-shims:/usr/bin",
      device: { driver: "vphone" },
      pathApi,
    });
    expect(vphoneOverrideEnv.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH).toBe("/custom/vphone-derived");
    expect(vphoneOverrideEnv.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.custom.vphone.runner");

    const physicalEnv = AgentDeviceProcess.buildProxyEnv({
      config,
      hostEnv: { HOME: "/Users/farm", USER: "farm" },
      pathEnv: "/usr/bin",
      device: { driver: "ios-physical" },
      stateDir: "/var/lib/farm/agent-device/ios-phys-1",
      pathApi,
    });
    expect(physicalEnv.AGENT_DEVICE_IOS_TEAM_ID).toBe("TEAM12345");
    expect(physicalEnv.AGENT_DEVICE_IOS_PROVISIONING_PROFILE).toBe("profile-uuid");
    expect(physicalEnv.AGENT_DEVICE_IOS_SIGNING_IDENTITY).toBe("Apple Development: Team");
    expect(physicalEnv.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.jmango.agentdevice.runner");
    expect(physicalEnv.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH).toBeUndefined();
    expect(physicalEnv.VPHONE_ONLY).toBeUndefined();

    const envWithLocale = AgentDeviceProcess.buildProxyEnv({
      config: { ...config, env: { ...config.env, LANG: "C.UTF-8" } },
      hostEnv: {
        HOME: "/Users/farm",
        USER: "farm",
        TMPDIR: "/var/folders/private/T/",
        LANG: "en_US.UTF-8",
      },
      pathEnv: "/usr/bin",
      device: { driver: "ios-physical" },
      pathApi,
    });
    expect(envWithLocale.TMPDIR).toBe("/var/folders/private/T/");
    expect(envWithLocale.LANG).toBe("C.UTF-8");

    const envEmptyHostLocale = AgentDeviceProcess.buildProxyEnv({
      config,
      hostEnv: { HOME: "/Users/farm", USER: "farm", TMPDIR: "", LANG: "" },
      pathEnv: "/usr/bin",
      device: { driver: "ios-physical" },
      pathApi,
    });
    expect(envEmptyHostLocale.TMPDIR).toBeUndefined();
    expect(envEmptyHostLocale.LANG).toBeUndefined();

    const vphoneLocaleOverride = AgentDeviceProcess.buildProxyEnv({
      config: {
        ...config,
        virtual_env: { ...config.virtual_env, TMPDIR: "/vphone/tmp", LANG: "en_US.UTF-8" },
      },
      hostEnv: { HOME: "/Users/farm", USER: "farm", TMPDIR: "/host/tmp", LANG: "C" },
      pathEnv: "/usr/bin",
      device: { driver: "vphone" },
      pathApi,
    });
    expect(vphoneLocaleOverride.TMPDIR).toBe("/vphone/tmp");
    expect(vphoneLocaleOverride.LANG).toBe("en_US.UTF-8");
  });

  it.effect(
    "AgentDeviceProcess.start polls /health with fast backoff and passes isolated vphone env",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-ad-proc-" });
        const stateRoot = path.join(tmp, "state");
        const logDir = path.join(tmp, "logs");

        const decoded = yield* AgentConfig.decodeToml(`
hub = "ws://127.0.0.1:8780"
id = "mac-test"
token = "tok"

[agent_device]
bin = "/usr/local/bin/agent-device"
path = "/usr/bin"
virtual_path_prefix = "/opt/vphone-shims"
state_root = ${JSON.stringify(stateRoot)}
log_dir = ${JSON.stringify(logDir)}
port_base = 49100

[agent_device.env]
AGENT_DEVICE_IOS_TEAM_ID = "TEAM999"
AGENT_DEVICE_IOS_PROVISIONING_PROFILE = "prov-1"
AGENT_DEVICE_IOS_SIGNING_IDENTITY = "Apple Dev"
AGENT_DEVICE_IOS_BUNDLE_ID = "com.example.runner"

[agent_device.virtual_env]
VPHONE_FLAG = "enabled"
`);
        const fake = CommandRunner.makeFake();
        fake.onMatch(
          () => true,
          () => CommandRunner.ok(),
        );

        let healthAttempts = 0;
        const attemptSignals = yield* Queue.unbounded<number>();
        const fakeHttp = HttpClient.make((request) =>
          Effect.gen(function* () {
            healthAttempts += 1;
            const n = healthAttempts;
            yield* Queue.offer(attemptSignals, n);
            return HttpClientResponse.fromWeb(
              request,
              new Response(n >= 3 ? '{"ok":true}' : "booting", {
                status: n >= 3 ? 200 : 503,
              }),
            );
          }),
        );

        const manager = yield* AgentDeviceProcess.make(decoded.agent_device!).pipe(
          Effect.provide(
            Layer.mergeAll(
              fake.layer,
              Layer.succeed(HttpClient.HttpClient, fakeHttp),
              Layer.succeed(HostProcess.Environment, { HOME: tmp, USER: "tester" }),
            ),
          ),
        );

        const vphoneDevice: DeviceInfo = {
          ...sampleDevice("ios-vphone-vm1"),
          platform: "ios",
          kind: "virtual",
          driver: "vphone",
        };
        const startFiber = yield* manager.start("lease-vp", vphoneDevice).pipe(Effect.forkScoped);

        // Attempt 1 (0ms) -> 503, sleep 50ms -> Attempt 2 (50ms) -> 503, sleep 100ms -> Attempt 3 (150ms) -> 200.
        expect(yield* Queue.take(attemptSignals)).toBe(1);
        yield* TestClock.adjust("50 millis");
        expect(yield* Queue.take(attemptSignals)).toBe(2);
        yield* TestClock.adjust("100 millis");
        expect(yield* Queue.take(attemptSignals)).toBe(3);
        const token = yield* Fiber.join(startFiber);
        expect(token.length).toBeGreaterThan(0);
        expect(healthAttempts).toBe(3);

        const vphoneSpawn = fake.detached()[0]!;
        expect(vphoneSpawn.env?.AGENT_DEVICE_IOS_TEAM_ID).toBeUndefined();
        expect(vphoneSpawn.env?.AGENT_DEVICE_IOS_PROVISIONING_PROFILE).toBeUndefined();
        expect(vphoneSpawn.env?.AGENT_DEVICE_IOS_SIGNING_IDENTITY).toBeUndefined();
        expect(vphoneSpawn.env?.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH).toBe(
          path.join(stateRoot, "apple-runner-vphone"),
        );
        expect(vphoneSpawn.env?.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.example.runner.vphone");
        expect(vphoneSpawn.env?.VPHONE_FLAG).toBe("enabled");

        const physDevice: DeviceInfo = {
          ...sampleDevice("ios-phys-1"),
          platform: "ios",
          kind: "real",
          driver: "ios-physical",
        };
        yield* manager.start("lease-phys", physDevice);
        const physSpawn = fake.detached()[1]!;
        expect(physSpawn.env?.AGENT_DEVICE_IOS_TEAM_ID).toBe("TEAM999");
        expect(physSpawn.env?.AGENT_DEVICE_IOS_BUNDLE_ID).toBe("com.example.runner");
        expect(physSpawn.env?.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH).toBeUndefined();
        expect(physSpawn.env?.VPHONE_FLAG).toBeUndefined();
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  );
});
