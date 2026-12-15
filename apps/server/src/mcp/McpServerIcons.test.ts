// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as McpServerIcons from "./McpServerIcons.ts";
import { faviconCandidates, redirectAllowed } from "./McpServerIcons.ts";

it("looks for a favicon at the server's own address, then its registrable domain", () => {
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co/favicon.ico",
    "https://axiom.co/favicon.ico",
  ]);
  // Never a public suffix such as co.uk.
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.example.co.uk/mcp")), [
    "https://mcp.example.co.uk/favicon.ico",
    "https://example.co.uk/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://example.com:8443/mcp")), [
    "https://example.com:8443/favicon.ico",
    "https://example.com/favicon.ico",
  ]);
  // A local server's own port, not whatever listens on port 80.
  assert.deepStrictEqual(faviconCandidates(new URL("http://localhost:3000/mcp")), [
    "http://localhost:3000/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("http://app.localhost:3000/mcp")), [
    "http://app.localhost:3000/favicon.ico",
  ]);
  // A hosting platform's shared domain belongs to none of its customers.
  assert.deepStrictEqual(faviconCandidates(new URL("https://my-mcp.vercel.app/mcp")), [
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://api.my-mcp.vercel.app/mcp")), [
    "https://api.my-mcp.vercel.app/favicon.ico",
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
});

it("follows a redirect only within the same origin", () => {
  const local = new URL("http://127.0.0.1:3000/favicon.ico");
  assert.isTrue(redirectAllowed(local, new URL("http://127.0.0.1:3000/static/icon.png")));
  assert.isFalse(redirectAllowed(local, new URL("http://127.0.0.1:8080/admin")));
  const remote = new URL("https://mcp.example.com/favicon.ico");
  assert.isTrue(redirectAllowed(remote, new URL("https://mcp.example.com/static/icon.png")));
  // Another site's name could resolve to a private address.
  assert.isFalse(redirectAllowed(remote, new URL("https://cdn.example.net/icon.png")));
  assert.isFalse(redirectAllowed(remote, new URL("https://127.0.0.1/admin")));
});

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** An MCP server that advertises its icon only to a signed-in client, and serves a favicon. */
const iconServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            if (request.url === "/favicon.ico") {
              response.writeHead(200, { "content-type": "image/x-icon" });
              return response.end("ico");
            }
            if (request.headers.authorization !== "Bearer oni-token") {
              response.writeHead(401);
              return response.end();
            }
            if (request.method !== "POST") {
              response.writeHead(405);
              return response.end();
            }
            const message = JSON.parse(body) as { id?: number; method: string };
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  serverInfo: { name: "notes", version: "1", icons: [{ src: PIXEL }] },
                },
              }),
            );
          });
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() });
        });
      }),
  ),
  (server) => Effect.sync(server.close),
);

it.effect("asks a signed-in server for its advertised icon, and falls back to its favicon", () =>
  Effect.gen(function* () {
    const { url } = yield* iconServer;
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.isTrue(Option.isNone(yield* icons.peekCached(url, true)));
    assert.strictEqual(yield* icons.iconFor(url, { authorization: "Bearer oni-token" }), PIXEL);
    assert.deepStrictEqual(yield* icons.peekCached(url, true), Option.some(PIXEL));
    assert.strictEqual(
      yield* icons.iconFor(url),
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
    assert.deepStrictEqual(
      yield* icons.peekCached(url, false),
      Option.some(`data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.effect("uses seeded advertised icon without opening a second MCP handshake", () =>
  Effect.gen(function* () {
    const icons = yield* McpServerIcons.McpServerIcons;
    // Unreachable port: if iconFor tried an MCP initialize handshake it would fail and return undefined.
    const url = "http://127.0.0.1:1/mcp";
    yield* icons.seedAdvertised(url, PIXEL, "server-a");
    assert.strictEqual(yield* icons.iconFor(url, { authorization: "Bearer a" }, "server-a"), PIXEL);
    // Distinct server configuration sharing the same URL must not inherit another scope's seed.
    assert.strictEqual(
      yield* icons.iconFor(url, { authorization: "Bearer b" }, "server-b"),
      undefined,
    );
  }).pipe(Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer)))),
);

it.effect("cleans up singleflight state on defect so waiting callers never deadlock", () =>
  Effect.gen(function* () {
    let calls = 0;
    const flakyHttp = Layer.succeed(HttpClient.HttpClient, {
      execute: () =>
        Effect.suspend(() => {
          calls += 1;
          if (calls === 1) return Effect.die(new Error("boom"));
          return Effect.fail(new Error("offline") as never);
        }),
    } as unknown as HttpClient.HttpClient);
    const icons = yield* McpServerIcons.McpServerIcons.pipe(
      Effect.provide(McpServerIcons.layer.pipe(Layer.provide(flakyHttp))),
    );
    const url = "https://defect.example/mcp";
    const [first, second] = yield* Effect.all(
      [icons.iconFor(url).pipe(Effect.exit), icons.iconFor(url).pipe(Effect.exit)],
      { concurrency: "unbounded" },
    );
    assert.isTrue(Exit.isFailure(first) || Exit.isSuccess(first));
    assert.isTrue(Exit.isSuccess(second));
  }),
);
