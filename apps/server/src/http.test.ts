import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { ASSET_ROUTE_PREFIX } from "./assets/AssetAccess.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  issueAttachmentUploadUrl,
} from "./assets/AttachmentUpload.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as DocumentText from "./provider/DocumentText.ts";

import {
  injectMcpAppCsp,
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
} from "@onicode/shared/mcpApp";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_HEADER,
} from "@onicode/contracts";
import { layerOtlpSerialization } from "@onicode/shared/observability";
import {
  DESKTOP_READINESS_PROOF_PATH,
  isValidDesktopReadinessProof,
} from "@onicode/shared/desktopReadinessProof";
import { FILE_PREVIEW_SCROLL_SCRIPT, injectHtmlRenderBootstrap } from "@onicode/shared/htmlRender";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";

import { assetResponseHeaders, assetFileResponse, downloadContentDisposition } from "./http.ts";
import * as ServerHttp from "./http.ts";

describe("MCP app asset responses", () => {
  it.effect(
    "transforms existing snapshots only with explicit render intent and fresh metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-mcp-theme-" });
        const file = path.join(directory, "app.html");
        const html = injectMcpAppCsp(
          "<html><head><script>vendor()</script></head><body>☃</body></html>",
          undefined,
        );
        yield* fs.writeFileString(file, html);
        const proof = "document-proof";
        const asset = {
          path: file,
          mimeType: "text/html",
          renderIntent: "mcp-app" as const,
          mcpAppDocumentProof: proof,
        };
        for (const method of ["GET", "HEAD"] as const) {
          const response = HttpServerResponse.toWeb(
            yield* assetFileResponse(asset, "bytes=0-1", undefined, method, true),
          );
          const expected = injectMcpAppDocumentBootstrap(
            injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(html)),
            proof,
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-length")).toBe(
            String(new TextEncoder().encode(expected).byteLength),
          );
          expect(response.headers.get("etag")).toBeNull();
          expect(response.headers.get("last-modified")).toBeNull();
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(response.headers.get("referrer-policy")).toBe("no-referrer");
          expect(response.headers.get("content-security-policy")).toBe(
            "sandbox allow-scripts allow-forms allow-popups allow-downloads",
          );
          expect(yield* Effect.promise(() => response.text())).toBe(
            method === "HEAD" ? "" : expected,
          );
        }
        const fetched = HttpServerResponse.toWeb(yield* assetFileResponse(asset));
        expect(yield* Effect.promise(() => fetched.text())).not.toContain(proof);
        for (const download of [false, true]) {
          const response = HttpServerResponse.toWeb(
            yield* assetFileResponse({
              path: file,
              mimeType: "text/html",
              download,
              ...(download ? { renderIntent: "mcp-app" as const } : {}),
            }),
          );
          expect(yield* Effect.promise(() => response.text())).toBe(html);
        }
      }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("serves snapshots under the current CSP with the domains they declared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-mcp-csp-" });
      const file = path.join(directory, "app.html");
      const page = "<!DOCTYPE html><html><body>app</body></html>";
      const ownPolicy = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="script-src 'none'; connect-src https://api.example.com"><body>app</body>`;
      const csp = {
        connectDomains: ["https://api.example.com"],
        resourceDomains: ["https://cdn.example.com", "https://*.fonts.example.com"],
        frameDomains: ["https://embed.example.com"],
        baseUriDomains: ["https://example.com"],
      };
      // Snapshots captured before blob: frames were allowed.
      const old = (html: string) =>
        html
          .replace("frame-src blob: ", "frame-src ")
          .replace("frame-src blob:", "frame-src 'none'");
      for (const [stored, current] of [
        [old(injectMcpAppCsp(page, csp)), injectMcpAppCsp(page, csp)],
        [old(injectMcpAppCsp(page, undefined)), injectMcpAppCsp(page, undefined)],
        // A capture without a stored policy, or with one Onicode did not write, gets the strictest
        // one ahead of its own.
        [page, injectMcpAppCsp(page, undefined)],
        [ownPolicy, injectMcpAppCsp(ownPolicy, undefined)],
      ] as const) {
        yield* fs.writeFileString(file, stored);
        const response = HttpServerResponse.toWeb(
          yield* assetFileResponse({ path: file, mimeType: "text/html", renderIntent: "mcp-app" }),
        );
        expect(yield* Effect.promise(() => response.text())).toBe(
          injectMcpAppDocumentBootstrap(
            injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(current)),
          ),
        );
      }
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("workspace page preview responses", () => {
  it.effect("append the scroll script only to inline HTML previews", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-file-preview-" });
      const page = path.join(directory, "report.html");
      const style = path.join(directory, "report.css");
      const html = "<!doctype html><html><body>☃</body></html>";
      yield* fs.writeFileString(page, html);
      yield* fs.writeFileString(style, "body{}");
      const read = (asset: Parameters<typeof assetFileResponse>[0]) =>
        assetFileResponse(asset).pipe(
          Effect.flatMap((response) =>
            Effect.promise(() => HttpServerResponse.toWeb(response).text()),
          ),
        );
      const response = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: page, renderIntent: "file-preview" }, "bytes=0-1"),
      );
      const expected = html + FILE_PREVIEW_SCROLL_SCRIPT;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe(
        String(new TextEncoder().encode(expected).byteLength),
      );
      expect(yield* Effect.promise(() => response.text())).toBe(expected);
      expect(yield* read({ path: page, renderIntent: "file-preview", download: true })).toBe(html);
      expect(yield* read({ path: page })).toBe(html);
      expect(yield* read({ path: style, renderIntent: "file-preview" })).toBe("body{}");
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("HTML render responses", () => {
  it.effect("serve a render published with an older bootstrap with the current one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-html-render-" });
      const file = path.join(directory, "render.html");
      const read = (
        asset: Parameters<typeof assetFileResponse>[0],
        range?: string,
        method: "GET" | "HEAD" = "GET",
      ) =>
        assetFileResponse(asset, range, undefined, method).pipe(
          Effect.map(HttpServerResponse.toWeb),
          Effect.flatMap((response) =>
            Effect.promise(async () => ({ response, body: await response.text() })),
          ),
        );
      const render = { path: file, mimeType: "text/html", renderIntent: "html-render" } as const;
      // The longer page outgrows the scanned head, so its tail streams from the file.
      for (const content of ["☃", "☃".repeat(600_000)]) {
        const current = injectHtmlRenderBootstrap(
          `<!-- ☃ --><html><head><title>Ünïcode</title></head><body>${content}</body></html>`,
        );
        for (const id of ["oni-theme", "t3-theme"]) {
          const stored = current.replace(
            /<style id="oni-theme">[\s\S]*?<\/script>/,
            `<style id="${id}">:root{}</style><script>(function(){var s=document.getElementById("${id}"),n=0;})();</script>`,
          );
          expect(stored).not.toBe(current);
          yield* fs.writeFileString(file, stored);
          for (const method of ["GET", "HEAD"] as const) {
            const { response, body } = yield* read(render, undefined, method);
            expect(body).toBe(method === "HEAD" ? "" : current);
            expect(response.headers.get("content-length")).toBe(
              String(new TextEncoder().encode(current).byteLength),
            );
          }
          expect((yield* read(render, "bytes=0-1")).response.status).toBe(200);
          expect((yield* read({ path: file, mimeType: "text/html" })).body).toBe(stored);
        }
        yield* fs.writeFileString(file, current);
        expect((yield* read(render, "bytes=0-1")).response.status).toBe(206);
      }
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("API CORS", () => {
  it("accepts protocol negotiation with bearer headers from any origin", async () => {
    const layerRoute = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", "/api/environment", HttpServerResponse.empty());
      }),
    );
    const layerApp = Layer.merge(layerRoute, ServerHttp.layerApiCors).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "http-cors-test-" })),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });

    try {
      const response = await handler(
        new Request("https://backend.example/api/environment", {
          method: "OPTIONS",
          headers: {
            origin: "https://client.example",
            "access-control-request-method": "GET",
            "access-control-request-headers": [
              ORCHESTRATION_PROTOCOL_HEADER,
              "authorization",
              "range",
            ].join(", "),
          },
        }),
      );

      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      const allowedHeaders = new Set(
        (response.headers.get("access-control-allow-headers") ?? "")
          .split(",")
          .map((header) => header.trim().toLowerCase()),
      );
      expect(allowedHeaders.has(ORCHESTRATION_PROTOCOL_HEADER)).toBe(true);
      expect(allowedHeaders.has("authorization")).toBe(true);
      expect(allowedHeaders.has("range")).toBe(true);

      const get = await handler(
        new Request("https://backend.example/api/environment", {
          method: "GET",
          headers: { origin: "https://client.example" },
        }),
      );
      const exposedHeaders = new Set(
        (get.headers.get("access-control-expose-headers") ?? "")
          .split(",")
          .map((header) => header.trim().toLowerCase()),
      );
      expect(exposedHeaders.has("accept-ranges")).toBe(true);
      expect(exposedHeaders.has("content-range")).toBe(true);

      // Desktop strips its Origin on requests to remote servers.
      for (const method of ["GET", "OPTIONS"]) {
        const originless = await handler(
          new Request("https://backend.example/api/environment", { method }),
        );
        expect(originless.headers.get("access-control-allow-origin")).toBe("*");
        expect(originless.headers.get("access-control-allow-credentials")).toBeNull();
      }
    } finally {
      await dispose();
    }
  });
});

describe("signed routes", () => {
  it.live("serve a token only after the prefix's slash", () =>
    Effect.gen(function* () {
      const { relativeUrl } = yield* issueAttachmentUploadUrl({
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 6,
      });
      const post = (url: string) =>
        HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.bodyUint8Array(new Uint8Array(6), "image/png"),
          ),
        ).pipe(Effect.map((response) => response.status));
      const token = relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      expect(yield* post(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX};${token}`)).toBe(404);
      expect(yield* post(relativeUrl)).not.toBe(404);
    }).pipe(
      Effect.provide(
        HttpRouter.serve(ServerHttp.layerAttachmentUploadRoute, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(AssetSigner.layer),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "oni-signed-routes-" }),
          ),
          Layer.provideMerge(DocumentText.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

describe("untraced requests", () => {
  it.effect("keeps signed URLs out of HTTP server spans and request logs", () =>
    Effect.gen(function* () {
      const serverSpans: Array<string> = [];
      const loggedUrls: Array<unknown> = [];
      const layerTracer = Layer.succeed(
        Tracer.Tracer,
        Tracer.make({
          span: (options) => {
            if (options.kind === "server") serverSpans.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        }),
      );
      const layerLogger = Logger.layer(
        [
          Logger.make(({ fiber }) => {
            const url = fiber.getRef(References.CurrentLogAnnotations)["http.url"];
            if (url !== undefined) loggedUrls.push(url);
          }),
        ],
        { mergeWithExisting: false },
      );
      const layerRoutes = Layer.effectDiscard(
        Effect.gen(function* () {
          const router = yield* HttpRouter.HttpRouter;
          yield* router.add("GET", `${ASSET_ROUTE_PREFIX}/*`, HttpServerResponse.empty());
          yield* router.add(
            "POST",
            `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
            HttpServerResponse.empty(),
          );
          yield* router.add("GET", "/api/environment", HttpServerResponse.empty());
          yield* router.add("POST", "/api/hooks/:hookId/:token", HttpServerResponse.empty());
        }),
      ).pipe(Layer.provide(ServerHttp.layerUnloggedSignedRequests));
      const services = yield* Layer.build(
        HttpRouter.serve(layerRoutes, { disableListenLog: true }).pipe(
          ServerHttp.withUntracedRequests,
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(layerTracer),
          Layer.provide(layerLogger),
        ),
      );
      const client = Context.get(services, HttpClient.HttpClient);

      // Each URL is a bearer credential: url.full, url.path and http.url would carry it.
      for (const request of [
        HttpClientRequest.get(`${ASSET_ROUTE_PREFIX}/payload.signature/image.png`),
        HttpClientRequest.get(`${ASSET_ROUTE_PREFIX}/payload.signature/image.png?v=1`),
        HttpClientRequest.post(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/payload.signature`),
        HttpClientRequest.post(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/payload.signature?v=1`),
        HttpClientRequest.head(`${ASSET_ROUTE_PREFIX}/payload.signature/image.png`),
        // Spellings the router still matches: repeated slashes, other case, encoded letters.
        HttpClientRequest.get("/api//assets/payload.signature/image.png"),
        HttpClientRequest.get("/API/Assets/payload.signature/image.png"),
        HttpClientRequest.get("/api/%61ssets/payload.signature/image.png"),
        // The router ends the path at `;`, so a malformed escape after it still matches.
        HttpClientRequest.get("/api/%61ssets/payload.signature/image.png;%ZZ"),
        // `;` ends the path, so the bare prefix's fallback route takes these.
        HttpClientRequest.get(`${ASSET_ROUTE_PREFIX};payload.signature/image.png`),
        HttpClientRequest.post(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX};payload.signature`),
        // The router decodes UTF-8 before lowering case, and the Kelvin sign lowers to `k`.
        HttpClientRequest.post("/api/hoo%E2%84%AAs/hook/token"),
      ]) {
        expect((yield* client.execute(request)).status).toBe(204);
      }
      expect(serverSpans).toEqual([]);
      expect(loggedUrls).toEqual([]);
      // Absolute-form targets Node could not parse reach the router as written; it drops the origin.
      for (const url of [
        "http://:1/api/hooks/hook/token",
        "http://bad:99999/api/hooks/hook/token",
      ]) {
        const request = HttpServerRequest.fromWeb(new Request("http://box.example/")).modify({
          url,
        });
        expect(ServerHttp.isUntracedRequest(request)).toBe(true);
      }

      expect((yield* client.execute(HttpClientRequest.get("/api/environment"))).status).toBe(204);
      expect(serverSpans).toEqual(["GET"]);
      expect(loggedUrls).toEqual(["/api/environment"]);

      for (const path of [
        `${ASSET_ROUTE_PREFIX}-other/file`,
        `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}-other/token`,
      ]) {
        expect((yield* client.execute(HttpClientRequest.get(path))).status).toBe(404);
      }
      expect(serverSpans).toEqual(["GET", "GET", "GET"]);
      expect(loggedUrls).toHaveLength(3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("browser trace export", () => {
  it.effect("keeps the collector URL's credentials out of the failed-export log", () =>
    Effect.gen(function* () {
      const otlpTracesUrl =
        "https://user:url-password@collector.example/v1/traces?auth=query-secret";
      const logs: Array<string> = [];
      const requestedUrls: Array<string> = [];
      const config = yield* ServerConfig.ServerConfig;
      const route = yield* HttpRouter.toHttpEffect(ServerHttp.layerOtlpTracesProxyRoute);
      const response = yield* route.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://backend.example/api/observability/v1/traces", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ resourceSpans: [] }),
            }),
          ),
        ),
        Effect.provide([
          ServerConfig.layer({ ...config, otlpTracesUrl }),
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: AuthSessionId.make("otlp-test"),
                subject: "otlp-test",
                method: "bearer-access-token",
                scopes: [AuthOrchestrationOperateScope],
              }),
          }),
          Layer.mock(BrowserTraceCollector.BrowserTraceCollector, { record: () => Effect.void }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requestedUrls.push(request.url);
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
              );
            }),
          ),
          layerOtlpSerialization("http/json"),
          Logger.layer([
            Logger.make(({ message }) => logs.push(NodeUtil.inspect(message, { depth: null }))),
          ]),
        ]),
      );

      expect(response.status).toBe(502);
      expect(requestedUrls).toEqual([otlpTracesUrl]);
      const logged = logs.join("\n");
      expect(logged).toContain("Failed to export browser OTLP traces");
      expect(logged).not.toContain("url-password");
      expect(logged).not.toContain("query-secret");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "http-otlp-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

describe("desktop readiness proof", () => {
  // Request handlers read these from the app's own context.
  const serveRoute = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          ServerHttp.layerDesktopReadinessProofRoute.pipe(
            Layer.provideMerge(
              Layer.effect(
                ServerConfig.ServerConfig,
                Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...overrides })),
              ).pipe(
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "http-readiness-test-" }),
                ),
              ),
            ),
            Layer.provideMerge(NodeCrypto.layerMac),
            Layer.provide(NodeServices.layer),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(() => dispose()),
    ).pipe(
      Effect.map(
        ({ handler }) =>
          (query: string) =>
            Effect.promise(() =>
              handler(
                new Request(`http://172.20.84.98:3773${DESKTOP_READINESS_PROOF_PATH}${query}`),
              ),
            ),
      ),
    );

  it.effect("answers a challenge with a proof bound to the launch's readiness secret", () =>
    Effect.gen(function* () {
      const get = yield* serveRoute({ desktopReadinessSecret: "launch-secret" });

      const response = yield* get("?challenge=abc123");
      const proof = yield* Effect.promise(() => response.text());

      expect(response.status).toBe(200);
      expect(yield* isValidDesktopReadinessProof("launch-secret", "abc123", proof)).toBe(true);
      expect(yield* isValidDesktopReadinessProof("launch-secret", "other", proof)).toBe(false);
      expect(yield* isValidDesktopReadinessProof("another-launch", "abc123", proof)).toBe(false);
      expect(proof).not.toContain("launch-secret");

      expect((yield* get("")).status).toBe(404);
      expect((yield* get(`?challenge=${"a".repeat(129)}`)).status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layerMac)),
  );
});

const layerFileResponse = Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer);

describe("video asset byte ranges", () => {
  it.effect("streams exactly the requested bytes and leaves full downloads intact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oni-video-range-" });
      const file = path.join(directory, "clip.mp4");
      yield* fs.writeFileString(file, "0123456789");
      const asset = { path: file, mimeType: "video/mp4" };
      for (const [header, expected, contentRange] of [
        ["bytes=0-1", "01", "bytes 0-1/10"],
        ["bytes=4-", "456789", "bytes 4-9/10"],
        ["bytes=-3", "789", "bytes 7-9/10"],
        ["bytes=-999999999999999999999999", "0123456789", "bytes 0-9/10"],
        ["bytes=8-999999999999999999999999", "89", "bytes 8-9/10"],
      ] as const) {
        const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(206);
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("content-range")).toBe(contentRange);
        expect(response.headers.get("content-length")).toBe(String(expected.length));
        expect(yield* Effect.promise(() => response.text())).toBe(expected);
      }
      for (const header of [
        undefined,
        "items=0-1",
        "bytes=0-1,4-5",
        "bytes=8-2",
        "bytes=-",
        "bytes=bad",
      ]) {
        const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.text())).toBe("0123456789");
      }
      const conditional = HttpServerResponse.toWeb(
        yield* assetFileResponse(asset, "bytes=0-1", '"old-etag"'),
      );
      expect(conditional.status).toBe(200);
      expect(yield* Effect.promise(() => conditional.text())).toBe("0123456789");
      const uppercase = HttpServerResponse.toWeb(
        yield* assetFileResponse({ ...asset, mimeType: "Video/MP4" }, "bytes=0-1"),
      );
      expect(uppercase.status).toBe(206);
      expect(yield* Effect.promise(() => uppercase.text())).toBe("01");
      const image = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: file, mimeType: "image/png" }, "bytes=0-1"),
      );
      expect(image.status).toBe(206);
      expect(image.headers.get("accept-ranges")).toBe("bytes");
      expect(yield* Effect.promise(() => image.text())).toBe("01");
      for (const mimeType of ["text/plain", "text/csv", "application/octet-stream"]) {
        for (const [range, expected, status] of [
          ["bytes=2-5", "2345", 206],
          ["bytes=-3", "789", 206],
          ["bytes=10-", "", 416],
        ] as const) {
          const result = HttpServerResponse.toWeb(
            yield* assetFileResponse({ path: file, mimeType }, range),
          );
          expect(result.status).toBe(status);
          expect(yield* Effect.promise(() => result.text())).toBe(expected);
        }
      }
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("assetResponseHeaders", () => {
  it("sandboxes SVG and other XML assets", () => {
    expect(assetResponseHeaders("/attachments/user-image.svg")).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    expect(assetResponseHeaders("/attachments/user-image.SVG")).toHaveProperty(
      "Content-Security-Policy",
    );
    for (const name of ["page.xhtml", "page.XHT", "feed.xml", "sheet.xsl", "feed.rss"]) {
      expect(assetResponseHeaders(`/workspace/${name}`)).toHaveProperty(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
    }
    expect(assetResponseHeaders("/workspace/photo.png")).not.toHaveProperty(
      "Content-Security-Policy",
    );
  });

  it("chooses the sandbox from the same type it serves", () => {
    for (const name of ["page.html", "page.HTM", "page.shtml"]) {
      expect(assetResponseHeaders(`/workspace/${name}`)).toMatchObject({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
      });
    }
    expect(assetResponseHeaders("/workspace/page.xhtml")).toMatchObject({
      "Content-Type": "application/xhtml+xml",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
    expect(assetResponseHeaders("/workspace/report.docx")).toHaveProperty(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(assetResponseHeaders("/attachments/upload.bin")).toHaveProperty(
      "Content-Type",
      "application/octet-stream",
    );
  });
  it("serves inline attachment documents with their declared mime type", () => {
    expect(
      assetResponseHeaders("/attachments/upload.bin", { mimeType: "application/pdf" }),
    ).toMatchObject({
      "Content-Type": "application/pdf",
    });
    expect(
      assetResponseHeaders("/attachments/upload.bin", { mimeType: "text/html" }),
    ).toMatchObject({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
    });
  });

  it("serves the real filename and mime type when the claims carry them", () => {
    expect(
      assetResponseHeaders("/attachments/thread-1-abc-pdf.pdf", {
        download: true,
        fileName: "Q3 report.pdf",
        mimeType: "application/pdf",
      }),
    ).toMatchObject({
      "Content-Disposition": 'attachment; filename="Q3 report.pdf"',
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/pdf",
    });
  });

  it("keeps renderable mime types as octet-stream downloads", () => {
    for (const mimeType of [
      "text/html",
      "text/xml",
      "image/svg+xml",
      "application/xhtml+xml",
      "application/rss+xml",
      "APPLICATION/XML",
      "IMAGE/SVG+XML",
      "application/xml-dtd",
      "application/xml-external-parsed-entity",
      "not a mime",
    ]) {
      expect(
        assetResponseHeaders("/attachments/upload.bin", { download: true, mimeType }),
      ).toHaveProperty("Content-Type", "application/octet-stream");
    }
  });
});

describe("downloadContentDisposition", () => {
  it("quotes plain names and strips quotes and control characters", () => {
    expect(downloadContentDisposition("report.pdf")).toBe('attachment; filename="report.pdf"');
    expect(downloadContentDisposition('we"ird\n.pdf')).toBe('attachment; filename="we_ird_.pdf"');
  });
});
