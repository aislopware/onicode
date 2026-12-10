import * as Effect from "effect/Effect";

import { type Json, type JsonObject, isJsonObject } from "../cdp/json.ts";
import { type FakeCdpHandler, type FakeCdpReply, reply, replyError } from "./FakeCdp.ts";

/**
 * Cookie jar matching Chromium 156 semantics: expired `setCookie(s)` evict without storing,
 * `SameSite=None` without `Secure` is refused, `__Secure-`/`__Host-` without `Secure` errors -32602,
 * and `deleteCookies` matches exact domain while `getCookies` filters by `urls` or origin.
 */
export interface FakeJar {
  /** The jar itself; tests may read and seed it. */
  readonly cookies: Array<JsonObject>;
  readonly names: () => ReadonlyArray<string>;
  /** Give it to `FakeCdp.make`. */
  readonly handler: FakeCdpHandler;
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

const text = (value: Json | undefined, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

/** Whether a cookie for `domain` is sent to `host`. */
const sentTo = (domain: string, host: string): boolean =>
  domain === host ||
  (domain.startsWith(".") && (host === domain.slice(1) || host.endsWith(domain)));

/** A cookie Chrome rejects while parsing the CookieParam. */
const unbuildable = (params: Json): boolean => {
  if (!isJsonObject(params)) return false;
  const name = text(params.name);
  return (name.startsWith("__Secure-") || name.startsWith("__Host-")) && params.secure !== true;
};

const INVALID_FIELDS = replyError(-32602, "Invalid cookie fields");

export const make = (options: {
  readonly origin: string;
  readonly cookies?: ReadonlyArray<JsonObject>;
  /** Seconds since the epoch. */
  readonly now: () => number;
}): FakeJar => {
  const jar: Array<JsonObject> = [...(options.cookies ?? [])];

  /** Stores one CookieParam the way Chrome does; false when refused. */
  const setOne = (params: Json): boolean => {
    if (!isJsonObject(params)) return false;
    const secure = params.secure === true;
    if (params.sameSite === "None" && !secure) return false;
    const domain =
      typeof params.domain === "string" ? params.domain.toLowerCase() : hostOf(text(params.url));
    const path = text(params.path, "/");
    const name = text(params.name);
    for (let index = jar.length - 1; index >= 0; index -= 1) {
      const cookie = jar[index];
      if (
        cookie !== undefined &&
        cookie.name === name &&
        cookie.domain === domain &&
        cookie.path === path
      ) {
        jar.splice(index, 1);
      }
    }
    const expires = typeof params.expires === "number" ? params.expires : undefined;
    if (expires !== undefined && expires <= options.now()) return true;
    jar.push({
      name,
      value: params.value ?? null,
      domain,
      path,
      secure,
      httpOnly: params.httpOnly === true,
      sameSite: params.sameSite ?? null,
      expires: expires ?? -1,
    });
    return true;
  };

  const answer = (method: string, params: JsonObject): FakeCdpReply => {
    switch (method) {
      case "Network.setCookie":
        return unbuildable(params) ? INVALID_FIELDS : reply({ success: setOne(params) });
      case "Network.setCookies": {
        const cookies = Array.isArray(params.cookies) ? params.cookies : [];
        if (cookies.some(unbuildable)) return INVALID_FIELDS;
        for (const cookie of cookies) setOne(cookie);
        return reply();
      }
      case "Storage.getCookies":
        return reply({ cookies: [...jar] });
      case "Network.getCookies": {
        const hosts = Array.isArray(params.urls)
          ? params.urls.map((url) => hostOf(text(url)))
          : [hostOf(options.origin)];
        return reply({
          cookies: jar.filter((cookie) => hosts.some((host) => sentTo(text(cookie.domain), host))),
        });
      }
      case "Network.deleteCookies": {
        const domain = typeof params.domain === "string" ? params.domain : hostOf(text(params.url));
        for (let index = jar.length - 1; index >= 0; index -= 1) {
          const cookie = jar[index];
          const partitioned = cookie?.partitionKey !== undefined && cookie.partitionKey !== null;
          // Partitioned cookies are only deleted with their partitionKey.
          if (
            cookie !== undefined &&
            cookie.name === params.name &&
            cookie.domain === domain &&
            !partitioned
          ) {
            jar.splice(index, 1);
          }
        }
        return reply();
      }
      case "Runtime.evaluate": {
        const expression = text(params.expression);
        const value: Json =
          expression === "location.origin"
            ? options.origin
            : expression.startsWith("Object.keys(")
              ? []
              : true;
        return reply({ result: { value } });
      }
      default:
        return reply();
    }
  };

  return {
    cookies: jar,
    names: () => jar.map((cookie) => text(cookie.name)).sort(),
    handler: (request) => Effect.sync(() => answer(request.method, request.params)),
  };
};
