// oxlint-disable effecttsgo/node-builtin-import -- Reads optional release registry credentials with node:fs.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ReleasesConfig } from "./HubConfig.ts";
import { INSTALL_SCRIPT } from "./installScript.ts";
import { installHubUrl, safeInstallUrl } from "./PublicUrl.ts";

/** Files `/dl/:file` is allowed to serve from the configured release base URL. */
export const RELEASE_FILES: ReadonlyArray<string> = [
  "farm-aarch64-apple-darwin.tar.gz",
  "farm-x86_64-unknown-linux-gnu.tar.gz",
  "farm-aarch64-unknown-linux-gnu.tar.gz",
  "SHA256SUMS",
  "VERSION",
];

const FETCH_TIMEOUT_MS = 10_000;

class ReleaseFetchError extends Schema.TaggedError<ReleaseFetchError>()("ReleaseFetchError", {
  detail: Schema.String,
}) {}

/** Renders `/install.sh` pointing back at `publicBase` (when safe) or the sanitized `Host` header. */
export const scriptResponse = (
  publicBase: string | undefined,
  host: string | undefined,
): HttpServerResponse.HttpServerResponse => {
  const safe = publicBase === undefined ? undefined : safeInstallUrl(publicBase);
  const target = safe ?? installHubUrl(host);
  return HttpServerResponse.text(INSTALL_SCRIPT.replaceAll("__FARM_HUB__", target), {
    status: 200,
    contentType: "text/x-shellscript; charset=utf-8",
    headers: { "cache-control": "no-cache" },
  });
};

/** Streams one release archive or metadata file from `cfg.baseUrl` without exposing credentials. */
export const downloadResponse = Effect.fn("Releases.download")(function* (
  cfg: ReleasesConfig | undefined,
  file: string,
): Effect.fn.Return<HttpServerResponse.HttpServerResponse> {
  if (!RELEASE_FILES.includes(file)) {
    return HttpServerResponse.empty({ status: 404 });
  }
  if (cfg === undefined) {
    return HttpServerResponse.text(
      "this hub does not hand out the CLI (no [releases] in its config)\n",
      { status: 404, contentType: "text/plain; charset=utf-8" },
    );
  }
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/${file}`;
  const headers: Record<string, string> = {};
  if (cfg.tokenFile !== undefined) {
    const tokenFile = cfg.tokenFile;
    const token = yield* Effect.try({
      try: () => NodeFS.readFileSync(tokenFile, "utf8").trim(),
      catch: (cause) =>
        new ReleaseFetchError({
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(Effect.result);
    if (token._tag === "Failure") {
      return HttpServerResponse.text(`could not fetch ${file}: read ${tokenFile}\n`, {
        status: 502,
        contentType: "text/plain; charset=utf-8",
      });
    }
    headers.authorization =
      cfg.user !== undefined
        ? `Basic ${Buffer.from(`${cfg.user}:${token.success}`, "utf8").toString("base64")}`
        : `Bearer ${token.success}`;
  }

  const fetched = yield* Effect.tryPromise({
    // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Releases.downloadResponse keeps HubRawRouterLayer free of HttpClient so tests need no HTTP client layer.
    try: () => fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    catch: (cause) =>
      new ReleaseFetchError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  }).pipe(Effect.result);

  if (fetched._tag === "Failure") {
    const msg = fetched.failure.detail;
    yield* Effect.logWarning(`releases: ${file}: ${msg}`);
    return HttpServerResponse.text(`could not fetch ${file}: ${msg}\n`, {
      status: 502,
      contentType: "text/plain; charset=utf-8",
    });
  }

  const upstream = fetched.success;
  if (!upstream.ok || upstream.body === null) {
    yield* Effect.logWarning(`releases: ${file}: upstream answered ${upstream.status}`);
    return HttpServerResponse.text(
      `could not fetch ${file}: the release upstream answered ${upstream.status}\n`,
      { status: 502, contentType: "text/plain; charset=utf-8" },
    );
  }

  const contentType = file.endsWith(".tar.gz") ? "application/gzip" : "text/plain; charset=utf-8";
  const bodyStream = Stream.fromReadableStream({
    evaluate: () => upstream.body!,
    onError: (cause) => cause,
  });
  return HttpServerResponse.stream(bodyStream, {
    status: 200,
    contentType,
    headers: { "cache-control": "no-cache" },
  });
});
