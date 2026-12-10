import * as Effect from "effect/Effect";

import type { CdpEvent } from "../cdp/CdpClient.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import { type JsonObject, stringAt } from "../cdp/json.ts";

export const BLOCK_IMAGES = 1;
export const BLOCK_FONTS = 2;
export const BLOCK_MEDIA = 4;
export const BLOCK_TRACKERS = 8;

const TWO_PART_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.mx",
  "com.cn",
  "com.tw",
  "co.kr",
  "co.nz",
  "co.in",
  "co.za",
  "com.sg",
  "com.hk",
  "com.tr",
]);

const NEVER_BLOCK_DOMAINS: ReadonlySet<string> = new Set([
  "challenges.cloudflare.com",
  "cloudflare.com",
  "hcaptcha.com",
  "recaptcha.net",
  "gstatic.com",
  "arkoselabs.com",
  "funcaptcha.com",
  "datadome.co",
  "captcha-delivery.com",
  "perimeterx.net",
  "px-cdn.net",
  "turnstile.cloudflare.com",
  "stripe.com",
  "js.stripe.com",
  "paypal.com",
]);

const TRACKER_DOMAINS: ReadonlySet<string> = new Set([
  "google-analytics.com",
  "googletagmanager.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.com",
  "facebook.net",
  "connect.facebook.net",
  "analytics.tiktok.com",
  "bat.bing.com",
  "clarity.ms",
  "hotjar.com",
  "fullstory.com",
  "segment.io",
  "segment.com",
  "mixpanel.com",
  "amplitude.com",
  "heap.io",
  "heapanalytics.com",
  "intercom.io",
  "hubspot.com",
  "hs-analytics.net",
  "hs-scripts.com",
  "newrelic.com",
  "nr-data.net",
  "sentry.io",
  "bugsnag.com",
  "datadoghq.com",
  "scorecardresearch.com",
  "quantserve.com",
  "taboola.com",
  "outbrain.com",
  "criteo.com",
  "criteo.net",
  "adnxs.com",
  "rubiconproject.com",
  "pubmatic.com",
  "openx.net",
  "casalemedia.com",
  "amazon-adsystem.com",
  "ads-twitter.com",
  "snap.licdn.com",
  "px.ads.linkedin.com",
]);

export const parseBlockClasses = (spec: string): number => {
  let mask = 0;
  for (const raw of spec.split(/[\s,]+/)) {
    const token = raw.trim().toLowerCase();
    if (token.length === 0) continue;
    if (token === "all") {
      mask |= BLOCK_IMAGES | BLOCK_FONTS | BLOCK_MEDIA | BLOCK_TRACKERS;
    } else if (token === "images" || token === "image" || token === "img") {
      mask |= BLOCK_IMAGES;
    } else if (token === "fonts" || token === "font") {
      mask |= BLOCK_FONTS;
    } else if (token === "media" || token === "video" || token === "audio") {
      mask |= BLOCK_MEDIA;
    } else if (
      token === "trackers" ||
      token === "tracker" ||
      token === "analytics" ||
      token === "ads"
    ) {
      mask |= BLOCK_TRACKERS;
    }
  }
  return mask;
};

export const parseBlockClassesStrict = (
  spec: string,
):
  | { readonly ok: true; readonly mask: number }
  | { readonly ok: false; readonly unknown: string } => {
  let mask = 0;
  for (const raw of spec.split(/[\s,]+/)) {
    const token = raw.trim().toLowerCase();
    if (token.length === 0) continue;
    const part = parseBlockClasses(token);
    if (part === 0) return { ok: false, unknown: raw.trim() };
    mask |= part;
  }
  return { ok: true, mask };
};

export const describeBlockClasses = (mask: number): string => {
  const parts: Array<string> = [];
  if ((mask & BLOCK_IMAGES) !== 0) parts.push("images");
  if ((mask & BLOCK_FONTS) !== 0) parts.push("fonts");
  if ((mask & BLOCK_MEDIA) !== 0) parts.push("media");
  if ((mask & BLOCK_TRACKERS) !== 0) parts.push("trackers");
  return parts.length === 0 ? "none" : parts.join(", ");
};

export const urlHost = (rawUrl: string): string => {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx < 0) return "";
  const rest = rawUrl.slice(schemeIdx + 3);
  const end = rest.search(/[/?#]/);
  const authority = end >= 0 ? rest.slice(0, end) : rest;
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const colonIdx = hostPort.lastIndexOf(":");
  const host = colonIdx >= 0 && !hostPort.endsWith("]") ? hostPort.slice(0, colonIdx) : hostPort;
  return host.toLowerCase().replace(/\.$/, "");
};

export const registrableDomain = (host: string): string => {
  const parts = host.split(".").filter((part) => part.length > 0);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
};

const matchesDomainSet = (host: string, set: ReadonlySet<string>): boolean => {
  if (host.length === 0) return false;
  if (set.has(host)) return true;
  const reg = registrableDomain(host);
  return set.has(reg);
};

export const shouldBlock = (mask: number, resourceType: string, url: string): boolean => {
  if (mask === 0) return false;
  if (url.includes("/cdn-cgi/")) return false;
  const host = urlHost(url);
  if (matchesDomainSet(host, NEVER_BLOCK_DOMAINS)) return false;

  if ((mask & BLOCK_IMAGES) !== 0 && resourceType === "Image") return true;
  if ((mask & BLOCK_FONTS) !== 0 && resourceType === "Font") return true;
  if ((mask & BLOCK_MEDIA) !== 0 && resourceType === "Media") return true;
  if ((mask & BLOCK_TRACKERS) !== 0 && matchesDomainSet(host, TRACKER_DOMAINS)) return true;
  return false;
};

export const fetchPatternsForMask = (mask: number): ReadonlyArray<JsonObject> => {
  if (mask === 0) return [];
  if ((mask & BLOCK_TRACKERS) !== 0) {
    return [{ urlPattern: "*", requestStage: "Request" }];
  }
  const patterns: Array<JsonObject> = [];
  if ((mask & BLOCK_IMAGES) !== 0) {
    patterns.push({ urlPattern: "*", resourceType: "Image", requestStage: "Request" });
  }
  if ((mask & BLOCK_FONTS) !== 0) {
    patterns.push({ urlPattern: "*", resourceType: "Font", requestStage: "Request" });
  }
  if ((mask & BLOCK_MEDIA) !== 0) {
    patterns.push({ urlPattern: "*", resourceType: "Media", requestStage: "Request" });
  }
  return patterns;
};

export interface InterceptState {
  mask: number;
  blockedUrls: ReadonlyArray<string>;
  fetchEnabled: boolean;
  blockedCount: number;
  readonly applyRules: (session: CdpSession, mask: number) => Effect.Effect<void>;
  readonly setBlockedUrls: (
    session: CdpSession,
    patterns: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}

export const makeInterceptState = (): InterceptState => {
  const state: InterceptState = {
    mask: 0,
    blockedUrls: [],
    fetchEnabled: false,
    blockedCount: 0,
    applyRules: Effect.fn("Intercept.applyRules")(function* (
      session: CdpSession,
      nextMask: number,
    ) {
      state.mask = nextMask;
      const patterns = fetchPatternsForMask(nextMask);
      if (patterns.length === 0) {
        if (state.fetchEnabled) {
          state.fetchEnabled = false;
          yield* session.send("Fetch.disable", undefined, 3_000).pipe(Effect.ignore);
        }
        return;
      }
      yield* session.send("Fetch.enable", { patterns: [...patterns] }, 3_000).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            state.fetchEnabled = true;
          }),
        ),
        Effect.ignore,
      );
    }),
    setBlockedUrls: Effect.fn("Intercept.setBlockedUrls")(function* (
      session: CdpSession,
      patterns: ReadonlyArray<string>,
    ) {
      state.blockedUrls = [...patterns];
      yield* session
        .send("Network.setBlockedURLs", { urls: [...patterns] }, 3_000)
        .pipe(Effect.ignore);
    }),
  };
  return state;
};

export const handlePausedRequest = Effect.fnUntraced(function* (
  session: CdpSession,
  state: InterceptState,
  event: CdpEvent,
) {
  const requestId = stringAt(event.params, "requestId");
  if (requestId === undefined) return;
  const url = stringAt(event.params, "request", "url") ?? "";
  const resourceType = stringAt(event.params, "resourceType") ?? "Other";

  if (shouldBlock(state.mask, resourceType, url)) {
    state.blockedCount += 1;
    yield* session
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, 3_000)
      .pipe(Effect.ignore);
  } else {
    yield* session.send("Fetch.continueRequest", { requestId }, 3_000).pipe(Effect.ignore);
  }
});
