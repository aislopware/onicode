// oxlint-disable effecttsgo/node-builtin-import -- Tests bind real local Unix socket and TCP mock servers in temporary directories.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  DEFAULT_LINUX_TAILSCALED_SOCKET,
  DEFAULT_MACOS_TAILSCALED_SOCKET,
  discoverLocalApiTransport,
  formatWhoisAddr,
  isTailscaleLocalApiError,
  layerWhoisCache,
  makeLocalApi,
  makeWhoisCache,
  normalizeWhoisIp,
  parseSameUserProofFilename,
  TailscaleLocalApi,
  TailscaleLocalApiError,
  TailscaleWhoisCache,
} from "./localApi.ts";

const makeTempDir = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ts-"))),
  (dir) =>
    Effect.sync(() => {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
);

const closeHttpServer = (
  server: NodeHttp.Server,
  sockets: ReadonlySet<NodeNet.Socket>,
): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close(() => {
      resume(Effect.void);
    });
  });

const startUnixMockServer = (handler: NodeHttp.RequestListener) =>
  Effect.gen(function* () {
    const dir = yield* makeTempDir;
    const socketPath = NodePath.join(dir, "s.sock");
    const sockets = new Set<NodeNet.Socket>();
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const created = NodeHttp.createServer(handler);
        created.on("connection", (socket) => {
          sockets.add(socket);
          socket.once("close", () => {
            sockets.delete(socket);
          });
        });
        created.once("error", (error) => {
          resume(Effect.die(error));
        });
        created.listen(socketPath, () => {
          resume(Effect.succeed(created));
        });
      }),
      (created) => closeHttpServer(created, sockets),
    );
    return { dir, socketPath, server };
  });

const startTcpMockServer = (handler: NodeHttp.RequestListener) => {
  const sockets = new Set<NodeNet.Socket>();
  return Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeHttp.Server; readonly port: number }>((resume) => {
      const created = NodeHttp.createServer(handler);
      created.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => {
          sockets.delete(socket);
        });
      });
      created.once("error", (error) => {
        resume(Effect.die(error));
      });
      created.listen(0, "127.0.0.1", () => {
        const address = created.address();
        if (typeof address !== "object" || address === null) {
          resume(Effect.die("Mock TCP server did not bind a numeric port."));
          return;
        }
        resume(Effect.succeed({ server: created, port: address.port }));
      });
    }),
    ({ server }) => closeHttpServer(server, sockets),
  );
};

const ALICE_WHOIS_PAYLOAD = {
  Node: {
    StableID: "nAlice1",
    ID: 101,
    Name: "alice-laptop.tailnet.ts.net.",
    ComputedName: "alice-laptop",
    Hostinfo: { OS: "macOS" },
  },
  UserProfile: {
    ID: 7,
    LoginName: "alice@example.com",
    DisplayName: "Alice Example",
  },
  CapMap: {
    "onicode.com/cap/farm": [{ role: "admin" }],
    ignored: null,
  },
};

const TAGGED_CI_WHOIS_PAYLOAD = {
  Node: {
    ID: 202,
    Name: "ci-runner-3.tailnet.ts.net.",
    Tags: ["tag:ci", "tag:linux"],
  },
  UserProfile: {
    ID: 2147455555,
    LoginName: "tagged-devices",
    DisplayName: "Tagged Devices",
  },
  CapMap: null,
};

describe("localApi", () => {
  it("normalizes IPv4, IPv4-mapped IPv6, and IPv6 addresses for WhoIs queries", () => {
    assert.strictEqual(normalizeWhoisIp("100.64.1.2"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("::ffff:100.64.1.2"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("::FFFF:100.64.1.2"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("[::ffff:100.64.1.2]"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("::ffff:6440:0102"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("0:0:0:0:0:ffff:100.64.1.2"), "100.64.1.2");
    assert.strictEqual(normalizeWhoisIp("fd7a:115c:a1e0::1"), "fd7a:115c:a1e0::1");
    assert.strictEqual(normalizeWhoisIp("[FD7A:115C:A1E0:0:0:0:0:1]"), "fd7a:115c:a1e0::1");

    assert.strictEqual(formatWhoisAddr("100.64.1.2"), "100.64.1.2:1");
    assert.strictEqual(formatWhoisAddr("::ffff:100.64.1.2"), "100.64.1.2:1");
    assert.strictEqual(formatWhoisAddr("fd7a:115c:a1e0::1"), "[fd7a:115c:a1e0::1]:1");
  });

  it("parses valid macOS sameuserproof filenames and rejects malformed ones", () => {
    assert.deepEqual(parseSameUserProofFilename("sameuserproof-41112-abcdef012345"), {
      port: 41112,
      token: "abcdef012345",
    });
    assert.deepEqual(parseSameUserProofFilename("sameuserproof-41112-tok-with-dashes"), {
      port: 41112,
      token: "tok-with-dashes",
    });
    assert.isUndefined(parseSameUserProofFilename("sameuserproof-0-abcdef"));
    assert.isUndefined(parseSameUserProofFilename("sameuserproof-01234-abcdef"));
    assert.isUndefined(parseSameUserProofFilename("sameuserproof-65536-abcdef"));
    assert.isUndefined(parseSameUserProofFilename("sameuserproof-41112-"));
    assert.isUndefined(parseSameUserProofFilename("other-file"));
  });

  it("discovers transports in priority order: TS_SOCKET, Linux, macOS, macOS GUI", () => {
    const groupContainersDir = "/Users/alice/Library/Group Containers";
    const containerDir = NodePath.join(groupContainersDir, "W5364U7YZB.io.tailscale.ipn.macos");
    const readDir = (dir: string): ReadonlyArray<string> => {
      if (dir === groupContainersDir) {
        return ["other.container", "W5364U7YZB.io.tailscale.ipn.macos"];
      }
      if (dir === containerDir) {
        return [
          "sameuserproof-invalid",
          "sameuserproof-40001-older-token",
          "sameuserproof-41112-newer-token",
        ];
      }
      return [];
    };
    const mtimes: Record<string, number> = {
      [NodePath.join(containerDir, "sameuserproof-40001-older-token")]: 100,
      [NodePath.join(containerDir, "sameuserproof-41112-newer-token")]: 200,
    };
    const getMtimeMs = (filePath: string) => mtimes[filePath] ?? 0;

    const customSocket = "/custom/tailscaled.sock";
    assert.deepEqual(
      discoverLocalApiTransport({
        env: { TS_SOCKET: customSocket },
        groupContainersDir,
        isSocket: (candidate) =>
          candidate === customSocket ||
          candidate === DEFAULT_LINUX_TAILSCALED_SOCKET ||
          candidate === DEFAULT_MACOS_TAILSCALED_SOCKET,
        readDir,
        getMtimeMs,
      }),
      { _tag: "unix", socketPath: customSocket },
    );

    assert.deepEqual(
      discoverLocalApiTransport({
        env: { TS_SOCKET: "/missing/tailscaled.sock" },
        groupContainersDir,
        isSocket: (candidate) =>
          candidate === DEFAULT_LINUX_TAILSCALED_SOCKET ||
          candidate === DEFAULT_MACOS_TAILSCALED_SOCKET,
        readDir,
        getMtimeMs,
      }),
      { _tag: "unix", socketPath: DEFAULT_LINUX_TAILSCALED_SOCKET },
    );

    assert.deepEqual(
      discoverLocalApiTransport({
        env: {},
        groupContainersDir,
        isSocket: (candidate) => candidate === DEFAULT_MACOS_TAILSCALED_SOCKET,
        readDir,
        getMtimeMs,
      }),
      { _tag: "unix", socketPath: DEFAULT_MACOS_TAILSCALED_SOCKET },
    );

    assert.deepEqual(
      discoverLocalApiTransport({
        env: {},
        groupContainersDir,
        isSocket: () => false,
        readDir,
        getMtimeMs,
      }),
      { _tag: "tcp", host: "127.0.0.1", port: 41112, token: "newer-token" },
    );

    assert.isUndefined(
      discoverLocalApiTransport({
        env: {},
        groupContainersDir,
        isSocket: () => false,
        readDir: () => [],
      }),
    );
  });

  it.effect(
    "queries WhoIs over a Unix socket with required headers and formats IPv4, mapped IPv6, and IPv6",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly method: string | undefined;
          readonly pathname: string;
          readonly addr: string | null;
          readonly host: string | undefined;
          readonly secTailscale: string | undefined;
          readonly authorization: string | undefined;
        }> = [];

        const { socketPath } = yield* startUnixMockServer((req, res) => {
          const parsedUrl = new URL(req.url ?? "/", "http://local-tailscaled.sock");
          requests.push({
            method: req.method,
            pathname: parsedUrl.pathname,
            addr: parsedUrl.searchParams.get("addr"),
            host: req.headers.host,
            secTailscale:
              typeof req.headers["sec-tailscale"] === "string"
                ? req.headers["sec-tailscale"]
                : undefined,
            authorization: req.headers.authorization,
          });
          const payload =
            parsedUrl.searchParams.get("addr") === "[fd7a:115c:a1e0::1]:1"
              ? TAGGED_CI_WHOIS_PAYLOAD
              : ALICE_WHOIS_PAYLOAD;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        });

        const api = makeLocalApi({
          discoverOptions: {
            env: { TS_SOCKET: socketPath },
            linuxSocketPath: "/nonexistent/tailscaled.sock",
            macosSocketPath: "/nonexistent/tailscaled.socket",
            groupContainersDir: "/nonexistent/group-containers",
          },
        });

        const discovered = yield* api.discoverTransport();
        assert.deepEqual(discovered, Option.some({ _tag: "unix", socketPath }));

        const ipv4 = yield* api.whois("100.64.1.2");
        assert.deepEqual(
          ipv4,
          Option.some({
            node: {
              id: "nAlice1",
              name: "alice-laptop",
              dnsName: "alice-laptop.tailnet.ts.net",
              os: "macOS",
              tags: [],
            },
            user: {
              id: 7,
              loginName: "alice@example.com",
              displayName: "Alice Example",
            },
            capabilities: {
              "onicode.com/cap/farm": [{ role: "admin" }],
            },
          }),
        );

        const mapped = yield* api.whois("::ffff:100.64.1.2");
        assert.isTrue(Option.isSome(mapped));

        const ipv6 = yield* api.whois("FD7A:115C:A1E0::1");
        assert.deepEqual(
          ipv6,
          Option.some({
            node: {
              id: "202",
              name: "ci-runner-3",
              dnsName: "ci-runner-3.tailnet.ts.net",
              tags: ["tag:ci", "tag:linux"],
            },
            user: null,
            capabilities: {},
          }),
        );

        assert.deepEqual(requests, [
          {
            method: "GET",
            pathname: "/localapi/v0/whois",
            addr: "100.64.1.2:1",
            host: "local-tailscaled.sock",
            secTailscale: "localapi",
            authorization: undefined,
          },
          {
            method: "GET",
            pathname: "/localapi/v0/whois",
            addr: "100.64.1.2:1",
            host: "local-tailscaled.sock",
            secTailscale: "localapi",
            authorization: undefined,
          },
          {
            method: "GET",
            pathname: "/localapi/v0/whois",
            addr: "[fd7a:115c:a1e0::1]:1",
            host: "local-tailscaled.sock",
            secTailscale: "localapi",
            authorization: undefined,
          },
        ]);
      }),
  );

  it.effect(
    "discovers macOS GUI sameuserproof file on disk and sends TCP Basic authorization",
    () =>
      Effect.gen(function* () {
        const token = "secret-proof-token-42";
        const expectedAuth = `Basic ${Buffer.from(`:${token}`, "utf8").toString("base64")}`;
        const seenHeaders: Array<{
          readonly host: string | undefined;
          readonly secTailscale: string | undefined;
          readonly authorization: string | undefined;
          readonly addr: string | null;
        }> = [];

        const { port } = yield* startTcpMockServer((req, res) => {
          const parsedUrl = new URL(req.url ?? "/", "http://local-tailscaled.sock");
          seenHeaders.push({
            host: req.headers.host,
            secTailscale:
              typeof req.headers["sec-tailscale"] === "string"
                ? req.headers["sec-tailscale"]
                : undefined,
            authorization: req.headers.authorization,
            addr: parsedUrl.searchParams.get("addr"),
          });
          if (req.headers.authorization !== expectedAuth) {
            res.writeHead(401);
            res.end("unauthorized");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(ALICE_WHOIS_PAYLOAD));
        });

        const homeDir = yield* makeTempDir;
        const containerDir = NodePath.join(
          homeDir,
          "Library",
          "Group Containers",
          "W5364U7YZB.io.tailscale.ipn.macos",
        );
        NodeFS.mkdirSync(containerDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(containerDir, `sameuserproof-${port}-${token}`), "");

        const api = makeLocalApi({
          discoverOptions: {
            env: {},
            homeDir,
            linuxSocketPath: "/nonexistent/tailscaled.sock",
            macosSocketPath: "/nonexistent/tailscaled.socket",
          },
        });

        const discovered = yield* api.discoverTransport();
        assert.deepEqual(discovered, Option.some({ _tag: "tcp", host: "127.0.0.1", port, token }));

        const result = yield* api.whois("100.64.5.6");
        assert.isTrue(Option.isSome(result));
        if (Option.isSome(result)) {
          assert.strictEqual(result.value.user?.loginName, "alice@example.com");
        }
        assert.deepEqual(seenHeaders, [
          {
            host: "local-tailscaled.sock",
            secTailscale: "localapi",
            authorization: expectedAuth,
            addr: "100.64.5.6:1",
          },
        ]);
      }),
  );

  it.effect("handles 404 misses, HTTP errors, and malformed or incomplete JSON payloads", () =>
    Effect.gen(function* () {
      const { socketPath } = yield* startUnixMockServer((req, res) => {
        const addr = new URL(req.url ?? "/", "http://local-tailscaled.sock").searchParams.get(
          "addr",
        );
        if (addr === "100.64.0.4:1") {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        if (addr === "100.64.0.5:1") {
          res.writeHead(500);
          res.end("internal error");
          return;
        }
        if (addr === "100.64.0.6:1") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{not-valid-json");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ UserProfile: { LoginName: "alice@example.com" } }));
      });

      const api = makeLocalApi({ transport: { _tag: "unix", socketPath } });

      const missing = yield* api.whois("100.64.0.4");
      assert.isTrue(Option.isNone(missing));

      const serverError = yield* Effect.flip(api.whois("100.64.0.5"));
      assert.isTrue(isTailscaleLocalApiError(serverError));
      assert.strictEqual(serverError.reason, "http-error");
      assert.strictEqual(serverError.statusCode, 500);

      const malformed = yield* Effect.flip(api.whois("100.64.0.6"));
      assert.instanceOf(malformed, TailscaleLocalApiError);
      assert.strictEqual(malformed.reason, "invalid-response");

      const incomplete = yield* Effect.flip(api.whois("100.64.0.7"));
      assert.instanceOf(incomplete, TailscaleLocalApiError);
      assert.strictEqual(incomplete.reason, "invalid-response");

      const unreachableApi = makeLocalApi({
        transport: { _tag: "unix", socketPath: "/nonexistent/tailscaled.sock" },
      });
      const transportFailure = yield* Effect.flip(unreachableApi.whois("100.64.0.8"));
      assert.instanceOf(transportFailure, TailscaleLocalApiError);
      assert.strictEqual(transportFailure.reason, "transport-error");
    }),
  );

  it.effect("enforces the default 2-second timeout when the LocalAPI server stalls", () =>
    Effect.gen(function* () {
      const arrived = Promise.withResolvers<void>();
      const { port } = yield* startTcpMockServer((_req, _res) => {
        arrived.resolve();
      });

      const api = makeLocalApi({
        transport: { _tag: "tcp", host: "127.0.0.1", port, token: "stall-token" },
      });

      const fiber = yield* Effect.forkChild(Effect.flip(api.whois("100.64.7.7")));
      yield* Effect.promise(() => arrived.promise);

      yield* TestClock.adjust(Duration.millis(1_999));
      assert.isUndefined(fiber.pollUnsafe());

      yield* TestClock.adjust(Duration.millis(1));
      const error = yield* Fiber.join(fiber);
      assert.instanceOf(error, TailscaleLocalApiError);
      assert.strictEqual(error.reason, "timeout");
      assert.strictEqual(error.timeoutMs, 2_000);
    }),
  );

  it.effect(
    "caches positive WhoIs hits for 60s and negative/error results for 10s under TestClock",
    () =>
      Effect.gen(function* () {
        const hitCounts = new Map<string, number>();
        let modeForNegativeIp: "not-found" | "found" = "not-found";
        let modeForFailingIp: "error" | "found" = "error";

        const { port } = yield* startTcpMockServer((req, res) => {
          const addr =
            new URL(req.url ?? "/", "http://local-tailscaled.sock").searchParams.get("addr") ?? "";
          hitCounts.set(addr, (hitCounts.get(addr) ?? 0) + 1);

          if (addr === "100.64.10.2:1" && modeForNegativeIp === "not-found") {
            res.writeHead(404);
            res.end("not found");
            return;
          }
          if (addr === "100.64.10.3:1" && modeForFailingIp === "error") {
            res.writeHead(502);
            res.end("bad gateway");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(ALICE_WHOIS_PAYLOAD));
        });

        const api = makeLocalApi({
          transport: { _tag: "tcp", host: "127.0.0.1", port, token: "cache-token" },
        });
        const cacheLayer = layerWhoisCache.pipe(
          Layer.provide(Layer.sync(TailscaleLocalApi, () => api)),
        );

        yield* Effect.gen(function* () {
          const cache = yield* TailscaleWhoisCache;

          // Positive hit is cached for 60s and shared across IPv4-mapped IPv6 spellings.
          const first = yield* cache.whois("100.64.10.1");
          const mappedHit = yield* cache.whois("::ffff:100.64.10.1");
          assert.isTrue(Option.isSome(first));
          assert.deepEqual(mappedHit, first);
          assert.strictEqual(hitCounts.get("100.64.10.1:1"), 1);

          yield* TestClock.adjust(Duration.seconds(59));
          yield* cache.whois("100.64.10.1");
          assert.strictEqual(hitCounts.get("100.64.10.1:1"), 1);

          yield* TestClock.adjust(Duration.seconds(1));
          yield* cache.whois("100.64.10.1");
          assert.strictEqual(hitCounts.get("100.64.10.1:1"), 2);

          // Negative 404 miss expires after 10s instead of lingering for 60s.
          const miss = yield* cache.whois("100.64.10.2");
          assert.isTrue(Option.isNone(miss));
          assert.strictEqual(hitCounts.get("100.64.10.2:1"), 1);

          modeForNegativeIp = "found";
          yield* TestClock.adjust(Duration.seconds(9));
          assert.isTrue(Option.isNone(yield* cache.whois("100.64.10.2")));
          assert.strictEqual(hitCounts.get("100.64.10.2:1"), 1);

          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(Option.isSome(yield* cache.whois("100.64.10.2")));
          assert.strictEqual(hitCounts.get("100.64.10.2:1"), 2);

          // Transport/HTTP failures also expire after 10s.
          const failure = yield* Effect.flip(cache.whois("100.64.10.3"));
          assert.strictEqual(failure.reason, "http-error");
          assert.strictEqual(hitCounts.get("100.64.10.3:1"), 1);

          modeForFailingIp = "found";
          yield* TestClock.adjust(Duration.seconds(9));
          const cachedFailure = yield* Effect.flip(cache.whois("100.64.10.3"));
          assert.strictEqual(cachedFailure.reason, "http-error");
          assert.strictEqual(hitCounts.get("100.64.10.3:1"), 1);

          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(Option.isSome(yield* cache.whois("100.64.10.3")));
          assert.strictEqual(hitCounts.get("100.64.10.3:1"), 2);

          // Manual invalidation normalizes mapped IPv6 before evicting.
          yield* cache.invalidate("::ffff:100.64.10.1");
          yield* cache.whois("100.64.10.1");
          assert.strictEqual(hitCounts.get("100.64.10.1:1"), 3);

          yield* cache.invalidateAll;
          yield* cache.whois("100.64.10.1");
          assert.strictEqual(hitCounts.get("100.64.10.1:1"), 4);
        }).pipe(Effect.provide(cacheLayer));
      }),
  );

  it.effect("falls back to the Tailscale CLI when no LocalAPI transport is discovered", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir;
      const cliPath = NodePath.join(dir, "fake-tailscale.sh");
      NodeFS.writeFileSync(
        cliPath,
        [
          "#!/bin/sh",
          'if [ "$TAILSCALE_BE_CLI" != "1" ]; then echo "missing TAILSCALE_BE_CLI" >&2; exit 2; fi',
          'if [ "$1" != "whois" ] || [ "$2" != "--json" ] || [ "$3" != "--" ]; then echo "bad args: $*" >&2; exit 2; fi',
          'if [ "$4" = "100.64.2.4" ]; then echo "no node found for IP 100.64.2.4" >&2; exit 1; fi',
          'if [ "$4" = "100.64.2.5" ]; then echo "daemon unreachable" >&2; exit 1; fi',
          'if [ "$4" != "100.64.2.3" ]; then echo "unexpected ip: $4" >&2; exit 2; fi',
          `printf '%s' '${JSON.stringify(ALICE_WHOIS_PAYLOAD)}'`,
        ].join("\n"),
        { mode: 0o755 },
      );

      const emptyDiscovery = {
        env: {},
        linuxSocketPath: "/nonexistent/tailscaled.sock",
        macosSocketPath: "/nonexistent/tailscaled.socket",
        groupContainersDir: "/nonexistent/group-containers",
      };

      const api = makeLocalApi({
        discoverOptions: emptyDiscovery,
        cliInvocations: [
          { command: NodePath.join(dir, "missing-tailscale") },
          { command: cliPath, env: { TAILSCALE_BE_CLI: "1" } },
        ],
      });

      const found = yield* api.whois("::ffff:100.64.2.3");
      assert.isTrue(Option.isSome(found));
      if (Option.isSome(found)) {
        assert.strictEqual(found.value.node.id, "nAlice1");
        assert.strictEqual(found.value.user?.loginName, "alice@example.com");
      }

      const missing = yield* api.whois("100.64.2.4");
      assert.isTrue(Option.isNone(missing));

      const failed = yield* Effect.flip(api.whois("100.64.2.5"));
      assert.strictEqual(failed.reason, "cli-failed");

      const unavailableApi = makeLocalApi({
        discoverOptions: emptyDiscovery,
        cliInvocations: [{ command: NodePath.join(dir, "also-missing") }],
      });
      const unavailable = yield* Effect.flip(unavailableApi.whois("100.64.2.6"));
      assert.strictEqual(unavailable.reason, "unavailable");

      const noFallbackApi = makeLocalApi({
        discoverOptions: emptyDiscovery,
        disableCliFallback: true,
      });
      const disabledFallback = yield* Effect.flip(noFallbackApi.whois("100.64.2.7"));
      assert.strictEqual(disabledFallback.reason, "unavailable");

      const directCache = yield* makeWhoisCache().pipe(
        Effect.provideService(TailscaleLocalApi, api),
      );
      assert.isTrue(Option.isSome(yield* directCache.whois("100.64.2.3")));
    }),
  );
});
