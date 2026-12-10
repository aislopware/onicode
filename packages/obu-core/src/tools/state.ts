import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Alerts from "../browser/alerts.ts";
import { type CdpFailure, toObuWorkerError } from "../cdp/errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  booleanAt,
  encodeJsLiteral,
  isJsonObject,
  numberAt,
  quoteString,
  stringAt,
} from "../cdp/json.ts";
import { utf8ByteLength } from "../cdp/utf8.ts";
import * as Artifacts from "../core/Artifacts.ts";
import { describeBlockClasses } from "../page/intercept.ts";
import type * as Page from "../page/Page.ts";
import { truncateText } from "../page/refs.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { ObuStatePayload, ObuStateResult } from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { drainNotices } from "./notices.ts";
import { parseStateBlockSpec, validateStateOp } from "./validate.ts";

const STATE_INLINE_CAP = 12_000;

interface CookieView {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite?: string;
  readonly expires?: number;
  readonly session?: boolean;
}

const encodeJsString = (value: string): string => encodeJsLiteral(value);

const parseCookies = (reply: JsonObject): ReadonlyArray<CookieView> => {
  const raw = Array.isArray(reply.cookies) ? reply.cookies : [];
  const out: Array<CookieView> = [];
  for (const item of raw) {
    if (!isJsonObject(item)) continue;
    const name = stringAt(item, "name");
    if (name === undefined) continue;
    const sameSite = stringAt(item, "sameSite");
    const expires = numberAt(item, "expires");
    const sessionFlag = booleanAt(item, "session");
    out.push({
      name,
      value: stringAt(item, "value") ?? "",
      domain: stringAt(item, "domain") ?? "",
      path: stringAt(item, "path") ?? "/",
      secure: booleanAt(item, "secure") === true,
      httpOnly: booleanAt(item, "httpOnly") === true,
      ...(sameSite === undefined ? {} : { sameSite }),
      ...(expires === undefined ? {} : { expires }),
      ...(sessionFlag === undefined ? {} : { session: sessionFlag }),
    });
  }
  return out;
};

const normalizeDomain = (raw: string): string => raw.trim().toLowerCase().replace(/^\.+/, "");

export const cookieInDomain = (cookieDomain: string, filterDomain: string): boolean => {
  const d = normalizeDomain(cookieDomain);
  const f = normalizeDomain(filterDomain);
  if (f.length === 0) return true;
  return d === f || d.endsWith(`.${f}`);
};

const formatCookieLine = (cookie: CookieView): string => {
  const flags: Array<string> = [];
  if (cookie.secure) flags.push("secure");
  if (cookie.httpOnly) flags.push("httpOnly");
  const suffix = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  return `${cookie.name}=${cookie.value} domain=${cookie.domain}${suffix}`;
};

const isPanelRestricted = (error: CdpFailure): boolean =>
  error._tag === "CdpError" && stringAt(error.data, "code") === "PANEL_RESTRICTED";

const cookieUrlsFor = (
  pageUrl: string,
  hint: { readonly url?: string; readonly domain?: string; readonly path?: string },
): ReadonlyArray<string> => {
  const urls: Array<string> = [];
  const add = (candidate: string | undefined) => {
    if (candidate === undefined) return;
    const trimmed = candidate.trim();
    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return;
    if (!urls.includes(trimmed)) urls.push(trimmed);
  };
  add(hint.url);
  if (hint.domain !== undefined) {
    const host = normalizeDomain(hint.domain);
    if (host.length > 0) {
      const path = hint.path !== undefined && hint.path.startsWith("/") ? hint.path : "/";
      add(`https://${host}${path}`);
    }
  }
  add(pageUrl);
  return urls;
};

const getCookiesByUrls = (
  session: Page.Page["session"],
  urls: ReadonlyArray<string>,
): Effect.Effect<JsonObject, CdpFailure> =>
  session.send("Network.getCookies", urls.length > 0 ? { urls: [...urls] } : {});

// Untraced: internal helper called inside Tools.state span.
const readCookieStore = Effect.fnUntraced(function* (
  page: Page.Page,
  hint: { readonly url?: string; readonly domain?: string; readonly path?: string },
): Effect.fn.Return<JsonObject, CdpFailure> {
  const urls = cookieUrlsFor(page.state.model.url, hint);
  // On the Browser panel, Storage.getCookies is restricted; read via Network.getCookies directly.
  if (page.state.lane === "real" && page.state.beforeUnloadHandledByHost) {
    return yield* getCookiesByUrls(page.session, urls);
  }
  const store = yield* Effect.result(page.session.cookieStore());
  if (Result.isSuccess(store)) return store.success;
  if (isPanelRestricted(store.failure)) {
    return yield* getCookiesByUrls(page.session, urls);
  }
  return yield* store.failure;
});

// Untraced: internal helper called inside Tools.state span.
const offloadTextIfLarge = Effect.fnUntraced(function* (
  artifacts: Artifacts.Artifacts["Service"],
  text: string,
) {
  if (utf8ByteLength(text) <= STATE_INLINE_CAP) return text;
  const saved = yield* Effect.result(artifacts.write(text, "txt"));
  if (Result.isFailure(saved)) return truncateText(text, STATE_INLINE_CAP);
  return `${Artifacts.artifactEnvelope(saved.success, text)}\nread with see artifact=${saved.success}`;
});

export interface StateDeps {
  readonly session: Session.Session["Service"];
  readonly artifacts: Artifacts.Artifacts["Service"];
  readonly alerts: Alerts.Alerts["Service"];
}

export const runState = Effect.fn("Tools.state")(function* (
  deps: StateDeps,
  payload: typeof ObuStatePayload.Type,
): Effect.fn.Return<ObuStateResult, ObuWorkerError> {
  const validated = validateStateOp(payload.op);
  if (Result.isFailure(validated)) return yield* validated.failure;

  const tab = yield* deps.session.resolveTab(payload.tab);
  const { page } = tab;
  const { op } = payload;

  return yield* tab.withLock(
    Effect.gen(function* () {
      let body = "";
      let data: Json | undefined;

      switch (op.op) {
        case "cookies": {
          yield* page.session
            .enableNetwork()
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          const pageUrl = page.state.model.url;
          let reply: JsonObject;
          if (op.url !== undefined && op.url.length > 0) {
            reply = yield* page.session
              .send("Network.getCookies", { urls: [op.url] })
              .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          } else if (op.domain !== undefined && op.domain.length > 0) {
            reply = yield* readCookieStore(page, { domain: op.domain }).pipe(
              Effect.mapError((error) => toObuWorkerError(error, "no")),
            );
          } else if (pageUrl.length > 0 && pageUrl !== "about:blank") {
            reply = yield* page.session
              .send("Network.getCookies", { urls: [pageUrl] })
              .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          } else {
            reply = yield* readCookieStore(page, {}).pipe(
              Effect.mapError((error) => toObuWorkerError(error, "no")),
            );
          }
          let cookies = parseCookies(reply);
          if (op.domain !== undefined && op.domain.length > 0) {
            cookies = cookies.filter((cookie) => cookieInDomain(cookie.domain, op.domain!));
          }
          data = cookies.map((cookie) => ({
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
            ...(cookie.expires === undefined ? {} : { expires: cookie.expires }),
            ...(cookie.session === undefined ? {} : { session: cookie.session }),
          }));
          body =
            cookies.length === 0
              ? "(no cookies)"
              : yield* offloadTextIfLarge(deps.artifacts, cookies.map(formatCookieLine).join("\n"));
          break;
        }

        case "set-cookie": {
          yield* page.session
            .enableNetwork()
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          const pageUrl = page.state.model.url;
          const url =
            op.url !== undefined && op.url.length > 0
              ? op.url
              : op.domain === undefined && pageUrl.length > 0 && pageUrl !== "about:blank"
                ? pageUrl
                : undefined;
          if (url === undefined && (op.domain === undefined || op.domain.length === 0)) {
            return yield* new ObuWorkerError({
              code: "BAD_ARGUMENT",
              message: "set-cookie requires url or domain when the page has no URL",
              dispatched: "no",
            });
          }
          const params: Record<string, JsonObject[string]> = {
            name: op.name,
            value: op.value,
            sameSite: op.sameSite ?? "Lax",
          };
          if (url !== undefined) params.url = url;
          if (op.domain !== undefined) params.domain = op.domain;
          if (op.path !== undefined) params.path = op.path;
          if (op.secure !== undefined) params.secure = op.secure;
          if (op.httpOnly !== undefined) params.httpOnly = op.httpOnly;

          const setReply = yield* page.session
            .send("Network.setCookie", params)
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
          if (booleanAt(setReply, "success") === false) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `Chrome refused to set cookie '${op.name}'`,
              dispatched: "unknown",
            });
          }
          const store = yield* readCookieStore(page, {
            ...(url === undefined ? {} : { url }),
            ...(op.domain === undefined ? {} : { domain: op.domain }),
            ...(op.path === undefined ? {} : { path: op.path }),
          }).pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
          const cookies = parseCookies(store);
          const verified = cookies.some(
            (cookie) =>
              cookie.name === op.name &&
              cookie.value === op.value &&
              (op.domain === undefined || cookieInDomain(cookie.domain, op.domain)) &&
              (op.path === undefined || cookie.path === op.path) &&
              (op.secure === undefined || cookie.secure === op.secure) &&
              (op.httpOnly === undefined || cookie.httpOnly === op.httpOnly),
          );
          if (!verified) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `cookie '${op.name}' did not read back from the cookie store`,
              dispatched: "unknown",
            });
          }
          data = { ...params };
          body = `✓ cookie set: ${op.name}=${truncateText(op.value, 40)}`;
          break;
        }

        case "del-cookie": {
          yield* page.session
            .enableNetwork()
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          const delHint = {
            ...(op.url === undefined ? {} : { url: op.url }),
            ...(op.domain === undefined ? {} : { domain: op.domain }),
            ...(op.path === undefined ? {} : { path: op.path }),
          };
          const beforeStore = yield* readCookieStore(page, delHint).pipe(
            Effect.mapError((error) => toObuWorkerError(error, "no")),
          );
          const beforeMatches = parseCookies(beforeStore).filter(
            (cookie) =>
              cookie.name === op.name &&
              (op.domain === undefined || cookieInDomain(cookie.domain, op.domain)),
          );
          if (beforeMatches.length === 0) {
            data = { name: op.name, deleted: false };
            body = `no cookie ${quoteString(op.name)} matched; nothing deleted`;
            break;
          }
          const delParams: Record<string, JsonObject[string]> = { name: op.name };
          if (op.url !== undefined) delParams.url = op.url;
          if (op.domain !== undefined) delParams.domain = op.domain;
          if (op.path !== undefined) delParams.path = op.path;
          yield* page.session
            .send("Network.deleteCookies", delParams)
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));

          const afterStore = yield* readCookieStore(page, delHint).pipe(
            Effect.mapError((error) => toObuWorkerError(error, "unknown")),
          );
          const remaining = parseCookies(afterStore).filter(
            (cookie) =>
              cookie.name === op.name &&
              (op.domain === undefined || cookieInDomain(cookie.domain, op.domain)),
          );
          if (remaining.length > 0) {
            const exactDomain = remaining[0]!.domain;
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `Chrome deletes only an exact domain match; retry with domain ${exactDomain}`,
              dispatched: "unknown",
            });
          }
          data = { name: op.name, deleted: true };
          body = `✓ cookie deleted: ${op.name}`;
          break;
        }

        case "ls":
        case "ss": {
          const storage = op.op === "ls" ? "localStorage" : "sessionStorage";
          const reply = yield* page.session
            .evalIsolated(
              `(()=>{const s=window.${storage};const out={};for(const k of Object.keys(s).sort()){out[k]=String(s.getItem(k)??'');}return out;})()`,
              { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 },
            )
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          const raw = at(reply, "result", "value");
          const record: Record<string, string> = {};
          const lines: Array<string> = [];
          if (isJsonObject(raw)) {
            for (const key of Object.keys(raw).sort()) {
              const val = String(raw[key] ?? "");
              record[key] = val;
              lines.push(`${key}=${val}`);
            }
          } else if (Array.isArray(raw)) {
            for (const row of raw) {
              if (typeof row !== "string") continue;
              lines.push(row);
              const eq = row.indexOf("=");
              if (eq >= 0) {
                record[row.slice(0, eq)] = row.slice(eq + 1);
              }
            }
          }
          data = record;
          body =
            lines.length === 0
              ? `(empty ${storage})`
              : yield* offloadTextIfLarge(deps.artifacts, lines.join("\n"));
          break;
        }

        case "set-ls":
        case "set-ss": {
          const storage = op.op === "set-ls" ? "localStorage" : "sessionStorage";
          const expr = `(()=>{const s=window.${storage};const k=${encodeJsString(op.name)};const v=${encodeJsString(op.value)};s.setItem(k,v);return s.getItem(k)===v;})()`;
          const reply = yield* page.session
            .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 })
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
          if (booleanAt(reply, "result", "value") !== true) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `${storage}.setItem(${quoteString(op.name)}) failed verification`,
              dispatched: "unknown",
            });
          }
          data = { storage, name: op.name, value: op.value };
          body = `✓ ${storage} set: ${op.name}=${truncateText(op.value, 40)}`;
          break;
        }

        case "rm-ls":
        case "rm-ss": {
          const storage = op.op === "rm-ls" ? "localStorage" : "sessionStorage";
          const expr = `(()=>{const s=window.${storage};const k=${encodeJsString(op.name)};s.removeItem(k);return s.getItem(k)===null;})()`;
          const reply = yield* page.session
            .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 })
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
          if (booleanAt(reply, "result", "value") !== true) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `${storage}.removeItem(${quoteString(op.name)}) failed verification`,
              dispatched: "unknown",
            });
          }
          data = { storage, name: op.name, removed: true };
          body = `✓ ${storage} removed: ${op.name}`;
          break;
        }

        case "clear-ls":
        case "clear-ss": {
          const storage = op.op === "clear-ls" ? "localStorage" : "sessionStorage";
          const expr = `(()=>{const s=window.${storage};s.clear();return s.length===0;})()`;
          const reply = yield* page.session
            .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 })
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
          if (booleanAt(reply, "result", "value") !== true) {
            return yield* new ObuWorkerError({
              code: "DRIVER_ERROR",
              message: `${storage}.clear() failed verification`,
              dispatched: "unknown",
            });
          }
          data = { storage, cleared: true };
          body = `✓ ${storage} cleared`;
          break;
        }

        case "block": {
          // `classes` takes precedence over `clear` per obu parity rules.
          if (op.classes !== undefined) {
            const parsed = parseStateBlockSpec(op.classes);
            if (Result.isFailure(parsed)) return yield* parsed.failure;
            yield* page.setBlockClasses(parsed.success);
          } else if (op.clear === true) {
            yield* page.setBlockClasses(0);
          }
          const described = describeBlockClasses(page.state.intercept.mask);
          data = {
            classes: described === "none" ? [] : described.split(", "),
            mask: page.state.intercept.mask,
            blockedUrls: [...page.state.intercept.blockedUrls],
            blockedCount: page.state.intercept.blockedCount,
          };
          body = `blocking: ${described}; ${page.state.intercept.blockedCount} requests blocked since attach`;
          break;
        }
      }

      const notices = yield* drainNotices(page, deps.alerts);
      return {
        text: body,
        notes: [...notices],
        ...(data === undefined ? {} : { data }),
      };
    }),
  );
});
