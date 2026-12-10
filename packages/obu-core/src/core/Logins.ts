// @effect-diagnostics nodeBuiltinImport:off - Cookie hosts are classified with the platform's IP parser.
import * as NodeNet from "node:net";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpSession } from "../cdp/CdpSession.ts";
import type { CdpFailure } from "../cdp/errors.ts";
import { type Json, type JsonObject, isJsonObject } from "../cdp/json.ts";
import * as ObuPaths from "./ObuPaths.ts";
import * as SecureFs from "./SecureFs.ts";

/**
 * Logins survive restarts through a sidecar of the live cookie store (`Storage.getCookies`),
 * snapshotted on a schedule and at shutdown and re-injected at launch: Chrome's on-disk cookie
 * database is torn by a copy while it runs.
 */

export class LoginsError extends Schema.TaggedError<LoginsError>()("LoginsError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** A persisted cookie: the subset of `Network.Cookie` that `Network.setCookies` takes back. */
export interface SavedCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: string | null;
  readonly expires: number | null;
}

const SavedCookieFile = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  secure: Schema.optionalKey(Schema.Boolean),
  httpOnly: Schema.optionalKey(Schema.Boolean),
  sameSite: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expires: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const isSavedCookieFile = Schema.is(SavedCookieFile);
const decodeSidecar = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(SavedCookieFile)));

const toSaved = (cookie: typeof SavedCookieFile.Type): SavedCookie => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain ?? "",
  path: cookie.path ?? "/",
  secure: cookie.secure ?? false,
  httpOnly: cookie.httpOnly ?? false,
  sameSite: cookie.sameSite ?? null,
  expires: cookie.expires ?? null,
});

/** The sidecar text, fields in the order obu writes them. */
export const encodeSidecar = (cookies: ReadonlyArray<SavedCookie>): string =>
  JSON.stringify(
    cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      expires: cookie.expires,
    })),
  );

/** Internal pseudo-hosts, matched exactly: a prefix test also dropped chrome.google.com. */
const INTERNAL_DOMAINS: ReadonlySet<string> = new Set([
  "",
  "file",
  "chrome",
  "chrome-extension",
  "chrome-untrusted",
  "devtools",
]);

const stringOr = (value: Json | undefined, fallback: string) =>
  typeof value === "string" ? value : fallback;

/** The cookies of a store read that the sidecar keeps: partitioned and internal ones cannot be restored. */
export const snapshotCookies = (store: ReadonlyArray<Json>): ReadonlyArray<SavedCookie> => {
  const out: Array<SavedCookie> = [];
  for (const cookie of store) {
    if (!isJsonObject(cookie)) continue;
    const partitionKey = cookie.partitionKey;
    if (partitionKey !== undefined && partitionKey !== null) continue;
    const domain = stringOr(cookie.domain, "");
    if (INTERNAL_DOMAINS.has(domain)) continue;
    out.push({
      name: stringOr(cookie.name, ""),
      value: stringOr(cookie.value, ""),
      domain,
      path: stringOr(cookie.path, "/"),
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      sameSite: typeof cookie.sameSite === "string" ? cookie.sameSite : null,
      expires: typeof cookie.expires === "number" ? cookie.expires : null,
    });
  }
  return out;
};

/** Bare IPs and localhost, which `Network.setCookies` refuses as a `domain`. */
const isIpOrLocalhost = (host: string): boolean => {
  const bare = host.startsWith(".") ? host.slice(1) : host;
  return bare === "localhost" || NodeNet.isIP(bare) !== 0;
};

/**
 * Registrable domains keep `domain` targeting; host-only cookies, IP and localhost hosts and
 * `__Host-` cookies need a `url`, or Chrome drops them silently.
 */
export const cookieTarget = (cookie: SavedCookie): JsonObject => {
  if (
    isIpOrLocalhost(cookie.domain) ||
    !cookie.domain.startsWith(".") ||
    cookie.name.startsWith("__Host-")
  ) {
    const raw = cookie.domain.replace(/^\.+/, "");
    const host = NodeNet.isIPv6(raw) ? `[${raw}]` : raw;
    return { url: `${cookie.secure ? "https" : "http"}://${host}${cookie.path}` };
  }
  return { domain: cookie.domain };
};

/** `Network.setCookies` parameters for a saved cookie, or why it cannot be sent. */
export const savedCookieParams = (cookie: SavedCookie): Result.Result<JsonObject, string> => {
  if (
    cookie.domain === "" ||
    !cookie.path.startsWith("/") ||
    (cookie.sameSite !== null && !["Strict", "Lax", "None"].includes(cookie.sameSite))
  ) {
    return Result.fail(
      `invalid saved cookie ${JSON.stringify(cookie.name)}: domain, path or sameSite`,
    );
  }
  return Result.succeed({
    ...cookieTarget(cookie),
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite === null ? {} : { sameSite: cookie.sameSite }),
    ...(cookie.expires !== null && cookie.expires >= 0 ? { expires: cookie.expires } : {}),
  });
};

/** Restore parameters for one cookie of a store read (named sessions share this encoding). */
export const cookieParams = (value: JsonObject): Result.Result<JsonObject, string> => {
  const partitionKey = value.partitionKey;
  if (partitionKey !== undefined && partitionKey !== null) {
    return Result.fail("partitioned cookies cannot be restored as ordinary cookies");
  }
  if (!isSavedCookieFile(value)) return Result.fail("JSON error: not a saved cookie");
  return savedCookieParams(toSaved(value));
};

const readbackKey = (
  name: string,
  value: string,
  domain: string,
  path: string,
  httpOnly: boolean,
  secure: boolean,
) => JSON.stringify([name, value, domain, path, httpOnly, secure]);

/** How many of `live` are missing from a store read. */
export const countMissing = (
  live: ReadonlyArray<SavedCookie>,
  store: ReadonlyArray<Json>,
): number => {
  const present = new Set<string>();
  for (const cookie of store) {
    if (!isJsonObject(cookie)) continue;
    const { name, value, domain, path } = cookie;
    if (typeof name !== "string" || typeof value !== "string") continue;
    if (typeof domain !== "string" || typeof path !== "string") continue;
    present.add(
      readbackKey(name, value, domain, path, cookie.httpOnly === true, cookie.secure === true),
    );
  }
  return live.filter(
    (saved) =>
      !present.has(
        readbackKey(
          saved.name,
          saved.value,
          saved.domain,
          saved.path,
          saved.httpOnly,
          saved.secure,
        ),
      ),
  ).length;
};

/** Chrome caps cookies set in one call. */
const SET_COOKIES_CHUNK = 150;

export class Logins extends Context.Service<
  Logins,
  {
    /**
     * Records the live cookie store. A closed connection keeps the previous snapshot; a live empty
     * store records the logout instead of resurrecting deleted cookies.
     */
    readonly snapshot: (session: CdpSession) => Effect.Effect<void, LoginsError | CdpFailure>;
    /**
     * Sets the saved cookies in a fresh browser and reads them back. A corrupt sidecar is
     * quarantined; cookies Chrome refuses are counted and left out, never fail the launch.
     */
    readonly restore: (session: CdpSession) => Effect.Effect<void, LoginsError | CdpFailure>;
  }
>()("@onicode/obu-core/core/Logins") {}

const storeCookies = (store: JsonObject, missing: string) =>
  Array.isArray(store.cookies)
    ? Effect.succeed<ReadonlyArray<Json>>(store.cookies)
    : Effect.fail(new LoginsError({ reason: missing }));

const make = Effect.gen(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const sidecar = paths.loginsFile;
  const fsFailure = (error: SecureFs.SecureFsError) => new LoginsError({ reason: error.message });

  const snapshot = Effect.fn("Logins.snapshot")(function* (session: CdpSession) {
    if (session.isClosed()) return;
    // Page-scoped Network.getCookies omits other sites; Storage reads the browser-wide store.
    const store = yield* session.cookieStore();
    const cookies = yield* storeCookies(store, "cookie snapshot missing cookie store");
    yield* fs.createDirAll(paths.root).pipe(Effect.mapError(fsFailure));
    yield* fs
      .writeFile(sidecar, encodeSidecar(snapshotCookies(cookies)))
      .pipe(Effect.mapError(fsFailure));
  });

  const setChunk = Effect.fnUntraced(function* (
    session: CdpSession,
    cookies: ReadonlyArray<JsonObject>,
  ) {
    const batch = yield* Effect.result(
      session.send("Network.setCookies", { cookies: [...cookies] }),
    );
    if (Result.isSuccess(batch)) return;
    const error = batch.failure;
    if (error._tag !== "CdpError") {
      yield* Effect.logWarning(
        `[obu] logins restore call failed (${cookies.length} cookies): ${error.message}`,
      );
      return;
    }
    // One cookie Chrome cannot parse fails the whole call; set them one by one to lose only that one.
    for (const cookie of cookies) {
      const single = yield* Effect.result(session.send("Network.setCookie", cookie));
      // A dead or wedged transport: stop rather than wait out a timeout per cookie.
      if (Result.isFailure(single) && single.failure._tag !== "CdpError") return;
    }
  });

  const restore = Effect.fn("Logins.restore")(function* (session: CdpSession) {
    const entry = yield* fs.lstat(sidecar).pipe(Effect.mapError(fsFailure));
    if (entry?.isSymbolicLink === true) {
      return yield* new LoginsError({
        reason: "logins sidecar is a symlink, refusing to restore it",
      });
    }
    const read = yield* Effect.result(fs.readFileNoFollow(sidecar));
    if (Result.isFailure(read)) {
      if (SecureFs.isNotFound(read.failure)) return;
      return yield* fsFailure(read.failure);
    }
    const decoded = yield* Effect.result(decodeSidecar(new TextDecoder().decode(read.success)));
    if (Result.isFailure(decoded)) {
      yield* Effect.logWarning(
        "[obu] WARNING: corrupt logins sidecar; quarantining and continuing",
      );
      yield* fs.rename(sidecar, `${sidecar}.corrupt`).pipe(
        Effect.catch(() => fs.remove(sidecar)),
        Effect.ignore,
      );
      return;
    }
    const list = decoded.success.map(toSaved);
    if (list.length === 0 || session.isClosed()) return;

    // setCookies is rejected on some Chrome builds unless Network is live.
    yield* session.enableNetwork();
    const now = (yield* Clock.currentTimeMillis) / 1000;
    // Expired persistent cookies stay deleted.
    const live = list.filter(
      (saved) => !(saved.expires !== null && saved.expires >= 0 && saved.expires <= now),
    );
    if (live.length === 0) return;
    for (let start = 0; start < live.length; start += SET_COOKIES_CHUNK) {
      const params: Array<JsonObject> = [];
      for (const saved of live.slice(start, start + SET_COOKIES_CHUNK)) {
        const encoded = savedCookieParams(saved);
        if (Result.isSuccess(encoded)) params.push(encoded.success);
      }
      if (params.length > 0) yield* setChunk(session, params);
    }
    // Whether a cookie landed is judged by the readback: builds differ in what setCookies reports.
    const store = yield* session.cookieStore();
    const restored = yield* storeCookies(store, "missing cookie store after login restore");
    const missing = countMissing(live, restored);
    if (missing > 0) {
      yield* Effect.logWarning(
        `[obu] login restore: ${missing}/${list.length} saved cookies were not restored (rejected or did not read back); continuing without them`,
      );
    }
  });

  return Logins.of({ snapshot, restore });
});

export const layer = Layer.effect(Logins, make);
