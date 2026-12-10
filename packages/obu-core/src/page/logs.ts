import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";

import type { CdpEvent } from "../cdp/CdpClient.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { at, booleanAt, isJsonObject, numberAt, stringAt } from "../cdp/json.ts";

export const MAX_NET_ENTRIES = 200;
export const MAX_XHR_ENTRIES = 80;
export const OPEN_REQUEST_STALE_MS = 8_000;
const SWEEP_INTERVAL_MS = 1_000;

export interface NetEntry {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly failed?: boolean;
  readonly errorText?: string;
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
}

export interface DocResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly retryAfter?: string;
  readonly retryAfterMs?: number;
  readonly receivedAtMs: number;
}

export interface XhrEntry {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly failed?: boolean;
  readonly errorText?: string;
  readonly timestampMs: number;
}

interface PendingRequest {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly isMainDoc: boolean;
  readonly startedAtMs: number;
  extraStatus?: number;
  extraRetryAfter?: string;
}

export interface NetworkTrackerState {
  readonly open: Map<string, number>;
  readonly pending: Map<string, PendingRequest>;
  readonly entries: Array<NetEntry>;
  readonly xhrs: Array<XhrEntry>;
  lastDocResponse: DocResponse | undefined;
  lastActivityMs: number;
  laggedCount: number;
  readonly snapshotOpenCount: () => number;
  readonly clearTransient: () => void;
}

export const makeNetworkTrackerState = (): NetworkTrackerState => {
  const open = new Map<string, number>();
  const pending = new Map<string, PendingRequest>();
  const entries: Array<NetEntry> = [];
  const xhrs: Array<XhrEntry> = [];

  const state: NetworkTrackerState = {
    open,
    pending,
    entries,
    xhrs,
    lastDocResponse: undefined,
    lastActivityMs: 0,
    laggedCount: 0,
    snapshotOpenCount: () => open.size,
    clearTransient: () => {
      open.clear();
      pending.clear();
    },
  };
  return state;
};

const pushBounded = <A>(list: Array<A>, item: A, cap: number): void => {
  list.push(item);
  if (list.length > cap) {
    list.splice(0, list.length - cap);
  }
};

export const isMediaUrl = (url: string): boolean =>
  /\.(?:mp4|webm|m3u8|mpd|ts|mp3|ogg|wav|flac|aac|m4a|m4s)(?:[?#]|$)/i.test(url);

export const xhrKey = (entry: XhrEntry): string => `${entry.method} ${entry.url}`;

export const httpStatusReason = (status: number): string => {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 408:
      return "Request Timeout";
    case 429:
      return "Too Many Requests";
    case 500:
      return "Internal Server Error";
    case 502:
      return "Bad Gateway";
    case 503:
      return "Service Unavailable";
    case 504:
      return "Gateway Timeout";
    default:
      return status >= 500 ? "Server Error" : status >= 400 ? "Client Error" : "OK";
  }
};

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** Hinnant's civil-from-days inverse: UTC epoch days from (year, month 1..12, day 1..31). */
const daysFromCivil = (year: number, month: number, day: number): number => {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
};

const parseImfFixdateMs = (raw: string): number | undefined => {
  const match =
    /^[A-Za-z]{3},\s+(\d{2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$/i.exec(
      raw.trim(),
    );
  if (match === null) return undefined;
  const day = Number(match[1]);
  const month = MONTHS[match[2]!.toLowerCase()];
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month === undefined || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
    return undefined;
  }
  const days = daysFromCivil(year, month, day);
  return (days * 86400 + hour * 3600 + minute * 60 + second) * 1000;
};

export const parseRetryAfterMs = (
  header: string | undefined,
  nowMs: number,
): number | undefined => {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) ? Math.max(0, secs * 1000) : undefined;
  }
  const targetMs = parseImfFixdateMs(trimmed);
  if (targetMs === undefined) return undefined;
  return Math.max(0, targetMs - nowMs);
};

export const extractRetryAfter = (headers: unknown): string | undefined => {
  if (!isJsonObject(headers)) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "retry-after" && typeof value === "string") {
      return value.trim();
    }
  }
  return undefined;
};

export const docResponseLabel = (doc: DocResponse): string => {
  const reason = doc.statusText.length > 0 ? doc.statusText : httpStatusReason(doc.status);
  return `HTTP ${doc.status} ${reason}`;
};

export const docResponseRetrySuffix = (doc: DocResponse): string => {
  if (doc.retryAfterMs !== undefined) {
    const secs = Math.ceil(doc.retryAfterMs / 1000);
    return ` (Retry-After: ${secs}s)`;
  }
  if (doc.retryAfter !== undefined && doc.retryAfter.length > 0) {
    return ` (Retry-After: ${doc.retryAfter})`;
  }
  return "";
};

export const docResponseGuidance = (doc: DocResponse): string | undefined => {
  if (doc.status === 429) {
    return `rate limited${docResponseRetrySuffix(doc)}; slow down before retrying`;
  }
  if (doc.status === 401 || doc.status === 403) {
    return `${docResponseLabel(doc)}: access denied or authentication required`;
  }
  if (doc.status >= 500) {
    return `${docResponseLabel(doc)}: origin server error`;
  }
  return undefined;
};

export const docResponseAmbientNote = (doc: DocResponse): string | undefined => {
  if (doc.status < 400) return undefined;
  return `${docResponseLabel(doc)}${docResponseRetrySuffix(doc)} on ${doc.url}`;
};

export const sweepStaleOpenRequests = (state: NetworkTrackerState, nowMs: number): number => {
  let evicted = 0;
  for (const [requestId, startedAt] of state.open) {
    if (nowMs - startedAt > OPEN_REQUEST_STALE_MS) {
      state.open.delete(requestId);
      state.pending.delete(requestId);
      evicted += 1;
    }
  }
  return evicted;
};

export const handleNetworkEvent = (
  state: NetworkTrackerState,
  event: CdpEvent | Lagged,
  nowMs: number,
  mainFrameId: () => string | undefined,
): void => {
  if (event === Lagged) {
    state.laggedCount += 1;
    state.clearTransient();
    return;
  }

  const params = event.params;
  switch (event.method) {
    case "Network.requestWillBeSent": {
      const requestId = stringAt(params, "requestId");
      const url = stringAt(params, "request", "url");
      if (requestId === undefined || url === undefined) return;
      const method = stringAt(params, "request", "method") ?? "GET";
      const resourceType = stringAt(params, "type") ?? "Other";
      const frameId = stringAt(params, "frameId");
      const mainId = mainFrameId();
      const isMainDoc =
        resourceType === "Document" &&
        (mainId === undefined || frameId === undefined || frameId === mainId);

      if (!isMediaUrl(url) && !url.startsWith("data:") && !url.startsWith("blob:")) {
        state.open.set(requestId, nowMs);
      }
      state.pending.set(requestId, {
        requestId,
        method,
        url,
        resourceType,
        isMainDoc,
        startedAtMs: nowMs,
      });
      state.lastActivityMs = nowMs;
      return;
    }

    case "Network.responseReceivedExtraInfo": {
      const requestId = stringAt(params, "requestId");
      if (requestId === undefined) return;
      const pending = state.pending.get(requestId);
      if (pending === undefined) return;
      const status = numberAt(params, "statusCode");
      if (status !== undefined) pending.extraStatus = status;
      const retryAfter = extractRetryAfter(at(params, "headers"));
      if (retryAfter !== undefined) pending.extraRetryAfter = retryAfter;
      return;
    }

    case "Network.responseReceived": {
      const requestId = stringAt(params, "requestId");
      if (requestId === undefined) return;
      const pending = state.pending.get(requestId);
      const status = numberAt(params, "response", "status") ?? pending?.extraStatus;
      const statusText = stringAt(params, "response", "statusText") ?? "";
      const url = stringAt(params, "response", "url") ?? pending?.url ?? "";
      const resourceType = stringAt(params, "type") ?? pending?.resourceType ?? "Other";
      const retryAfter =
        extractRetryAfter(at(params, "response", "headers")) ?? pending?.extraRetryAfter;
      const retryAfterMs = parseRetryAfterMs(retryAfter, nowMs);

      const frameId = stringAt(params, "frameId");
      const mainId = mainFrameId();
      const isMainDoc =
        pending?.isMainDoc === true ||
        (resourceType === "Document" &&
          (mainId === undefined || frameId === undefined || frameId === mainId));

      if (isMainDoc && status !== undefined) {
        state.lastDocResponse = {
          status,
          statusText,
          url,
          ...(retryAfter === undefined ? {} : { retryAfter }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          receivedAtMs: nowMs,
        };
      }

      const entry: NetEntry = {
        requestId,
        method: pending?.method ?? "GET",
        url,
        resourceType,
        ...(status === undefined ? {} : { status }),
        ...(statusText.length === 0 ? {} : { statusText }),
        startedAtMs: pending?.startedAtMs ?? nowMs,
        finishedAtMs: nowMs,
      };
      pushBounded(state.entries, entry, MAX_NET_ENTRIES);

      if (resourceType === "XHR" || resourceType === "Fetch") {
        pushBounded(
          state.xhrs,
          {
            requestId,
            method: pending?.method ?? "GET",
            url,
            ...(status === undefined ? {} : { status }),
            timestampMs: nowMs,
          },
          MAX_XHR_ENTRIES,
        );
      }
      state.lastActivityMs = nowMs;
      return;
    }

    case "Network.loadingFinished": {
      const requestId = stringAt(params, "requestId");
      if (requestId === undefined) return;
      state.open.delete(requestId);
      state.pending.delete(requestId);
      state.lastActivityMs = nowMs;
      return;
    }

    case "Network.loadingFailed": {
      const requestId = stringAt(params, "requestId");
      if (requestId === undefined) return;
      const pending = state.pending.get(requestId);
      state.open.delete(requestId);
      state.pending.delete(requestId);
      const canceled = booleanAt(params, "canceled") === true;
      const errorText = stringAt(params, "errorText") ?? (canceled ? "canceled" : "failed");
      if (pending !== undefined) {
        pushBounded(
          state.entries,
          {
            requestId,
            method: pending.method,
            url: pending.url,
            resourceType: pending.resourceType,
            failed: true,
            errorText,
            startedAtMs: pending.startedAtMs,
            finishedAtMs: nowMs,
          },
          MAX_NET_ENTRIES,
        );
        if (pending.resourceType === "XHR" || pending.resourceType === "Fetch") {
          pushBounded(
            state.xhrs,
            {
              requestId,
              method: pending.method,
              url: pending.url,
              failed: true,
              errorText,
              timestampMs: nowMs,
            },
            MAX_XHR_ENTRIES,
          );
        }
      }
      state.lastActivityMs = nowMs;
      return;
    }

    case "Page.navigatedWithinDocument": {
      state.lastActivityMs = nowMs;
      return;
    }

    default:
      return;
  }
};

export const runNetworkSweeper = Effect.fn("Page.runNetworkSweeper")(function* (
  state: NetworkTrackerState,
  fibers: FiberSet.FiberSet<unknown, unknown>,
) {
  // Periodic stale request sweeper so stalled requests cannot block networkidle forever.
  yield* FiberSet.run(
    fibers,
    Effect.forever(
      Effect.sleep(Duration.millis(SWEEP_INTERVAL_MS)).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.tap((nowMs) =>
          Effect.sync(() => {
            sweepStaleOpenRequests(state, nowMs);
          }),
        ),
      ),
    ),
  );
});
