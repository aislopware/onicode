import * as Effect from "effect/Effect";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";

const LANG_SUBTAG = /^[A-Za-z]{2,8}$/u;
const EXTRA_SUBTAG = /^[A-Za-z0-9]{1,8}$/u;

/**
 * Normalizes a locale to a BCP-47 tag (`en_US` -> `en-US`), or `undefined` when unusable.
 * Also acts as the injection-safety gate because the value is interpolated into JS string literals.
 */
export const normalizeLocale = (raw: string): string | undefined => {
  const tag = raw.replaceAll("_", "-");
  const subtags = tag.split("-");
  const [lang, ...rest] = subtags;
  if (lang === undefined || !LANG_SUBTAG.test(lang)) return undefined;
  if (!rest.every((part) => EXTRA_SUBTAG.test(part))) return undefined;
  return tag;
};

export const localeBase = (locale: string): string => locale.split("-")[0] ?? locale;

export const acceptLanguageHeader = (locale: string): string => {
  const base = localeBase(locale);
  return base.toLowerCase() === locale.toLowerCase() ? locale : `${locale},${base};q=0.9`;
};

const replaceLiteral = (source: string, token: string, value: string): string =>
  source.replaceAll(token, () => value);

export const renderLocaleOverride = (locale: string): string =>
  replaceLiteral(
    replaceLiteral(PAGE_SCRIPTS.stealthLocaleOverride, "__LOCALE__", locale),
    "__LOCALE_BASE__",
    localeBase(locale),
  );

/** WorkerNavigator.language(s) proxy getters; requires `PAGE_SCRIPTS.stealthProxyHelpers` in scope. */
export const workerLocalePatch = (locale: string): string => {
  const base = localeBase(locale);
  const langs =
    base !== locale ? `Object.freeze(['${locale}','${base}'])` : `Object.freeze(['${locale}'])`;
  return `if(typeof WorkerNavigator!=='undefined'){
  var _wl='${locale}';var _wls=${langs};
  _defGet(WorkerNavigator.prototype,'language',_ogs(WorkerNavigator.prototype,'language'),function(th,a,og){og.apply(th,a);return _wl;});
  _defGet(WorkerNavigator.prototype,'languages',_ogs(WorkerNavigator.prototype,'languages'),function(th,a,og){og.apply(th,a);return _wls;});
}`;
};

export const applyTimezoneOverride = (
  session: CdpSession,
  timezoneId: string,
  timeoutMs?: number,
): Effect.Effect<boolean> =>
  session.send("Emulation.setTimezoneOverride", { timezoneId }, timeoutMs).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning(`[obu] WARNING: timezone override failed: ${error.message}`).pipe(
        Effect.as(false),
      ),
    ),
    Effect.withSpan("stealth.applyTimezoneOverride"),
  );

export const applyLocaleOverride = Effect.fn("stealth.applyLocaleOverride")(function* (
  session: CdpSession,
  locale: string | undefined,
  options?: {
    readonly includeAcceptLanguage?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  },
) {
  const timeoutMs = options?.timeoutMs;
  const params = locale === undefined ? {} : { locale };
  yield* session.send("Emulation.setLocaleOverride", params, timeoutMs).pipe(Effect.ignore);
  if (options?.includeAcceptLanguage !== false) {
    const headers = locale === undefined ? {} : { "Accept-Language": acceptLanguageHeader(locale) };
    yield* session.send("Network.setExtraHTTPHeaders", { headers }, timeoutMs).pipe(Effect.ignore);
  }
});
