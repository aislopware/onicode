import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  booleanAt,
  encodeJsLiteral,
  isJsonObject,
  stringAt,
} from "../cdp/json.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";
import { ObuWorkerError } from "../rpc/errors.ts";

export const HANDOFF_PASSTHROUGH_NOTE =
  "full-thread expansion is not available; items are the DOM view";

const SITE_ADAPTER_KEYS = [
  "adaptersReddit",
  "adaptersX",
  "adaptersHn",
  "adaptersGithub",
  "adaptersYoutube",
  "adaptersSearch",
  "adaptersStackexchange",
  "adaptersWikipedia",
  "adaptersAmazon",
  "adaptersPackages",
] as const;

const replaceLiteral = (source: string, token: string, value: string): string =>
  source.replaceAll(token, () => value);

const parseJsonString = (raw: string): Json | undefined => {
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return undefined;
  }
};

const encodeJsString = (value: string): string => encodeJsLiteral(value);

/** Assembles `auto_extract.js` with all in-page site adapters and the JSON-LD fallback. */
export const buildAutoExtractScript = (limit: number, postMarker: boolean): string => {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const adapters = `${SITE_ADAPTER_KEYS.map((key) => PAGE_SCRIPTS[key]).join("\n")}\n`;
  let script: string = PAGE_SCRIPTS.toolsAutoExtract;
  script = replaceLiteral(script, "__SITE_ADAPTERS__", adapters);
  script = replaceLiteral(script, "__JSONLD_FALLBACK__", PAGE_SCRIPTS.adaptersJsonld);
  script = replaceLiteral(script, "__LIMIT__", String(safeLimit));
  script = replaceLiteral(script, "__POST_MARKER__", postMarker ? "true" : "false");
  return script;
};

const isHandoffMarker = (value: Json | undefined): boolean =>
  isJsonObject(value) && booleanAt(value, "handoff") === true;

const attachNote = (data: Json, note: string): Json => {
  if (!isJsonObject(data)) return data;
  const existing = stringAt(data, "note");
  const combined =
    existing === undefined || existing.length === 0
      ? note
      : existing.includes(note)
        ? existing
        : `${existing}; ${note}`;
  return { ...data, note: combined };
};

const trimPreview = (data: Json): Json => {
  if (!isJsonObject(data) || !Array.isArray(data.items)) return data;
  const total = data.items.length;
  const sample = data.items.slice(0, 5);
  return {
    ...data,
    preview: true,
    total_items: total,
    items: sample,
  };
};

export interface AutoExtractResult {
  readonly data: Json;
  readonly notes: ReadonlyArray<string>;
}

// Untraced: single-attempt helper called inside Tools.runAutoExtract span.
const evalAutoExtractOnce = Effect.fnUntraced(function* (
  session: CdpSession,
  limit: number,
  postMarker: boolean,
) {
  const script = buildAutoExtractScript(limit, postMarker);
  const reply = yield* session
    .evalIsolated(script, {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 15_000,
    })
    .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
  const raw = at(reply, "result", "value");
  if (typeof raw === "string") {
    return parseJsonString(raw) ?? { raw };
  }
  return (raw ?? { error: "no repeated list found", items: [] }) as Json;
});

/** Runs in-page `auto_extract.js` with up to 2 hydration retries and Reddit/X DOM pass-through. */
export const runAutoExtract = Effect.fn("Tools.runAutoExtract")(function* (
  session: CdpSession,
  options?: { readonly limit?: number; readonly preview?: boolean },
): Effect.fn.Return<AutoExtractResult, ObuWorkerError> {
  const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 50)));
  const notes: Array<string> = [];

  let data = yield* evalAutoExtractOnce(session, limit, true);

  for (let retry = 0; retry < 2; retry += 1) {
    const emptyItems =
      isJsonObject(data) &&
      !isHandoffMarker(data) &&
      Array.isArray(data.items) &&
      data.items.length === 0;
    if (!emptyItems) break;
    yield* Effect.sleep(Duration.millis(250));
    data = yield* evalAutoExtractOnce(session, limit, true);
  }

  // Reddit/X network fetchers are intentionally omitted: fall through to their in-page DOM adapters.
  if (isHandoffMarker(data)) {
    const domView = yield* evalAutoExtractOnce(session, limit, false);
    data = attachNote(domView, HANDOFF_PASSTHROUGH_NOTE);
    notes.push(HANDOFF_PASSTHROUGH_NOTE);
  }

  if (options?.preview === true) {
    data = trimPreview(data);
  }

  return { data, notes };
});

export interface PagerInfo {
  readonly kind: string;
  readonly next?: string;
}

export const detectPager = Effect.fn("Tools.detectPager")(function* (session: CdpSession) {
  const reply = yield* session
    .evalIsolated(PAGE_SCRIPTS.toolsDetectPager, {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const raw = at(reply, "result", "value");
  const parsed = typeof raw === "string" ? parseJsonString(raw) : raw;
  if (!isJsonObject(parsed)) return undefined;
  const kind = stringAt(parsed, "kind") ?? stringAt(parsed, "type");
  if (kind === undefined || kind.length === 0) return undefined;
  const next = stringAt(parsed, "next") ?? stringAt(parsed, "href");
  const info: PagerInfo = { kind, ...(next === undefined ? {} : { next }) };
  return info;
});

const compileFieldRead = (containerVar: string, spec: Json): Result.Result<string, string> => {
  if (typeof spec === "string") {
    return Result.succeed(`read(${containerVar},${encodeJsString(spec)},false)`);
  }
  if (isJsonObject(spec) && typeof spec.sel === "string") {
    const rawFlag = spec.raw === true ? "true" : "false";
    return Result.succeed(`read(${containerVar},${encodeJsString(spec.sel)},${rawFlag})`);
  }
  return Result.fail("template field must be a selector string or {sel, raw?}");
};

/** Builds the `__LISTS__` snippet substituted into `template_extract.js`. */
export const buildTemplateExtractScript = (
  template: JsonObject,
): Result.Result<string, ObuWorkerError> => {
  const entries: Array<string> = [];

  for (const [key, spec] of Object.entries(template)) {
    const encodedKey = encodeJsString(key);
    if (typeof spec === "string" || (isJsonObject(spec) && typeof spec.sel === "string")) {
      const compiled = compileFieldRead("document", spec);
      if (Result.isFailure(compiled)) {
        return Result.fail(
          new ObuWorkerError({
            code: "BAD_ARGUMENT",
            message: `invalid template entry '${key}': ${compiled.failure}`,
            dispatched: "no",
          }),
        );
      }
      entries.push(
        `${encodedKey}:(()=>{const r=${compiled.success};if(r.om){st.om++;return null;}return r.v;})()`,
      );
      continue;
    }

    if (isJsonObject(spec)) {
      const containerSel =
        typeof spec.each === "string"
          ? spec.each
          : typeof spec.selector === "string"
            ? spec.selector
            : undefined;
      const fields = isJsonObject(spec.fields) ? spec.fields : undefined;
      if (containerSel !== undefined && fields !== undefined) {
        const fieldLines: Array<string> = [];
        for (const [fieldKey, fieldSpec] of Object.entries(fields)) {
          const compiled = compileFieldRead("c", fieldSpec);
          if (Result.isFailure(compiled)) {
            return Result.fail(
              new ObuWorkerError({
                code: "BAD_ARGUMENT",
                message: `invalid template field '${key}.${fieldKey}': ${compiled.failure}`,
                dispatched: "no",
              }),
            );
          }
          fieldLines.push(
            `{const r=${compiled.success};if(r.om){st.om++;}else{row[${encodeJsString(fieldKey)}]=r.v;}}`,
          );
        }
        entries.push(
          `${encodedKey}:collect(document,${encodeJsString(containerSel)},st).map(c=>{const row={};${fieldLines.join("")}return row;})`,
        );
        continue;
      }
    }

    return Result.fail(
      new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: `invalid template entry '${key}': expected selector string, {sel, raw?}, or {each, fields}`,
        dispatched: "no",
      }),
    );
  }

  entries.push("__obu_meta:{cross:st.cross,budget:st.hit,omitted:st.om}");
  const script = replaceLiteral(PAGE_SCRIPTS.toolsTemplateExtract, "__LISTS__", entries.join(","));
  return Result.succeed(script);
};

export const runTemplateExtract = Effect.fn("Tools.runTemplateExtract")(function* (
  session: CdpSession,
  template: JsonObject,
): Effect.fn.Return<Json, ObuWorkerError> {
  const built = buildTemplateExtractScript(template);
  if (Result.isFailure(built)) return yield* built.failure;
  const reply = yield* session
    .evalIsolated(built.success, {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 15_000,
    })
    .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
  return (at(reply, "result", "value") ?? {}) as Json;
});
