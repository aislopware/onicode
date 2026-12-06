// @effect-diagnostics nodeBuiltinImport:off -- real loopback servers exercise the node:http transport.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";

import { PublicAccess } from "../publicAccess/PublicAccess.ts";
import {
  isLoopbackLiteralHost,
  layer as safeHttpFetchLayer,
  make,
  makeNodeTransport,
  type ResolveHost,
  SafeHttpFetch,
  type SafeHttpTransport,
  type TransportResponse,
} from "./SafeHttpFetch.ts";

interface Scripted {
  readonly status?: number;
  readonly headers?: ReadonlyArray<readonly [string, string]>;
  readonly body?: Uint8Array | string;
}

/**
 * A fake connector: it resolves names through the agent's `lookup` exactly as `net.connect`
 * would (IP literals skip it) and records every connection it opens.
 */
const fakeNet = (
  dns: Readonly<Record<string, ReadonlyArray<string> | ReadonlyArray<ReadonlyArray<string>>>>,
  routes: (url: URL, method: string) => Scripted,
) => {
  const resolved: Array<string> = [];
  const connections: Array<{
    readonly url: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
  }> = [];
  const answers = new Map<string, number>();
  const resolve: ResolveHost = async (host) => {
    resolved.push(host);
    const entry = dns[host];
    if (entry === undefined) return [];
    // A list of lists answers each lookup of the name in turn (DNS rebinding).
    if (Array.isArray(entry[0])) {
      const turn = answers.get(host) ?? 0;
      answers.set(host, turn + 1);
      const lists = entry as ReadonlyArray<ReadonlyArray<string>>;
      return lists[Math.min(turn, lists.length - 1)]!;
    }
    return entry as ReadonlyArray<string>;
  };
  const transport: SafeHttpTransport = (request) =>
    new Promise<TransportResponse>((done, fail) => {
      const open = () => {
        connections.push({
          url: request.url.href,
          method: request.method,
          headers: request.headers,
        });
        const scripted = routes(request.url, request.method);
        const body = scripted.body ?? "";
        done({
          status: scripted.status ?? 200,
          statusText: "",
          headers: scripted.headers ?? [],
          body: NodeStream.Readable.from([
            typeof body === "string" ? Buffer.from(body) : Buffer.from(body),
          ]),
        });
      };
      const host = request.url.hostname.replace(/^\[|\]$/g, "");
      if (NodeNet.isIP(host) !== 0) return open();
      request.lookup(host, { all: true }, (error) => (error ? fail(error) : open()));
    });
  return { resolve, transport, resolved, connections };
};

const fetchWith = (net: ReturnType<typeof fakeNet>, ownPorts: ReadonlyArray<number> = []) =>
  make({
    resolve: net.resolve,
    transport: net.transport,
    ownPorts: () => ownPorts,
    ownAddresses: () => ["192.168.1.20"],
  });

const get = (url: string, headers: ReadonlyArray<readonly [string, string]> = []) => ({
  url,
  method: "GET",
  headers,
  maxBytes: 1024 * 1024,
});

const failureReason = <A, E extends { readonly reason?: string | undefined }>(
  exit: Exit.Exit<A, E>,
) => {
  if (Exit.isSuccess(exit)) return "success";
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?._tag === "Fail" ? (failure.error.reason ?? failure.error) : "defect";
};

describe("SafeHttpFetch addresses", () => {
  it.effect.each<readonly [string, string]>([
    ["http://169.254.169.254/latest/meta-data", "fetch_blocked_address"],
    ["https://169.254.169.254/", "fetch_blocked_address"],
    ["https://100.100.100.200/", "fetch_blocked_address"],
    ["https://[fd00:ec2::254]/", "fetch_blocked_address"],
    ["https://[fe80::1]/", "fetch_blocked_address"],
    ["https://0.0.0.0/", "fetch_blocked_address"],
    ["https://224.0.0.1/", "fetch_blocked_address"],
    ["https://[::ffff:169.254.169.254]/", "fetch_blocked_address"],
    ["https://[::ffff:127.0.0.1]/", "fetch_blocked_address"],
    ["https://[::ffff:a9fe:a9fe]/", "fetch_blocked_address"],
    ["ftp://example.com/", "fetch_scheme"],
    ["file:///etc/passwd", "fetch_scheme"],
    ["https://user:pass@example.com/", "fetch_scheme"],
    ["http://8.8.8.8/", "fetch_scheme"],
  ])("refuses %s with %s and opens no connection", ([url, reason]) =>
    Effect.gen(function* () {
      const net = fakeNet({}, () => ({}));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get(url)));
      expect(failureReason(exit)).toBe(reason);
      expect(net.connections).toEqual([]);
    }),
  );

  it.effect("refuses a name that resolves to loopback, before and at connect time", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "evil.test": ["127.0.0.1"] }, () => ({}));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("https://evil.test/")));
      expect(failureReason(exit)).toBe("fetch_blocked_address");
      expect(net.connections).toEqual([]);
    }),
  );

  it.effect("refuses DNS rebinding to a metadata address at connect time", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "rebind.test": [["93.184.216.34"], ["169.254.169.254"]] }, () => ({}));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("https://rebind.test/")));
      expect(failureReason(exit)).toBe("fetch_blocked_address");
      expect(net.resolved).toEqual(["rebind.test", "rebind.test"]);
      expect(net.connections).toEqual([]);
    }),
  );

  it.effect("refuses an http: name that rebinds from a private to a public address", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "nas.lan": [["192.168.1.5"], ["93.184.216.34"]] }, () => ({}));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("http://nas.lan/")));
      expect(failureReason(exit)).toBe("fetch_blocked_address");
      expect(net.connections).toEqual([]);
    }),
  );

  it.effect("allows https to public, private and tailnet names, and http to private ones", () =>
    Effect.gen(function* () {
      const net = fakeNet(
        {
          "example.com": ["93.184.216.34"],
          "nas.lan": ["192.168.1.5"],
          "box.tail.ts.net": ["100.101.102.103"],
        },
        () => ({ body: "ok" }),
      );
      const safe = fetchWith(net);
      for (const url of [
        "https://example.com/",
        "https://nas.lan/",
        "http://nas.lan:8080/",
        "http://box.tail.ts.net/",
        "http://10.0.0.7/",
      ]) {
        const response = yield* safe.fetch(get(url));
        expect(new TextDecoder().decode(response.body)).toBe("ok");
      }
      expect(net.connections.map((connection) => connection.url)).toHaveLength(5);
    }),
  );

  it.effect("refuses the Onicode server's own port on loopback and on this host's addresses", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "me.lan": ["192.168.1.20"] }, () => ({}));
      const safe = fetchWith(net, [4321]);
      for (const url of [
        "http://127.0.0.1:4321/mcp",
        "http://localhost:4321/",
        "http://[::1]:4321/",
        "http://192.168.1.20:4321/",
        "http://me.lan:4321/",
      ]) {
        expect(failureReason(yield* Effect.exit(safe.fetch(get(url))))).toBe("fetch_own_server");
      }
      expect(net.connections).toEqual([]);
    }),
  );

  it.effect("refuses the port Tailscale Serve fronts the server on, at this host's address", () =>
    Effect.gen(function* () {
      const net = fakeNet(
        { "me.tail1234.ts.net": ["100.101.102.103"], localhost: ["127.0.0.1"] },
        () => ({ body: "dev" }),
      );
      const safe = make({
        resolve: net.resolve,
        transport: net.transport,
        ownPorts: () => [4321],
        ownAddresses: () => ["100.101.102.103"],
        servePorts: () => [443],
      });
      for (const url of ["https://me.tail1234.ts.net/", "https://100.101.102.103/"]) {
        expect(failureReason(yield* Effect.exit(safe.fetch(get(url))))).toBe("fetch_own_server");
      }
      // Serve listens on the tailnet address only: loopback's 443 is another server.
      const local = yield* safe.fetch(get("https://localhost:443/"));
      expect(new TextDecoder().decode(local.body)).toBe("dev");
    }),
  );

  it.effect(
    "refuses a name that rebinds to this host on the server's own port at connect time",
    () =>
      Effect.gen(function* () {
        const net = fakeNet({ "rebind.test": [["93.184.216.34"], ["192.168.1.20"]] }, () => ({}));
        const safe = fetchWith(net, [4321]);
        const exit = yield* Effect.exit(safe.fetch(get("https://rebind.test:4321/")));
        expect(failureReason(exit)).toBe("fetch_own_server");
        expect(net.resolved).toEqual(["rebind.test", "rebind.test"]);
        expect(net.connections).toEqual([]);
        // Another port of the same address is not the server.
        const other = fakeNet({ "me.lan": ["192.168.1.20"] }, () => ({ body: "dev" }));
        const response = yield* fetchWith(other, [4321]).fetch(get("http://me.lan:3000/"));
        expect(new TextDecoder().decode(response.body)).toBe("dev");
      }),
  );

  it("treats only localhost, 127/8 and ::1 as loopback literals", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "127.0.0.1",
      "127.9.8.7",
      "[::1]",
      "localhost.",
    ]) {
      expect(isLoopbackLiteralHost(host)).toBe(true);
    }
    for (const host of [
      "foo.localhost",
      "0.0.0.0",
      "::ffff:127.0.0.1",
      "127.0.0.1.nip.io",
      "[::]",
    ]) {
      expect(isLoopbackLiteralHost(host)).toBe(false);
    }
  });
});

describe("SafeHttpFetch redirects", () => {
  it.effect("re-checks every hop and drops credentials across origins", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "a.test": ["93.184.216.34"], "b.test": ["93.184.216.35"] }, (url) =>
        url.hostname === "a.test" && url.pathname === "/start"
          ? { status: 302, headers: [["location", "/same"]] }
          : url.hostname === "a.test"
            ? { status: 301, headers: [["location", "https://b.test/next"]] }
            : { body: "done" },
      );
      const response = yield* fetchWith(net).fetch(
        get("https://a.test/start", [
          ["Authorization", "Bearer secret"],
          ["Cookie", "s=1"],
          ["Proxy-Authorization", "p"],
          ["X-Trace", "kept"],
        ]),
      );
      expect(response.redirected).toBe(true);
      expect(response.url).toBe("https://b.test/next");
      const [first, second, third] = net.connections;
      expect(first!.headers.authorization).toBe("Bearer secret");
      expect(second!.headers.authorization).toBe("Bearer secret");
      expect(third!.headers.authorization).toBeUndefined();
      expect(third!.headers.cookie).toBeUndefined();
      expect(third!.headers["proxy-authorization"]).toBeUndefined();
      expect(third!.headers["x-trace"]).toBe("kept");
    }),
  );

  it.effect("refuses a redirect hop to a metadata address", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, () => ({
        status: 302,
        headers: [["location", "http://169.254.169.254/latest"]],
      }));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("https://a.test/")));
      expect(failureReason(exit)).toBe("fetch_blocked_address");
      expect(net.connections).toHaveLength(1);
    }),
  );

  it.effect("never follows a redirect for a write", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, () => ({
        status: 303,
        headers: [["location", "https://a.test/after"]],
      }));
      const response = yield* fetchWith(net).fetch({
        url: "https://a.test/post",
        method: "POST",
        headers: [["content-type", "application/json"]],
        body: new TextEncoder().encode("{}"),
        maxBytes: 1024,
      });
      expect(response.status).toBe(303);
      expect(response.redirected).toBe(false);
      expect(response.headers).toContainEqual(["location", "https://a.test/after"]);
      expect(net.connections).toHaveLength(1);
    }),
  );

  it.effect("stops after five redirects", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, (url) => ({
        status: 302,
        headers: [["location", `/${Number(url.pathname.slice(1) || "0") + 1}`]],
      }));
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("https://a.test/")));
      assert.isTrue(Exit.isFailure(exit));
      expect(net.connections).toHaveLength(6);
    }),
  );

  it.effect(
    "returns a loopback 302 to a remote host unfollowed and never resolves it (canon 50 R4)",
    () =>
      Effect.gen(function* () {
        const net = fakeNet({ "example.com": ["93.184.216.34"] }, () => ({
          status: 302,
          headers: [["location", "https://example.com/"]],
        }));
        const response = yield* fetchWith(net).fetch(get("http://127.0.0.1:8080/"));
        expect(response.status).toBe(302);
        expect(response.redirected).toBe(false);
        expect(response.headers).toContainEqual(["location", "https://example.com/"]);
        expect(net.resolved).toEqual([]);
        expect(net.connections.map((connection) => connection.url)).toEqual([
          "http://127.0.0.1:8080/",
        ]);
      }),
  );

  it.effect("returns a redirect to an origin the caller did not admit unfollowed", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "approved.example": ["93.184.216.34"] }, (url) =>
        url.hostname === "approved.example" && url.pathname === "/start"
          ? { status: 302, headers: [["location", "/next"]] }
          : url.hostname === "approved.example"
            ? { status: 302, headers: [["location", "http://192.168.1.1/cgi-bin/reboot"]] }
            : { body: "router" },
      );
      const response = yield* fetchWith(net).fetch({
        ...get("https://approved.example/start"),
        admits: (url) => url.origin === "https://approved.example",
      });
      expect(response.status).toBe(302);
      expect(response.url).toBe("https://approved.example/next");
      expect(response.headers).toContainEqual(["location", "http://192.168.1.1/cgi-bin/reboot"]);
      expect(net.connections.map((connection) => connection.url)).toEqual([
        "https://approved.example/start",
        "https://approved.example/next",
      ]);
    }),
  );

  it.effect("returns a public 302 into a private or tailnet address unfollowed", () =>
    Effect.gen(function* () {
      for (const target of ["https://intranet.test/admin", "https://nas.tailnet.test/"]) {
        const net = fakeNet(
          {
            "a.test": ["93.184.216.34"],
            "intranet.test": ["10.0.0.5"],
            "nas.tailnet.test": ["100.70.0.9"],
          },
          (url) =>
            url.hostname === "a.test"
              ? { status: 302, headers: [["location", target]] }
              : { body: "inside" },
        );
        const response = yield* fetchWith(net).fetch(get("https://a.test/"));
        expect(response.status).toBe(302);
        expect(net.connections.map((connection) => connection.url)).toEqual(["https://a.test/"]);
      }
      // Inside the network, a hop to another private host is followed.
      const lan = fakeNet({ "nas.lan": ["192.168.1.5"], "nas2.lan": ["192.168.1.6"] }, (url) =>
        url.hostname === "nas.lan"
          ? { status: 302, headers: [["location", "https://nas2.lan/"]] }
          : { body: "nas2" },
      );
      const followed = yield* fetchWith(lan).fetch(get("https://nas.lan/"));
      expect(new TextDecoder().decode(followed.body)).toBe("nas2");
    }),
  );

  it.effect("refuses a public hop's next name that rebinds inside at connect time", () =>
    Effect.gen(function* () {
      const net = fakeNet(
        { "a.test": ["93.184.216.34"], "next.test": [["93.184.216.40"], ["10.0.0.9"]] },
        (url) =>
          url.hostname === "a.test"
            ? { status: 302, headers: [["location", "https://next.test/"]] }
            : { body: "inside" },
      );
      const exit = yield* Effect.exit(fetchWith(net).fetch(get("https://a.test/")));
      expect(failureReason(exit)).toBe("fetch_blocked_address");
      expect(net.connections.map((connection) => connection.url)).toEqual(["https://a.test/"]);
    }),
  );

  it.effect("returns a remote 302 into loopback unfollowed, whatever the caller admits", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, () => ({
        status: 302,
        headers: [["location", "http://127.0.0.1:9222/json/new"]],
      }));
      const response = yield* fetchWith(net).fetch(get("https://a.test/"));
      expect(response.status).toBe(302);
      expect(net.connections.map((connection) => connection.url)).toEqual(["https://a.test/"]);
    }),
  );

  it.effect("follows loopback hops but stops where a chain leaves loopback at hop 3", () =>
    Effect.gen(function* () {
      const chain: Record<string, string> = {
        "http://localhost:8001/": "http://127.0.0.1:8002/",
        "http://127.0.0.1:8002/": "http://[::1]:8003/",
        "http://[::1]:8003/": "https://example.com/four",
        "https://example.com/four": "https://example.com/five",
      };
      const net = fakeNet({ localhost: ["127.0.0.1"], "example.com": ["93.184.216.34"] }, (url) =>
        chain[url.href] === undefined
          ? { body: "end" }
          : { status: 302, headers: [["location", chain[url.href]!]] },
      );
      const response = yield* fetchWith(net).fetch(get("http://localhost:8001/"));
      expect(response.status).toBe(302);
      expect(response.redirected).toBe(true);
      expect(response.url).toBe("http://[::1]:8003/");
      expect(response.headers).toContainEqual(["location", "https://example.com/four"]);
      expect(net.resolved).toEqual(["localhost"]);
      expect(net.connections.map((connection) => connection.url)).toEqual([
        "http://localhost:8001/",
        "http://127.0.0.1:8002/",
        "http://[::1]:8003/",
      ]);
    }),
  );
});

describe("SafeHttpFetch bodies", () => {
  it.effect("decompresses gzip and enforces the cap on the decoded size", () =>
    Effect.gen(function* () {
      const plain = "x".repeat(4096);
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, () => ({
        headers: [["content-encoding", "gzip"]],
        body: NodeZlib.gzipSync(plain),
      }));
      const safe = fetchWith(net);
      const response = yield* safe.fetch({ ...get("https://a.test/"), maxBytes: 8192 });
      expect(new TextDecoder().decode(response.body)).toBe(plain);
      const over = yield* Effect.exit(safe.fetch({ ...get("https://a.test/"), maxBytes: 1000 }));
      expect(Exit.isFailure(over) && failureReason(over)).not.toBe("success");
    }),
  );

  it.effect("streams a body over the memory cap to a file, within the overflow cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-fetch-spill-" });
      const plain = "y".repeat(64 * 1024);
      const net = fakeNet({ "a.test": ["93.184.216.34"] }, () => ({
        headers: [["content-encoding", "gzip"]],
        body: NodeZlib.gzipSync(plain),
      }));
      const safe = fetchWith(net);
      let files = 0;
      const overflow = (maxBytes: number) => ({
        maxBytes,
        file: Effect.sync(() => `${dir}/body-${++files}`),
      });
      const spilled = yield* safe.fetch({
        ...get("https://a.test/"),
        maxBytes: 1000,
        overflow: overflow(128 * 1024),
      });
      expect(spilled.body.byteLength).toBe(0);
      expect(spilled.spilled).toEqual({ path: `${dir}/body-1`, bytes: plain.length });
      expect(yield* fs.readFileString(`${dir}/body-1`)).toBe(plain);
      const over = yield* Effect.exit(
        safe.fetch({ ...get("https://a.test/"), maxBytes: 1000, overflow: overflow(32 * 1024) }),
      );
      expect(failureReason(over)).not.toBe("success");
      expect(yield* fs.exists(`${dir}/body-2`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a compressed body whose connection resets fails instead of hanging", () =>
    Effect.gen(function* () {
      const source = new NodeStream.PassThrough();
      source.write(NodeZlib.gzipSync("x".repeat(100_000)).subarray(0, 64));
      const safe = make({
        resolve: async () => ["93.184.216.34"],
        ownPorts: () => [],
        transport: async () => {
          setImmediate(() =>
            source.destroy(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })),
          );
          return {
            status: 200,
            statusText: "",
            headers: [["content-encoding", "gzip"]],
            body: source,
          };
        },
      });
      const exit = yield* Effect.exit(safe.fetch(get("https://a.test/")));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("an interrupted read destroys the source stream", () =>
    Effect.gen(function* () {
      const source = new NodeStream.PassThrough();
      source.write("partial");
      let answer = () => {};
      const answered = new Promise<void>((done) => {
        answer = done;
      });
      const safe = make({
        resolve: async () => ["93.184.216.34"],
        ownPorts: () => [],
        transport: async () => {
          answer();
          return { status: 200, statusText: "", headers: [], body: source };
        },
      });
      const fiber = yield* Effect.forkChild(safe.fetch(get("https://a.test/")));
      yield* Effect.promise(() => answered);
      yield* Fiber.interrupt(fiber);
      expect(source.destroyed).toBe(true);
    }),
  );
});

describe("SafeHttpFetch npm profile", () => {
  const npmGet = (net: ReturnType<typeof fakeNet>, url: string) =>
    fetchWith(net)
      .httpClient("npm")
      .get(url)
      .pipe(Effect.flatMap((response) => response.text));

  it.effect("reaches the registry and follows a redirect to another public https host", () =>
    Effect.gen(function* () {
      const net = fakeNet(
        { "registry.npmjs.org": ["104.16.1.34"], "cdn.test": ["93.184.216.34"] },
        (url) =>
          url.hostname === "registry.npmjs.org"
            ? { status: 302, headers: [["location", "https://cdn.test/yaml.tgz"]] }
            : { body: "tarball" },
      );
      expect(yield* npmGet(net, "https://registry.npmjs.org/yaml/-/yaml.tgz")).toBe("tarball");
    }),
  );

  it.effect.each([
    "https://10.0.0.5/pkg.tgz",
    "https://127.0.0.1/pkg.tgz",
    "https://lan.test/pkg.tgz",
    "http://cdn.test/pkg.tgz",
  ])("refuses a registry redirect to %s", (target) =>
    Effect.gen(function* () {
      const net = fakeNet(
        {
          "registry.npmjs.org": ["104.16.1.34"],
          "lan.test": ["192.168.1.9"],
          "cdn.test": ["93.184.216.34"],
        },
        (url) =>
          url.hostname === "registry.npmjs.org"
            ? { status: 302, headers: [["location", target]] }
            : { body: "tarball" },
      );
      const exit = yield* Effect.exit(npmGet(net, "https://registry.npmjs.org/pkg"));
      assert.isTrue(Exit.isFailure(exit));
      expect(net.connections).toHaveLength(1);
    }),
  );

  it.effect("refuses a first request that is not the registry", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "cdn.test": ["93.184.216.34"] }, () => ({ body: "x" }));
      const exit = yield* Effect.exit(npmGet(net, "https://cdn.test/pkg"));
      assert.isTrue(Exit.isFailure(exit));
      expect(net.connections).toEqual([]);
    }),
  );
});

describe("SafeHttpFetch mcp profile", () => {
  it.effect("returns a redirect without following it, and sends configured headers as given", () =>
    Effect.gen(function* () {
      const net = fakeNet({ "mcp.test": ["93.184.216.34"], "nas.lan": ["192.168.1.5"] }, (url) =>
        url.hostname === "mcp.test"
          ? { status: 307, headers: [["location", "https://elsewhere.test/"]] }
          : { body: "{}" },
      );
      const client = fetchWith(net).httpClient("mcp");
      const response = yield* client.get("https://mcp.test/mcp");
      expect(response.status).toBe(307);
      const lan = yield* client.get("http://nas.lan/mcp", {
        headers: { authorization: "Bearer configured" },
      });
      expect(lan.status).toBe(200);
      expect(net.connections.map((connection) => connection.url)).toEqual([
        "https://mcp.test/mcp",
        "http://nas.lan/mcp",
      ]);
      expect(net.connections[1]!.headers.authorization).toBe("Bearer configured");
    }),
  );
});

describe("SafeHttpFetch over real loopback sockets", () => {
  const listen = (handler: NodeHttp.RequestListener) =>
    Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>((done) => {
            const server = NodeHttp.createServer(handler);
            server.listen(0, "127.0.0.1", () =>
              done({ server, port: (server.address() as NodeNet.AddressInfo).port }),
            );
          }),
      ),
      ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
    );

  it.live("follows localhost to 127.0.0.1 and refuses to leave loopback", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<Readonly<Record<string, string | ReadonlyArray<string> | undefined>>> =
          [];
        const target = yield* listen((request, response) => {
          seen.push(request.headers);
          response.end("target");
        });
        const start = yield* listen((_request, response) => {
          response.writeHead(302, { location: `http://127.0.0.1:${target.port}/end` }).end();
        });
        const leaves = yield* listen((_request, response) => {
          response.writeHead(302, { location: "https://example.com/" }).end();
        });
        const resolved: Array<string> = [];
        const node = makeNodeTransport();
        yield* Effect.addFinalizer(() => Effect.sync(node.close));
        const safe = make({
          resolve: async (host) => {
            resolved.push(host);
            return host === "localhost" ? ["127.0.0.1"] : ["93.184.216.34"];
          },
          transport: node.transport,
          ownPorts: () => [],
        });
        const followed = yield* safe.fetch(
          get(`http://localhost:${start.port}/`, [["authorization", "Bearer x"]]),
        );
        expect(new TextDecoder().decode(followed.body)).toBe("target");
        expect(followed.redirected).toBe(true);
        expect(seen[0]!.authorization).toBeUndefined();
        expect(seen[0]!["user-agent"]).toBe("Onicode-code-mode");

        const kept = yield* safe.fetch(get(`http://127.0.0.1:${leaves.port}/`));
        expect(kept.status).toBe(302);
        expect(kept.redirected).toBe(false);
        expect(resolved).toEqual(["localhost"]);

        const own = yield* Effect.exit(
          make({ transport: node.transport, ownPorts: () => [target.port] }).fetch(
            get(`http://127.0.0.1:${target.port}/`),
          ),
        );
        expect(failureReason(own)).toBe("fetch_own_server");
      }),
    ),
  );

  it.live("serves the httpClient's streamed body", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* listen((_request, response) => response.end("streamed"));
        const node = makeNodeTransport();
        yield* Effect.addFinalizer(() => Effect.sync(node.close));
        const client = make({ transport: node.transport, ownPorts: () => [] }).httpClient("mcp");
        const text = yield* HttpClient.get(`http://127.0.0.1:${server.port}/`).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.flatMap((response) => response.text),
        );
        expect(text).toBe("streamed");
      }),
    ),
  );

  it.live("refuses the loopback listener Funnel forwards to", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const listener = yield* listen((_request, response) => response.end("public"));
        const publicAccess = Layer.succeed(
          PublicAccess,
          PublicAccess.of({
            origin: Effect.succeed(null),
            webhookOrigin: Effect.succeed(null),
            webhookOrigins: Stream.empty,
            changes: Stream.empty,
            set: () => Effect.void,
            listenerPort: () => listener.port,
            setListenerPort: () => Effect.void,
          }),
        );
        const safe = yield* SafeHttpFetch.pipe(
          Effect.provide(safeHttpFetchLayer.pipe(Layer.provide(publicAccess))),
        );
        const exit = yield* Effect.exit(safe.fetch(get(`http://127.0.0.1:${listener.port}/`)));
        expect(failureReason(exit)).toBe("fetch_own_server");
      }),
    ),
  );
});
