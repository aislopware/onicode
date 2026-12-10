import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { at, isJsonObject, numberAt, stringAt } from "../cdp/json.ts";
import { docResponseAmbientNote } from "./logs.ts";
import type { DialogRecord, NavigateOptions, NavigateOutcome, PageState } from "./model.ts";
import { type BlockKind, detectBlock, isTransientBlock } from "./perception/block.ts";
import { isInternalPage } from "./perception/capture.ts";
import { type ConsentPolicy, dismissConsentDetailed } from "./perception/consent.ts";
import { type WaitUntil, waitForSettleAdaptive, waitUntil } from "./perception/wait.ts";
import { unansweredCapture } from "./refs.ts";
import { isAllowedNavigationUrl } from "./route.ts";

const DEFAULT_NAV_TIMEOUT_MS = 30_000;
const TRANSIENT_BLOCK_WAIT_MS = 2_000;

export class NavigationError extends Schema.TaggedError<NavigationError>()("NavigationError", {
  url: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `navigation to '${this.url}' failed: ${this.reason}`;
  }
}

export const withScheme = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  return `https://${trimmed}`;
};

export const validateNavUrl = (raw: string): Result.Result<string, NavigationError> => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Result.fail(new NavigationError({ url: raw, reason: "URL must not be empty" }));
  }
  const normalized = withScheme(trimmed);
  if (!isAllowedNavigationUrl(normalized)) {
    return Result.fail(
      new NavigationError({ url: normalized, reason: "unsupported or disallowed URL scheme" }),
    );
  }
  return Result.succeed(normalized);
};

export const normalizeUrl = (raw: string): string => {
  const validated = validateNavUrl(raw);
  return Result.isSuccess(validated) ? validated.success : raw.trim();
};

export const extractDomain = (rawUrl: string): string => {
  const idx = rawUrl.indexOf("://");
  if (idx < 0) return "";
  const rest = rawUrl.slice(idx + 3);
  const end = rest.search(/[/?#]/);
  const authority = end >= 0 ? rest.slice(0, end) : rest;
  const host = authority.split("@").at(-1)?.split(":")[0] ?? "";
  return host.toLowerCase();
};

export const queryParams = (rawUrl: string): ReadonlyArray<readonly [string, string]> => {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx < 0) return [];
  const hIdx = rawUrl.indexOf("#", qIdx);
  const search = hIdx >= 0 ? rawUrl.slice(qIdx + 1, hIdx) : rawUrl.slice(qIdx + 1);
  if (search.length === 0) return [];
  const pairs: Array<readonly [string, string]> = [];
  for (const part of search.split("&")) {
    if (part.length === 0) continue;
    const eq = part.indexOf("=");
    if (eq < 0) pairs.push([part, ""]);
    else pairs.push([part.slice(0, eq), part.slice(eq + 1)]);
  }
  return pairs;
};

export const navParamsNote = (rawUrl: string): string | undefined => {
  const params = queryParams(rawUrl);
  if (params.length === 0) return undefined;
  const keys = params.slice(0, 6).map(([k]) => k);
  const extra = params.length > 6 ? ` (+${params.length - 6} more)` : "";
  return `query params: ${keys.join(", ")}${extra}`;
};

export const errorPageFailure = (url: string, title: string, text: string): string | undefined => {
  const lowerUrl = url.toLowerCase();
  if (lowerUrl.startsWith("chrome-error://")) {
    const snippet = text.trim().slice(0, 180);
    return snippet.length > 0 ? snippet : title || "browser error page";
  }
  return undefined;
};

const latestDialogSince = (state: PageState, sinceMs: number): DialogRecord | undefined => {
  for (let i = state.dialogs.length - 1; i >= 0; i -= 1) {
    const rec = state.dialogs[i]!;
    if (rec.timestampMs >= sinceMs) return rec;
  }
  return undefined;
};

const DOC_META_EXPR =
  "({url:location.href||'',title:document.title||'',text:location.href.startsWith('chrome-error://')?String((document.body&&(document.body.innerText||document.body.textContent))||'').slice(0,240):''})";

export interface DocumentMeta {
  readonly url: string;
  readonly title: string;
  readonly errorText: string;
}

// Untraced: lightweight metadata read called under Page.navigate / Actions.tabMeta spans.
export const readDocumentMeta = Effect.fnUntraced(function* (
  session: CdpSession,
  fallback?: { readonly url?: string; readonly title?: string },
) {
  const reply = yield* session
    .evalIsolated(DOC_META_EXPR, {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const val = at(reply, "result", "value");
  const url = stringAt(val, "url");
  const title = stringAt(val, "title");
  const errorText = stringAt(val, "text") ?? "";
  const meta: DocumentMeta = {
    url: url !== undefined && url.length > 0 ? url : (fallback?.url ?? ""),
    title: title !== undefined ? title : (fallback?.title ?? ""),
    errorText,
  };
  return meta;
});

const finishNavigation = Effect.fn("Page.finishNavigation")(function* (
  session: CdpSession,
  state: PageState,
  startedAtMs: number,
  options: {
    readonly waitUntilKind: WaitUntil;
    readonly timeoutMs: number;
    readonly consentPolicy: ConsentPolicy;
    readonly recordStatus: boolean;
    readonly fallbackUrl?: string;
  },
) {
  yield* waitUntil(session, state.network, options.waitUntilKind, options.timeoutMs);
  if (options.waitUntilKind !== "commit") {
    yield* waitForSettleAdaptive(session, state.network, Math.min(options.timeoutMs, 1_500), {
      skipDomStable: options.waitUntilKind === "domcontentloaded",
    });
  }

  let meta = yield* readDocumentMeta(
    session,
    options.fallbackUrl === undefined ? undefined : { url: options.fallbackUrl },
  );
  const nowMs = yield* Clock.currentTimeMillis;
  state.route.bump("cross-document", meta.url, nowMs);

  let blocked: BlockKind | undefined;
  if (!isInternalPage(meta.url)) {
    const consent = yield* dismissConsentDetailed(session, options.consentPolicy);
    if (consent.dismissed) {
      state.pushNotice({
        kind: "consent",
        text: `dismissed consent banner (${consent.action ?? "auto"}${consent.label ? `: ${consent.label}` : ""})`,
        timestampMs: yield* Clock.currentTimeMillis,
      });
    }

    blocked = yield* detectBlock(session);
    if (blocked !== undefined && isTransientBlock(blocked)) {
      yield* Effect.sleep(Duration.millis(TRANSIENT_BLOCK_WAIT_MS));
      meta = yield* readDocumentMeta(session, { url: meta.url, title: meta.title });
      blocked = yield* detectBlock(session);
    }
    if (blocked !== undefined) {
      state.pushNotice({
        kind: "block",
        text: `detected ${blocked} challenge on ${meta.url}`,
        timestampMs: yield* Clock.currentTimeMillis,
      });
    }
  }

  state.model.setNavigationMeta(meta.url, meta.title);
  const cap = state.model.capture;

  const docResp =
    options.recordStatus &&
    state.network.lastDocResponse !== undefined &&
    state.network.lastDocResponse.receivedAtMs >= startedAtMs
      ? state.network.lastDocResponse
      : undefined;

  if (docResp !== undefined) {
    const ambient = docResponseAmbientNote(docResp);
    if (ambient !== undefined) {
      state.pushNotice({ kind: "http", text: ambient, timestampMs: docResp.receivedAtMs });
    }
  }

  const errNote = errorPageFailure(meta.url, meta.title, meta.errorText);
  const dialog = latestDialogSince(state, startedAtMs);

  const outcome: NavigateOutcome = {
    url: meta.url,
    title: meta.title,
    ...(docResp === undefined ? {} : { status: docResp.status }),
    ...(blocked === undefined ? {} : { blocked }),
    ...(dialog === undefined ? {} : { dialog }),
    capture: cap,
    ...(errNote === undefined ? {} : { note: errNote }),
  };
  return outcome;
});

export const navigate = Effect.fn("Page.navigate")(function* (
  session: CdpSession,
  state: PageState,
  rawUrl: string,
  options?: NavigateOptions,
) {
  const validated = validateNavUrl(rawUrl);
  if (Result.isFailure(validated)) return yield* validated.failure;
  const targetUrl = validated.success;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const waitUntilKind = options?.waitUntil ?? "load";
  const consentPolicy = options?.consentPolicy ?? "auto";
  const startedAtMs = yield* Clock.currentTimeMillis;

  const reply = yield* session.send(
    "Page.navigate",
    {
      url: targetUrl,
      ...(options?.referrer === undefined ? {} : { referrer: options.referrer }),
    },
    timeoutMs,
  );
  const errorText = stringAt(reply, "errorText");
  if (errorText !== undefined && errorText.length > 0 && errorText !== "net::ERR_ABORTED") {
    return yield* new NavigationError({ url: targetUrl, reason: errorText });
  }

  const outcome = yield* finishNavigation(session, state, startedAtMs, {
    waitUntilKind,
    timeoutMs,
    consentPolicy,
    recordStatus: true,
    fallbackUrl: targetUrl,
  });
  if (outcome.note !== undefined && outcome.url.toLowerCase().startsWith("chrome-error://")) {
    return yield* new NavigationError({ url: targetUrl, reason: outcome.note });
  }
  return outcome;
});

export const reload = Effect.fn("Page.reload")(function* (
  session: CdpSession,
  state: PageState,
  options?: {
    readonly waitUntil?: WaitUntil;
    readonly ignoreCache?: boolean;
    readonly timeoutMs?: number;
    readonly consentPolicy?: ConsentPolicy;
  },
) {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const waitUntilKind = options?.waitUntil ?? "load";
  const consentPolicy = options?.consentPolicy ?? "auto";
  const startedAtMs = yield* Clock.currentTimeMillis;

  yield* session.send(
    "Page.reload",
    options?.ignoreCache === true ? { ignoreCache: true } : undefined,
    timeoutMs,
  );

  return yield* finishNavigation(session, state, startedAtMs, {
    waitUntilKind,
    timeoutMs,
    consentPolicy,
    recordStatus: true,
  });
});

/**
 * Navigates back or forward in tab history. At the boundary of history this is a silent no-op
 * and intentionally omits `status` so a prior document's status is never reported as stale.
 */
export const goHistory = Effect.fn("Page.goHistory")(function* (
  session: CdpSession,
  state: PageState,
  direction: "back" | "forward",
  options?: {
    readonly waitUntil?: WaitUntil;
    readonly timeoutMs?: number;
    readonly consentPolicy?: ConsentPolicy;
  },
) {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const waitUntilKind = options?.waitUntil ?? "load";
  const consentPolicy = options?.consentPolicy ?? "auto";
  const startedAtMs = yield* Clock.currentTimeMillis;

  const history = yield* session.send("Page.getNavigationHistory", undefined, 5_000);
  const currentIndex = numberAt(history, "currentIndex");
  const rawEntries = Array.isArray(history.entries) ? history.entries : [];
  const nextIndex =
    currentIndex === undefined ? -1 : direction === "back" ? currentIndex - 1 : currentIndex + 1;

  const currentEntry =
    currentIndex !== undefined && currentIndex >= 0 && currentIndex < rawEntries.length
      ? rawEntries[currentIndex]
      : undefined;
  const currentEntryUrl = isJsonObject(currentEntry) ? stringAt(currentEntry, "url") : undefined;
  const currentEntryTitle = isJsonObject(currentEntry)
    ? stringAt(currentEntry, "title")
    : undefined;

  if (nextIndex < 0 || nextIndex >= rawEntries.length) {
    const meta = yield* readDocumentMeta(session, {
      ...(currentEntryUrl === undefined ? {} : { url: currentEntryUrl }),
      ...(currentEntryTitle === undefined ? {} : { title: currentEntryTitle }),
    });
    const cap = unansweredCapture(meta.url, meta.title);
    const noop: NavigateOutcome = {
      url: meta.url,
      title: meta.title,
      capture: cap,
    };
    return noop;
  }

  const targetEntry = rawEntries[nextIndex];
  const entryId = isJsonObject(targetEntry) ? numberAt(targetEntry, "id") : undefined;
  const targetEntryUrl = isJsonObject(targetEntry) ? stringAt(targetEntry, "url") : undefined;
  if (entryId === undefined) {
    const meta = yield* readDocumentMeta(session, {
      ...(currentEntryUrl === undefined ? {} : { url: currentEntryUrl }),
      ...(currentEntryTitle === undefined ? {} : { title: currentEntryTitle }),
    });
    const cap = unansweredCapture(meta.url, meta.title);
    const noop: NavigateOutcome = {
      url: meta.url,
      title: meta.title,
      capture: cap,
    };
    return noop;
  }

  yield* session.send("Page.navigateToHistoryEntry", { entryId }, timeoutMs);
  return yield* finishNavigation(session, state, startedAtMs, {
    waitUntilKind,
    timeoutMs,
    consentPolicy,
    recordStatus: true,
    ...(targetEntryUrl === undefined ? {} : { fallbackUrl: targetEntryUrl }),
  });
});
