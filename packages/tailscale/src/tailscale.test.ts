import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NetService from "@onicode/shared/Net";

import {
  ensureTailscaleServe,
  manageTailscaleServe,
  parseTailscaleServeRootHolders,
  layerTailscaleFunnel,
  parseTailscaleFunnelState,
  TailscaleFunnel,
  parseTailscaleServeRoutesTo,
  parseTailnetStatus,
  parseTailscaleStatus,
  parseTailscaleWhois,
  probeTailscaleHttpsEndpoint,
  readTailnetStatus,
  readTailscaleStatus,
  TailscaleCommandExitError,
  TailscaleStatusParseError,
} from "./tailscale.ts";

const encoder = new TextEncoder();

function assertCarriesNoSecret(error: object, secret: string): void {
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      assert.notInclude(value, secret, `${path} leaked stderr`);
      return;
    }
    if (typeof value !== "object" || value === null || seen.has(value)) {
      return;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${String(index)}]`));
      return;
    }
    // `message` and `cause` are getters on Error subclasses, so they are not
    // own enumerable properties and Object.entries alone would skip them.
    walk((value as { message?: unknown }).message, `${path}.message`);
    walk((value as { cause?: unknown }).cause, `${path}.cause`);
    for (const [key, nested] of Object.entries(value)) {
      walk(nested, `${path}.${key}`);
    }
  };

  walk(error, "error");
}
const tailscaleStatusJson = `{"Self":{"DNSName":"desktop.tail.ts.net.","TailscaleIPs":["100.100.100.100","fd7a:115c:a1e0::1","192.168.1.20"]}}`;

function mockHandle(result: { stdout?: string; stderr?: string; code?: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(result.code ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The executable name depends on the host platform (`tailscale.exe` on
// Windows), so pin it: these tests assert the posix spelling.
function layerSpawner(spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) {
  return Layer.merge(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HostProcess.Platform, "linux"),
  );
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { stdout?: string; stderr?: string; code?: number },
) {
  return layerSpawner(
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(childProcess.command, childProcess.args)));
    }),
  );
}

describe("tailscale", () => {
  it.effect("tells this server from any other HTTPS answer on the Serve URL", () =>
    Effect.gen(function* () {
      const answerJson = (environmentId: string) =>
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                environmentId,
                label: "Onicode server",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.9",
                capabilities: { repositoryIdentity: true },
              }),
            ),
          ),
        );
      const probeWith = (client: HttpClient.HttpClient) =>
        probeTailscaleHttpsEndpoint({
          baseUrl: "https://desktop.example.ts.net",
          environmentId: "this-environment",
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      assert.equal(yield* probeWith(answerJson("this-environment")), "matched");
      assert.equal(yield* probeWith(answerJson("another-environment")), "other-https");

      // Headers alone prove HTTPS owns the port, even when the body never arrives.
      const stalledBody = yield* Effect.forkScoped(
        probeWith(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream({ start() {} }), { status: 200 }),
              ),
            ),
          ),
        ),
      );
      yield* TestClock.adjust(Duration.seconds(3));
      assert.equal(yield* Fiber.join(stalledBody), "other-https");
    }),
  );

  it("finds the Serve routes that forward to the bound address, and only those", () => {
    const status = JSON.stringify({
      TCP: {
        "443": { HTTPS: true },
        "7000": { TCPForward: "127.0.0.1:3773" },
        "7001": { TCPForward: "127.0.0.2:3773" },
        "80": { TCPForward: "unix:/run/app.sock" },
      },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: {
            "/onicode": { Proxy: "http://127.0.0.1:3773" },
            "/dashboard": { Proxy: "http://127.0.0.1:9000" },
          },
        },
        "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } },
        "box.tailnet.ts.net:10000": {
          Handlers: {
            // Another service on another loopback address, and one on the other family.
            "/a": { Proxy: "http://127.0.0.2:3773" },
            "/b": { Proxy: "http://[::1]:3773" },
            "/c": { Proxy: "http://192.168.1.5:3773" },
            "/d": { Proxy: "http://0.0.0.0:3773" },
            "/e": { Proxy: "http://[::ffff:127.0.0.1]:3773" },
            "/f": { Proxy: "http://localhost:3773" },
            // Shorthand Tailscale expands when it proxies.
            "/g": { Proxy: "3773" },
            "/h": { Proxy: "localhost:3773" },
            "/i": { Proxy: "http://[::]:3773" },
            // A name can resolve to any address, the bound one included.
            "/j": { Proxy: "http://ip6-localhost:3773" },
            // Go resolves these as names; a WHATWG URL rejects the first and rewrites the second.
            "/k": { Proxy: "http://box.1:3773" },
            "/l": { Proxy: "http://127.1:3773" },
            "/m": { Proxy: "unix:/run/app.sock" },
            // Credentials before the host, and IPv6 written out in full, still dial here.
            "/n": { Proxy: "http://user:pass@127.0.0.1:3773" },
            "/o": { Proxy: "http://[0:0:0:0:0:ffff:7f00:1]:3773" },
            "/p": { Proxy: "http://127.0.0.1:03773" },
            // Go ends the userinfo at the last `@`.
            "/q": { Proxy: "http://alice@corp.com:pass@127.0.0.1:3773" },
          },
        },
      },
      Services: {
        "svc:onicode": {
          Web: {
            "onicode.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
          },
        },
      },
      Foreground: {
        session1: { TCP: { "9000": { TCPForward: "localhost:3773" } } },
      },
    });
    assert.deepEqual(parseTailscaleServeRoutesTo(status, { host: "127.0.0.1", port: 3773 }), [
      { servePort: 7000 },
      { servePort: 443, mount: "/onicode", host: "box.tailnet.ts.net" },
      // `localhost` and `[::]` can dial either loopback, so they might be another service's.
      ...(
        [
          ["/d", undefined],
          ["/e", undefined],
          ["/f", "localhost"],
          ["/g", undefined],
          ["/h", "localhost"],
          ["/i", "[::]"],
          ["/j", "ip6-localhost"],
          ["/k", "box.1"],
          ["/l", "127.1"],
          ["/n", undefined],
          ["/o", undefined],
          ["/p", undefined],
          ["/q", undefined],
        ] as const
      ).map(([mount, ambiguous]) => ({
        servePort: 10000,
        mount,
        host: "box.tailnet.ts.net",
        ...(ambiguous === undefined ? {} : { ambiguous }),
      })),
      { servePort: 443, mount: "/", host: "onicode.tailnet.ts.net", owner: "svc:onicode" },
      { servePort: 9000, ambiguous: "localhost", owner: "foreground" },
    ]);
    assert.deepEqual(
      parseTailscaleServeRoutesTo(
        JSON.stringify({
          Web: { "box:443": { Handlers: { "/": { Proxy: "http://127.0.0.1" } } } },
        }),
        { host: "127.0.0.1", port: 80 },
      ),
      [{ servePort: 443, mount: "/", host: "box" }],
    );
    assert.deepEqual(parseTailscaleServeRoutesTo("{}", { host: "127.0.0.1", port: 3773 }), []);
    assert.deepEqual(parseTailscaleServeRoutesTo("null", { host: "127.0.0.1", port: 3773 }), []);
    assert.isUndefined(parseTailscaleServeRoutesTo("not json", { host: "127.0.0.1", port: 3773 }));
  });

  it("finds what holds a Serve port's root", () => {
    const target = { host: "127.0.0.1", port: 3773 };
    const status = JSON.stringify({
      TCP: { "8443": { TCPForward: "127.0.0.1:22" } },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3773" }, "/x": { Proxy: "9000" } },
        },
        "old.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://[::1]:4000" } } },
        "box.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:4001" } } },
        "box.tailnet.ts.net:10001": { Handlers: { "/": { Proxy: "http://10.0.0.5:4002" } } },
        "box.tailnet.ts.net:10002": { Handlers: { "/": { Text: "hi" } } },
      },
      Services: {
        "svc:onicode": {
          Web: { "onicode.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "4003" } } } },
        },
      },
    });
    assert.deepEqual(parseTailscaleServeRootHolders(status, 443, target), [
      { ours: true, host: "box.tailnet.ts.net" },
      { ours: false, loopback: { host: "::1", port: 4000 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10000, target), [
      { ours: false, loopback: { host: "127.0.0.1", port: 4001 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10001, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10002, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8443, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders("null", 443, target), []);
    assert.isUndefined(parseTailscaleServeRootHolders("not json", 443, target));
  });

  it.effect("parses status facts", () =>
    Effect.gen(function* () {
      const status = yield* parseTailscaleStatus(tailscaleStatusJson);
      assert.deepEqual(status, {
        running: null,
        stopped: false,
        magicDnsName: "desktop.tail.ts.net",
        tailnetIpv4Addresses: ["100.100.100.100"],
        httpsServeEnabled: null,
        funnelAllowed: null,
      });
    }),
  );

  it.effect("reads the HTTPS serve capability from the status capability map", () =>
    Effect.gen(function* () {
      const enabled = yield* parseTailscaleStatus(
        `{"Self":{"CapMap":{"https":null,"funnel":null}}}`,
      );
      assert.equal(enabled.httpsServeEnabled, true);

      assert.equal(enabled.funnelAllowed, true);

      const disabled = yield* parseTailscaleStatus(`{"Self":{"CapMap":{"funnel":null}}}`);
      assert.equal(disabled.httpsServeEnabled, false);
      assert.equal((yield* parseTailscaleStatus(`{"Self":{"CapMap":{}}}`)).funnelAllowed, false);
    }),
  );

  it.effect("lists tailnet machines by machine name, owner and tags, without sharee nodes", () =>
    Effect.gen(function* () {
      const status = yield* parseTailnetStatus(
        JSON.stringify({
          BackendState: "Running",
          MagicDNSSuffix: "ts.example.dev",
          CurrentTailnet: { Name: "example.dev" },
          Self: {
            ID: "nSelf",
            HostName: "Alice’s Mac mini",
            DNSName: "alice-mac-mini.ts.example.dev.",
            OS: "macOS",
            TailscaleIPs: ["fd7a:115c:a1e0::43", "100.64.0.67"],
            Online: true,
            UserID: 2,
          },
          Peer: {
            k1: {
              ID: "nPhone",
              // iOS 17+ reports localhost; the machine name comes from DNSName.
              HostName: "localhost",
              DNSName: "alice-iphone.ts.example.dev.",
              OS: "iOS",
              TailscaleIPs: ["100.64.0.6"],
              Online: false,
              UserID: 2,
            },
            k2: {
              ID: "nHost",
              HostName: "host-1",
              DNSName: "host-1.ts.example.dev.",
              TailscaleIPs: ["100.64.0.70"],
              Online: true,
              UserID: 2147455555,
              Tags: ["tag:host"],
            },
            k3: { ID: "nShared", DNSName: "guest.other.ts.net.", ShareeNode: true, UserID: 9 },
          },
          User: {
            "2": { LoginName: "alice@example.dev", DisplayName: "Alice" },
            "2147455555": { LoginName: "tagged-devices", DisplayName: "Tagged Devices" },
          },
        }),
      );
      assert.isTrue(status.running);
      assert.equal(status.tailnetName, "example.dev");
      assert.deepInclude(status.self, {
        id: "nSelf",
        name: "alice-mac-mini",
        addresses: ["100.64.0.67", "fd7a:115c:a1e0::43"],
        userId: 2,
        owner: { loginName: "alice@example.dev", displayName: "Alice" },
      });
      assert.deepEqual(
        status.peers.map((peer) => [
          peer.name,
          peer.online,
          peer.owner?.loginName ?? null,
          peer.tags,
        ]),
        [
          ["alice-iphone", false, "alice@example.dev", []],
          ["host-1", true, null, ["tag:host"]],
        ],
      );

      const stopped = yield* parseTailnetStatus(
        '{"BackendState":"Stopped","Self":null,"Peer":null}',
      );
      assert.isFalse(stopped.running);
      assert.deepEqual(stopped.peers, []);
    }),
  );

  it.effect("reads the caller's user, tags and app capabilities from whois", () =>
    Effect.gen(function* () {
      const user = yield* parseTailscaleWhois(
        JSON.stringify({
          Node: {
            StableID: "nLaptop",
            Name: "laptop.ts.example.dev.",
            ComputedName: "laptop",
            Hostinfo: { OS: "macOS" },
          },
          UserProfile: { ID: 2, LoginName: "alice@example.dev", DisplayName: "Alice" },
          CapMap: { "onicode.com/cap/environment": [{ access: "read" }], other: null },
        }),
      );
      assert.deepEqual(user, {
        nodeId: "nLaptop",
        name: "laptop",
        os: "macOS",
        tags: [],
        user: { id: 2, loginName: "alice@example.dev", displayName: "Alice" },
        capabilities: { "onicode.com/cap/environment": [{ access: "read" }] },
      });

      // A tagged node carries a placeholder profile, which is not a person.
      const tagged = yield* parseTailscaleWhois(
        JSON.stringify({
          Node: { StableID: "nHost", Name: "host-1.ts.example.dev.", Tags: ["tag:host"] },
          UserProfile: { ID: 2147455555, LoginName: "tagged-devices" },
          CapMap: null,
        }),
      );
      assert.isNull(tagged.user);
      assert.deepEqual(tagged.tags, ["tag:host"]);

      const error = yield* parseTailscaleWhois('{"UserProfile":{}}').pipe(Effect.flip);
      assert.instanceOf(error, TailscaleStatusParseError);
    }),
  );

  it.effect("falls back to the CLI inside the macOS app when none is on PATH", () => {
    const spawned: Array<{ command: string; env: unknown }> = [];
    const layer = Layer.merge(
      Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          const standard = command as unknown as {
            readonly command: string;
            readonly options: { readonly env?: unknown };
          };
          spawned.push({ command: standard.command, env: standard.options.env });
          return standard.command === "tailscale"
            ? Effect.callback<never, never>(() => {
                throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
              })
            : Effect.succeed(mockHandle({ stdout: '{"BackendState":"Running"}' }));
        }),
      ),
      Layer.succeed(HostProcess.Platform, "darwin"),
    );

    return Effect.gen(function* () {
      const status = yield* readTailnetStatus.pipe(Effect.provide(layer));
      assert.isTrue(status.running);
      assert.deepEqual(spawned, [
        { command: "tailscale", env: undefined },
        {
          command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
          env: { TAILSCALE_BE_CLI: "1" },
        },
      ]);
    });
  });

  it.effect("keeps nonzero exit diagnostics structured", () => {
    const layer = layerMockSpawner(() => ({
      code: 7,
      stderr: "not logged in tskey-auth-secret-token-value",
    }));

    return Effect.gen(function* () {
      const error = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));

      assert.instanceOf(error, TailscaleCommandExitError);
      assert.equal(error.executable, "tailscale");
      assert.equal(error.subcommand, "status");
      assert.equal(error.argumentCount, 2);
      assert.equal(error.exitCode, 7);
      assert.equal(error.stdoutLength, 0);
      assert.equal(error.stderrLength, 43);
      assert.notProperty(error, "command");
      assert.notProperty(error, "stderr");
      assert.notInclude(error.message, "tskey-auth-secret-token-value");
      assert.equal(error.message, "tailscale status exited with code 7.");
      assert.equal(error.stderrDiagnostic, "not-logged-in");
      assertCarriesNoSecret(error, "tskey-auth-secret-token-value");
    });
  });

  // regression: #34736 - a full stdout pipe blocks the child before it exits.

  // regression: #35510 - without the https capability `tailscale serve` prints an
  // enablement notice, writes no Serve config, and still exits 0.
  it.effect("fails serve when the tailnet has not enabled HTTPS", () => {
    const layer = layerMockSpawner((_command, args) => {
      if (args[0] === "status") {
        return {
          stdout:
            '{"BackendState":"Running","Self":{"DNSName":"desktop.tail.ts.net.","CapMap":{}}}',
        };
      }
      if (args[1] === "status") return { stdout: "{}\n" };
      return { stdout: "\nYou don't have permission to enable this feature.\n" };
    });

    return Effect.gen(function* () {
      const exit = yield* ensureTailscaleServe({ localPort: 3773 }).pipe(
        Effect.provide(layer),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit), "no Serve route was configured");
    });
  });

  // regression: #21609 - without forceKillAfter a timed-out probe only gets
  // SIGTERM, so a group member that ignores it outlives the call.

  it("tells a Funnel port that dials the target from one that would publish something else", () => {
    const target = { localHost: "127.0.0.1", localPort: 4100, funnelPort: 8443 as const };
    const host = "box.tailnet.ts.net";
    const status = (value: unknown) => JSON.stringify(value);
    const ours = { "/": { Proxy: "http://127.0.0.1:4100" } };
    assert.deepEqual(parseTailscaleFunnelState("null", { ...target, host }), {
      funnel: false,
      port: "free",
    });
    assert.deepEqual(
      parseTailscaleFunnelState(
        status({
          Web: { "box.tailnet.ts.net:8443": { Handlers: ours } },
          AllowFunnel: { "box.tailnet.ts.net:8443": true },
        }),
        { ...target, host },
      ),
      { funnel: true, port: "ours" },
    );
    // The tailnet app on 443 is not this port's business.
    assert.deepEqual(
      parseTailscaleFunnelState(
        status({ Web: { "box.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "3773" } } } } }),
        { ...target, host },
      ),
      { funnel: false, port: "free" },
    );
    for (const taken of [
      { Web: { "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "3773" } } } } },
      {
        Web: { "box.tailnet.ts.net:8443": { Handlers: { ...ours, "/admin": { Proxy: "9000" } } } },
      },
      { Web: { "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "localhost:4100" } } } } },
      { TCP: { "8443": { TCPForward: "127.0.0.1:22" } } },
      {
        Foreground: {
          session: { Web: { "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "9000" } } } } },
        },
      },
    ]) {
      assert.deepEqual(parseTailscaleFunnelState(status(taken), { ...target, host }), {
        funnel: false,
        port: "taken",
      });
    }
    assert.isUndefined(parseTailscaleFunnelState("not json", { ...target, host }));
  });

  it.effect("turns Funnel on only for a free port on a node the policy allows", () => {
    const target = { localHost: "127.0.0.1", localPort: 4100, funnelPort: 8443 as const };
    const run = (input: {
      capMap: object;
      serve: unknown;
      funnelStderr?: string;
      backendState?: string;
    }) => {
      const calls: Array<ReadonlyArray<string>> = [];
      const layer = layerTailscaleFunnel.pipe(
        Layer.provide(
          layerMockSpawner((_command, args) => {
            calls.push(args);
            if (args[0] === "status") {
              return {
                stdout: JSON.stringify({
                  BackendState: input.backendState,
                  Self: { DNSName: "box.tailnet.ts.net.", CapMap: input.capMap },
                }),
              };
            }
            if (args[0] === "serve") return { stdout: JSON.stringify(input.serve) };
            return input.funnelStderr === undefined ? {} : { code: 1, stderr: input.funnelStderr };
          }),
        ),
      );
      return TailscaleFunnel.use((funnel) => funnel.enable(target)).pipe(
        Effect.provide(layer),
        Effect.map((origin) => ({ origin, calls })),
        Effect.mapError((error) => ({ reason: error.reason, calls })),
      );
    };
    const allowed = { https: null, funnel: null };
    return Effect.gen(function* () {
      const enabled = yield* run({ capMap: allowed, serve: null });
      assert.equal(enabled.origin, "https://box.tailnet.ts.net:8443");
      assert.deepEqual(enabled.calls.at(-1), [
        "funnel",
        "--bg",
        "--https=8443",
        "http://127.0.0.1:4100",
      ]);

      // `tailscale down` keeps the DNS name, so only BackendState tells it is off.
      const stopped = yield* run({
        capMap: allowed,
        serve: null,
        backendState: "Stopped",
      }).pipe(Effect.flip);
      assert.equal(stopped.reason, "not-running");
      assert.isFalse(stopped.calls.some((args) => args[0] === "funnel"));

      const notAllowed = yield* run({ capMap: { https: null }, serve: null }).pipe(Effect.flip);
      assert.equal(notAllowed.reason, "funnel-not-allowed");
      assert.isFalse(notAllowed.calls.some((args) => args[0] === "funnel"));

      const noHttps = yield* run({ capMap: { funnel: null }, serve: null }).pipe(Effect.flip);
      assert.equal(noHttps.reason, "https-disabled");

      const taken = yield* run({
        capMap: allowed,
        serve: { Web: { "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "3773" } } } } },
      }).pipe(Effect.flip);
      assert.equal(taken.reason, "port-in-use");

      const refused = yield* run({
        capMap: allowed,
        serve: null,
        funnelStderr: 'Funnel not available; "funnel" node attribute not set.',
      }).pipe(Effect.flip);
      assert.equal(refused.reason, "funnel-not-allowed");
    });
  });

  it.effect(
    "manageTailscaleServe preserves a live third-party route and takes over once that listener dies",
    () =>
      Effect.gen(function* () {
        let otherLive = true;
        let currentRoot: string | null = "http://127.0.0.1:9000";
        const calls: Array<ReadonlyArray<string>> = [];
        const layer = Layer.mergeAll(
          layerMockSpawner((_command, args) => {
            calls.push(args);
            if (args[0] === "status") return { stdout: tailscaleStatusJson };
            if (args[1] === "status") {
              return {
                stdout:
                  currentRoot === null
                    ? "{}"
                    : JSON.stringify({
                        TCP: { "8443": { HTTPS: true } },
                        Web: {
                          "desktop.tail.ts.net:8443": {
                            Handlers: { "/": { Proxy: currentRoot } },
                          },
                        },
                      }),
              };
            }
            if (args[args.length - 1] === "off") {
              currentRoot = null;
            } else {
              currentRoot = "http://127.0.0.1:3773";
            }
            return { stdout: "" };
          }),
          Layer.mock(NetService.NetService, {
            hasListenerOnHost: (port) => Effect.succeed(port === 9000 ? otherLive : port === 3773),
          }),
        );

        const scope = yield* Scope.make("sequential");
        yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
        );
        assert.equal(currentRoot, "http://127.0.0.1:9000");
        assert.isFalse(calls.some((args) => args.includes("--bg")));

        otherLive = false;
        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal(currentRoot, "http://127.0.0.1:3773");

        yield* Scope.close(scope, Exit.void);
        assert.isNull(currentRoot);
      }),
  );

  // regression: #51110 - a clean restart leaves the Serve port empty, so a failed
  // startup read or configure must not leave it off for good.
  const layerEmptyServePort = (input: {
    readonly failServeStatus?: (call: number) => boolean;
    readonly failServeBg?: (call: number) => boolean;
    readonly serveStatusDelay?: Duration.Input;
    readonly stallOnShutdown?: "status" | "off";
  }) => {
    const state = {
      machineName: "desktop.tail.ts.net",
      // Tailscale keeps the route under the old name when the machine is renamed.
      routeNames: ["desktop.tail.ts.net"],
      currentRoot: null as string | null,
      serveStatusCalls: 0,
      serveBgCalls: 0,
    };
    const layer = Layer.mergeAll(
      layerSpawner(
        ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "status") {
            return Effect.succeed(
              mockHandle({
                stdout: JSON.stringify({ Self: { DNSName: `${state.machineName}.` } }),
              }),
            );
          }
          if (args[1] === "status") {
            state.serveStatusCalls += 1;
            const handle = input.failServeStatus?.(state.serveStatusCalls)
              ? mockHandle({ code: 1 })
              : mockHandle({
                  stdout:
                    state.currentRoot === null
                      ? "{}"
                      : JSON.stringify({
                          TCP: { "8443": { HTTPS: true } },
                          Web: Object.fromEntries(
                            state.routeNames.map((name) => [
                              `${name}:8443`,
                              { Handlers: { "/": { Proxy: state.currentRoot } } },
                            ]),
                          ),
                        }),
                });
            if (state.serveStatusCalls > 1 && input.stallOnShutdown === "status")
              return Effect.never;
            return state.serveStatusCalls === 1 && input.serveStatusDelay !== undefined
              ? Effect.succeed(handle).pipe(Effect.delay(input.serveStatusDelay))
              : Effect.succeed(handle);
          }
          if (args.includes("--bg")) {
            state.serveBgCalls += 1;
            if (input.failServeBg?.(state.serveBgCalls)) {
              return Effect.succeed(mockHandle({ code: 1, stderr: "connection refused" }));
            }
            state.routeNames = [...new Set([...state.routeNames, state.machineName])];
            state.currentRoot = "http://127.0.0.1:3773";
          }
          if (args[args.length - 1] === "off") {
            if (input.stallOnShutdown === "off") return Effect.never;
            state.currentRoot = null;
          }
          return Effect.succeed(mockHandle({ stdout: "" }));
        }),
      ),
      Layer.mock(NetService.NetService, {
        hasListenerOnHost: (port) => Effect.succeed(port === 3773),
      }),
    );
    return { state, layer };
  };

  it.effect("skips shutdown probes when Serve was unreachable and never claimed", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: () => true });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      yield* TestClock.adjust("30 seconds");
      const checks = state.serveStatusCalls;
      yield* Scope.close(scope, Exit.void);
      assert.equal(state.serveStatusCalls, checks);
    }),
  );

  it.effect.each(["status", "off"] as const)(
    "macOS shutdown finishes if the daemon hangs during Serve %s",
    (stallOnShutdown) =>
      Effect.gen(function* () {
        const { state, layer } = layerEmptyServePort({ stallOnShutdown });
        const scope = yield* Scope.make("sequential");
        yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(layer),
        );
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.isDefined(closing.pollUnsafe());
        yield* Fiber.join(closing);
        assert.equal(state.serveStatusCalls, 2);
        assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      }),
  );

  it.effect("manageTailscaleServe claims an empty Serve port after a failed startup read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
      assert.isNull(state.currentRoot);
    }),
  );

  it.effect("manageTailscaleServe retries after a transient startup configure failure", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeBg: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isFalse(published);
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("manageTailscaleServe publishes under the new name after a machine rename", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({});
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      state.machineName = "renamed.tail.ts.net";
      yield* TestClock.adjust(Duration.seconds(30));
      assert.deepEqual(state.routeNames, ["desktop.tail.ts.net", "renamed.tail.ts.net"]);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.serveBgCalls, 2, "a route under the current name is left alone");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  // regression: #55136 - setting the route again can fail (no Tailscale operator, Tailscale
  // still connecting) although the route a previous run left already reaches this server.
  it.effect("manageTailscaleServe counts a route already reaching this server as published", () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        layerMockSpawner((_command, args) => {
          if (args[0] === "status") return { stdout: tailscaleStatusJson };
          if (args[1] === "status") {
            return {
              stdout: JSON.stringify({
                TCP: { "8443": { HTTPS: true } },
                Web: {
                  "desktop.tail.ts.net:8443": {
                    Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
                  },
                },
              }),
            };
          }
          return { code: 1, stderr: "Access denied: serve config denied" };
        }),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 3773),
        }),
      );
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isTrue(published);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("manageTailscaleServe waits out a slow startup Serve status read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ serveStatusDelay: Duration.seconds(5) });
      const scope = yield* Scope.make("sequential");
      const fiber = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isTrue(yield* Fiber.join(fiber));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
