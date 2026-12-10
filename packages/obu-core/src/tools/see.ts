import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Alerts from "../browser/alerts.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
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
  toJsonText,
} from "../cdp/json.ts";
import { utf8ByteLength } from "../cdp/utf8.ts";
import * as Artifacts from "../core/Artifacts.ts";
import { formatConsoleEntries } from "../page/console.ts";
import type { Page, PageDelta } from "../page/model.ts";
import { JS_PREAMBLE } from "../page/perception/capture.ts";
import {
  type RawElement,
  type RefEntry,
  capturePhase,
  formatSelectTokens,
  shortUrl,
  truncateText,
} from "../page/refs.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { ObuSeePayload, ObuSeeResult } from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { runAutoExtract, runTemplateExtract } from "./extract.ts";
import { drainNotices } from "./notices.ts";
import { validateSeeArgs } from "./validate.ts";

const DEFAULT_BUDGET = 8_000;
const DEFAULT_LIMIT = 50;
const CAP_6K = 6_000;
const CAP_8K = 8_000;
const CAP_12K = 12_000;
const MAX_INLINE_LOG_LINES = 30;

const encodeJsString = (value: string): string => encodeJsLiteral(value);

const parseJsonSafe = (raw: string): Json | undefined => {
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return undefined;
  }
};

// Untraced: internal helper called inside Tools.see span.
const offloadIfLarge = Effect.fnUntraced(function* (
  artifacts: Artifacts.Artifacts["Service"],
  content: string,
  capBytes: number,
  ext: "json" | "txt",
) {
  if (utf8ByteLength(content) <= capBytes) return content;
  const saved = yield* Effect.result(artifacts.write(content, ext));
  if (Result.isFailure(saved)) {
    return truncateText(content, capBytes);
  }
  const envelope = Artifacts.artifactEnvelope(saved.success, content);
  return ext === "json" ? envelope : `${envelope}\nread with see artifact=${saved.success}`;
});

const formatRefLine = (entry: RefEntry): string => {
  const parts: Array<string> = [`[${entry.id}]`, entry.role];
  if (entry.name.length > 0) parts.push(JSON.stringify(entry.name));
  if (entry.value !== undefined && entry.value.length > 0) {
    const shown = entry.inputType === "password" ? "****" : truncateText(entry.value, 80);
    parts.push(`val=${JSON.stringify(shown)}`);
  }
  if (
    entry.placeholder !== undefined &&
    entry.placeholder.length > 0 &&
    (entry.value ?? "").length === 0
  ) {
    parts.push(`placeholder=${JSON.stringify(truncateText(entry.placeholder, 60))}`);
  }
  if (entry.state !== undefined && entry.state.length > 0) {
    parts.push(`(${entry.state})`);
  }
  if (entry.href !== undefined && entry.href.length > 0) {
    parts.push(`-> ${shortUrl(entry.href, 72)}`);
  }
  if (entry.select !== undefined) {
    parts.push(`options=[${formatSelectTokens(entry.select)}]`);
  }
  if (entry.ctx !== undefined && entry.ctx.length > 0) {
    parts.push(`in ${entry.ctx}`);
  }
  return parts.join(" ");
};

const renderModelView = (
  page: Page,
  options: { readonly budget: number; readonly filter?: string; readonly includeContent: boolean },
): string => {
  const cap = page.state.model.capture;
  const phase = capturePhase(cap);
  const filterLower = options.filter?.trim().toLowerCase();
  const entries = [...page.state.model.refTable.entries.values()];
  const filtered =
    filterLower !== undefined && filterLower.length > 0
      ? entries.filter(
          (entry) =>
            entry.role.toLowerCase().includes(filterLower) ||
            entry.name.toLowerCase().includes(filterLower) ||
            (entry.ctx ?? "").toLowerCase().includes(filterLower) ||
            (entry.href ?? "").toLowerCase().includes(filterLower),
        )
      : entries;

  const lines: Array<string> = [
    `url: ${cap.url || "(blank)"}`,
    `title: ${cap.title || "(untitled)"}`,
    `phase: ${phase} | viewport: ${cap.viewportWidth}x${cap.viewportHeight} | scroll: ${cap.scrollY}/${cap.scrollHeight} | elements: ${filtered.length}`,
  ];

  let used = lines.join("\n").length;
  for (const entry of filtered) {
    const line = formatRefLine(entry);
    if (used + line.length + 1 > options.budget) {
      lines.push(`... (${filtered.length - (lines.length - 3)} more elements truncated)`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }

  if ((options.includeContent || filtered.length <= 3) && cap.text.length > 0) {
    const remaining = Math.max(200, options.budget - used - 24);
    lines.push("--- content ---");
    lines.push(truncateText(cap.text, remaining));
  }

  return lines.join("\n");
};

const renderDeltaText = (page: Page, delta: PageDelta): string => {
  const cap = page.state.model.capture;
  const lines: Array<string> = [
    `url: ${cap.url} | title: ${cap.title} | phase: ${capturePhase(cap)}`,
  ];
  if (delta.urlChanged) lines.push("navigated: true");
  if (delta.added.length > 0) {
    lines.push(`added (${delta.added.length}):`);
    for (const entry of delta.added.slice(0, 30)) {
      lines.push(`  + ${formatRefLine(entry)}`);
    }
  }
  if (delta.removed.length > 0) {
    lines.push(`removed (${delta.removed.length}): ${delta.removed.slice(0, 30).join(", ")}`);
  }
  if (delta.stateChanges.length > 0) {
    lines.push(`changed (${delta.stateChanges.length}):`);
    for (const change of delta.stateChanges.slice(0, 30)) {
      lines.push(
        `  ~ [${change.id}] ${change.role} ${JSON.stringify(change.name)} ${change.field}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`,
      );
    }
  }
  if (
    !delta.urlChanged &&
    delta.added.length === 0 &&
    delta.removed.length === 0 &&
    delta.stateChanges.length === 0
  ) {
    lines.push("(no changes)");
  }
  return lines.join("\n");
};

const buildFindByTextExpr = (query: string, includeHidden: boolean): string =>
  `(()=>{${JS_PREAMBLE}` +
  `const q=${encodeJsString(query)};const ql=q.toLowerCase();` +
  `const nodes=deepAll(document,sel);const seen=new Map();const hits=[];` +
  `for(let i=0;i<nodes.length;i++){` +
  `const n=nodes[i];const r=role(n);if(r==='hidden')continue;` +
  `const nm=(name(n,false)||'').trim();const lm=landmarkOf(n)||'';const cx=ctxOf(n)||'';` +
  `const key=r+'|'+nm+'|'+lm+'|'+cx;const occ=(seen.get(key)||0)+1;seen.set(key,occ);` +
  `if(!${includeHidden ? "true" : "vis(n)"})continue;` +
  `const nml=nm.toLowerCase();` +
  `const al=(n.getAttribute&&n.getAttribute('aria-label')||'').trim();const all=al.toLowerCase();` +
  `const ph=(n.getAttribute&&n.getAttribute('placeholder')||'').trim();const phl=ph.toLowerCase();` +
  `const ti=(n.getAttribute&&n.getAttribute('title')||'').trim();const til=ti.toLowerCase();` +
  `const alt=(n.getAttribute&&n.getAttribute('alt')||'').trim();const altl=alt.toLowerCase();` +
  `let score=0;` +
  `if(nm===q)score=100;else if(nml===ql)score=80;else if(nm.includes(q))score=70;else if(nml.includes(ql))score=60;` +
  `else if(all===ql)score=50;else if(phl===ql)score=45;else if(til===ql)score=40;else if(altl===ql)score=35;` +
  `else if(all.includes(ql))score=30;else if(phl.includes(ql))score=25;` +
  `if(score<=0)continue;` +
  `const tag=(n.tagName||'').toLowerCase();` +
  `const sig=fnv(key+'|'+occ+'|'+tag).toString(16);` +
  `const rect=n.getBoundingClientRect();` +
  `hits.push({sig,score,role:r,name:nm.slice(0,160),ctx:cx,box:{x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height)}});` +
  `}` +
  `hits.sort((a,b)=>b.score-a.score);` +
  `return hits.slice(0,30);})()`;

interface FindMatch {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly ctx: string;
  readonly score: number;
}

// Untraced: internal helper called inside Tools.see span.
const runFindByText = Effect.fnUntraced(function* (
  page: Page,
  query: string,
  includeHidden = false,
) {
  const reply = yield* page.session
    .evalIsolated(buildFindByTextExpr(query, includeHidden), {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 8_000,
    })
    .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
  const raw = at(reply, "result", "value");
  if (!Array.isArray(raw)) return [] as ReadonlyArray<FindMatch>;

  const adopted: Array<RawElement> = [];
  const scored: Array<{ readonly sig: string; readonly score: number; readonly ctx: string }> = [];
  for (const item of raw) {
    if (!isJsonObject(item)) continue;
    const sig = stringAt(item, "sig");
    const role = stringAt(item, "role");
    if (sig === undefined || role === undefined) continue;
    const name = stringAt(item, "name") ?? "";
    const ctx = stringAt(item, "ctx") ?? "";
    const score = numberAt(item, "score") ?? 0;
    const rawBox = item.box;
    let box: RawElement["box"];
    if (isJsonObject(rawBox)) {
      const x = numberAt(rawBox, "x");
      const y = numberAt(rawBox, "y");
      const width = numberAt(rawBox, "width");
      const height = numberAt(rawBox, "height");
      if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
        box = { x, y, width, height };
      }
    }
    adopted.push({
      sig,
      role,
      name,
      ...(ctx.length > 0 ? { ctx } : {}),
      ...(box === undefined ? {} : { box }),
    });
    scored.push({ sig, score, ctx });
  }

  // Adopt matched elements into the live ref table so returned refs are immediately actionable.
  const existingEntries = [...page.state.model.refTable.entries.values()];
  const existingSigs = new Set(existingEntries.map((entry) => entry.sig));
  const merged: Array<RawElement> = [
    ...existingEntries.map((entry) => ({
      sig: entry.sig,
      role: entry.role,
      name: entry.name,
      ...(entry.value === undefined ? {} : { value: entry.value }),
      ...(entry.state === undefined ? {} : { state: entry.state }),
      ...(entry.href === undefined ? {} : { href: entry.href }),
      ...(entry.ctx === undefined ? {} : { ctx: entry.ctx }),
      ...(entry.box === undefined ? {} : { box: entry.box }),
    })),
    ...adopted.filter((el) => !existingSigs.has(el.sig)),
  ];
  if (adopted.length > 0) {
    page.state.model.refTable.ingest(page.state.model.url, merged);
  }

  const out: Array<FindMatch> = [];
  for (const item of scored) {
    const id = page.state.model.refTable.bySig.get(item.sig);
    const entry = id === undefined ? undefined : page.state.model.refTable.lookup(id);
    if (entry !== undefined) {
      out.push({
        ref: entry.id,
        role: entry.role,
        name: entry.name,
        ctx: item.ctx,
        score: item.score,
      });
    }
  }
  return out;
});

// Untraced: internal helper called inside Tools.see span.
const readScopedElementText = Effect.fnUntraced(function* (
  page: Page,
  scope: string,
  budget: number,
) {
  const safeBudget = Math.max(200, Math.min(5_000, budget));
  let entry = page.state.model.refTable.lookup(scope);

  // If the ref is missing/stale, try healing via text search or reading via LocatorBridge.
  if (entry === undefined) {
    const locatorRead = yield* Effect.result(
      page.locator.read(page.session, scope, "innerText", 5_000),
    );
    if (Result.isSuccess(locatorRead) && typeof locatorRead.success === "string") {
      return truncateText(locatorRead.success, safeBudget);
    }
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: `unknown scope ref '${scope}'; run see to refresh refs`,
      dispatched: "no",
    });
  }

  const healed = yield* runFindByText(
    page,
    entry.name,
    entry.role === "textbox" || entry.role === "combobox",
  ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FindMatch>));
  if (healed.length > 0 && healed[0] !== undefined) {
    entry = page.state.model.refTable.lookup(healed[0].ref) ?? entry;
  }

  const expr =
    `(()=>{${JS_PREAMBLE}` +
    `const targetSig=${encodeJsString(entry.sig)};` +
    `const nodes=deepAll(document,sel);const seen=new Map();` +
    `for(const n of nodes){const r=role(n);if(r==='hidden')continue;` +
    `const nm=(name(n,false)||'').trim();const lm=landmarkOf(n)||'';const cx=ctxOf(n)||'';` +
    `const key=r+'|'+nm+'|'+lm+'|'+cx;const occ=(seen.get(key)||0)+1;seen.set(key,occ);` +
    `const tag=(n.tagName||'').toLowerCase();` +
    `if(fnv(key+'|'+occ+'|'+tag).toString(16)===targetSig){` +
    `return String(n.innerText||n.textContent||'').replace(/\\s+/g,' ').trim().slice(0,${safeBudget});` +
    `}}return null;})()`;

  const reply = yield* page.session
    .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 })
    .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
  const text = stringAt(reply, "result", "value");
  return text ?? formatRefLine(entry);
});

// Untraced: internal helper called inside Tools.see span.
const isPdfDocument = Effect.fnUntraced(function* (session: CdpSession, url: string) {
  if (/\.pdf(?:[?#]|$)/i.test(url)) return true;
  const reply = yield* session
    .evalIsolated(
      "Boolean(document.contentType==='application/pdf'||document.querySelector('embed[type=\"application/pdf\"]'))",
      { returnByValue: true, awaitPromise: false, timeoutMs: 3_000 },
    )
    .pipe(Effect.orElseSucceed(() => undefined));
  return booleanAt(reply, "result", "value") === true;
});

export interface SeeDeps {
  readonly session: Session.Session["Service"];
  readonly artifacts: Artifacts.Artifacts["Service"];
  readonly alerts: Alerts.Alerts["Service"];
}

export const runSee = Effect.fn("Tools.see")(function* (
  deps: SeeDeps,
  payload: typeof ObuSeePayload.Type,
): Effect.fn.Return<ObuSeeResult, ObuWorkerError> {
  const { args } = payload;
  const validated = validateSeeArgs(args);
  if (Result.isFailure(validated)) return yield* validated.failure;

  // 1. Artifact paging runs directly against disk without launching a browser.
  if (args.artifact !== undefined) {
    const offset = args.offset ?? 0;
    const text = yield* (
      args.items === true
        ? deps.artifacts.readItems(args.artifact, offset, args.limit ?? DEFAULT_LIMIT)
        : args.format === "json"
          ? deps.artifacts.readJson(args.artifact, offset, args.limit ?? 20_000)
          : deps.artifacts.read(args.artifact, offset, args.limit ?? 20_000)
    ).pipe(
      Effect.mapError(
        (error) =>
          new ObuWorkerError({
            code: "BAD_ARGUMENT",
            message: error.message,
            dispatched: "no",
          }),
      ),
    );
    const parsedData =
      args.format === "json" || args.items === true ? parseJsonSafe(text) : undefined;
    return {
      text,
      images: [],
      notes: [],
      ...(parsedData === undefined ? {} : { data: parsedData }),
    };
  }

  const tab = yield* deps.session.resolveTab(payload.tab);
  const { page } = tab;
  const budget = args.budget ?? DEFAULT_BUDGET;
  const limit = args.limit ?? DEFAULT_LIMIT;

  const outcome = yield* tab.withLock(
    Effect.gen(function* () {
      let body = "";
      let structuredData: Json | undefined;
      const extraNotes: Array<string> = [];

      // 2. Delta / changes view.
      if (args.changes === true) {
        yield* page.capture().pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        const delta = page.state.model.lastDelta ?? {
          urlChanged: false,
          titleChanged: false,
          added: [],
          removed: [],
          stateChanges: [],
        };
        if (args.format === "json") {
          const cap = page.state.model.capture;
          const deltaObj: Json = {
            url: cap.url,
            title: cap.title,
            phase: capturePhase(cap),
            navigated: delta.urlChanged,
            added: delta.added.map((entry) => ({
              ref: entry.id,
              role: entry.role,
              name: entry.name,
            })),
            removed: [...delta.removed],
            changed: delta.stateChanges.map((change) => ({
              ref: change.id,
              field: change.field,
              before: change.before,
              after: change.after,
            })),
          };
          body = yield* offloadIfLarge(deps.artifacts, toJsonText(deltaObj), CAP_12K, "json");
          structuredData = parseJsonSafe(body) ?? deltaObj;
        } else {
          body = renderDeltaText(page, delta);
        }
      }
      // 3. Content / markdown mode.
      else if (args.mode === "content") {
        const pdf = yield* isPdfDocument(page.session, page.state.model.url);
        if (pdf) {
          body =
            "PDF document detected. Direct PDF download is unavailable in this mode; inspect metadata or open the PDF externally.";
        } else if (args.scope !== undefined) {
          body = yield* page
            .markdownScoped(args.scope, budget)
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        } else {
          body = yield* page
            .markdown(budget)
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        }
      }
      // 4. Outline mode.
      else if (args.mode === "outline") {
        body = yield* page
          .outline(limit)
          .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        if (body.length === 0) body = "(no headings or landmarks)";
      }
      // 5. Logs (console, network, xhr).
      else if (args.logs !== undefined) {
        if (args.logs === "console") {
          const entries = yield* page
            .readConsole({ maxEntries: Math.min(200, Math.max(1, limit)) })
            .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
          if (args.format === "json") {
            const entriesObj: Json = entries.map((entry) => ({
              level: entry.level,
              text: entry.text,
              ...(entry.source === undefined ? {} : { source: entry.source }),
              ...(entry.lineNumber === undefined ? {} : { lineNumber: entry.lineNumber }),
              timestampMs: entry.timestampMs,
            }));
            body = yield* offloadIfLarge(deps.artifacts, toJsonText(entriesObj), CAP_12K, "json");
            structuredData = parseJsonSafe(body) ?? entriesObj;
          } else {
            const rendered = formatConsoleEntries(entries);
            const lines = rendered.split("\n");
            body =
              lines.length > MAX_INLINE_LOG_LINES
                ? yield* offloadIfLarge(deps.artifacts, rendered, 0, "txt")
                : rendered;
          }
        } else if (args.logs === "network") {
          const entries = page.state.network.entries.slice(-Math.min(50, Math.max(1, limit)));
          if (args.format === "json") {
            const entriesObj: Json = entries.map((entry) => ({
              method: entry.method,
              url: entry.url,
              resourceType: entry.resourceType,
              ...(entry.status === undefined ? {} : { status: entry.status }),
              ...(entry.failed === undefined ? {} : { failed: entry.failed }),
              ...(entry.errorText === undefined ? {} : { errorText: entry.errorText }),
            }));
            body = yield* offloadIfLarge(deps.artifacts, toJsonText(entriesObj), CAP_12K, "json");
            structuredData = parseJsonSafe(body) ?? entriesObj;
          } else if (entries.length === 0) {
            body = "(no network entries)";
          } else {
            const rendered = entries
              .map(
                (entry) =>
                  `${entry.method} ${entry.status ?? (entry.failed ? "FAIL" : "PENDING")} [${entry.resourceType}] ${entry.url}${entry.errorText ? ` (${entry.errorText})` : ""}`,
              )
              .join("\n");
            body =
              entries.length > MAX_INLINE_LOG_LINES
                ? yield* offloadIfLarge(deps.artifacts, rendered, 0, "txt")
                : rendered;
          }
        } else {
          const entries = page.state.network.xhrs.slice(-Math.min(128, Math.max(1, limit)));
          if (args.format === "json") {
            const entriesObj: Json = entries.map((entry) => ({
              method: entry.method,
              url: entry.url,
              ...(entry.status === undefined ? {} : { status: entry.status }),
              ...(entry.failed === undefined ? {} : { failed: entry.failed }),
              ...(entry.errorText === undefined ? {} : { errorText: entry.errorText }),
            }));
            body = yield* offloadIfLarge(deps.artifacts, toJsonText(entriesObj), CAP_12K, "json");
            structuredData = parseJsonSafe(body) ?? entriesObj;
          } else if (entries.length === 0) {
            body = "(no xhr entries)";
          } else {
            const rendered = entries
              .map(
                (entry) =>
                  `${entry.method} ${entry.status ?? (entry.failed ? "FAIL" : "PENDING")} ${entry.url}${entry.errorText ? ` (${entry.errorText})` : ""}`,
              )
              .join("\n");
            body =
              entries.length > MAX_INLINE_LOG_LINES
                ? yield* offloadIfLarge(deps.artifacts, rendered, 0, "txt")
                : rendered;
          }
        }
      }
      // 6. Template JSON extraction.
      else if (args.extract === "json") {
        const result = yield* runTemplateExtract(page.session, args.template as JsonObject);
        body = yield* offloadIfLarge(deps.artifacts, toJsonText(result), CAP_6K, "json");
        structuredData = parseJsonSafe(body) ?? result;
      }
      // 7. Auto extraction (in-page adapters + JSON-LD + Reddit/X DOM pass-through).
      else if (args.extract === "auto") {
        const extracted = yield* runAutoExtract(page.session, {
          limit,
          ...(args.preview === undefined ? {} : { preview: args.preview }),
        });
        for (const note of extracted.notes) extraNotes.push(note);
        body = yield* offloadIfLarge(deps.artifacts, toJsonText(extracted.data), CAP_12K, "json");
        structuredData = parseJsonSafe(body) ?? extracted.data;
      }
      // 8. Find by text.
      else if (args.find !== undefined) {
        const matches = yield* runFindByText(page, args.find);
        if (args.format === "json") {
          const findObj: Json = {
            query: args.find,
            count: matches.length,
            matches: matches.map((match) => ({
              ref: match.ref,
              role: match.role,
              name: match.name,
              ctx: match.ctx,
              score: match.score,
            })),
          };
          body = yield* offloadIfLarge(deps.artifacts, toJsonText(findObj), CAP_8K, "json");
          structuredData = parseJsonSafe(body) ?? findObj;
        } else if (matches.length === 0) {
          body = `no actionable elements matched ${quoteString(args.find)}`;
        } else {
          body = matches
            .map(
              (match) =>
                `[${match.ref}] ${match.role} ${quoteString(match.name)} (score=${match.score}${match.ctx ? `, in ${match.ctx}` : ""})`,
            )
            .join("\n");
        }
      }
      // 9. Basic links / forms extraction.
      else if (args.extract === "links" || args.extract === "forms") {
        const result: Json = yield* page
          .extractBasic(args.extract, limit)
          .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        body = yield* offloadIfLarge(deps.artifacts, toJsonText(result), CAP_6K, "json");
        structuredData = parseJsonSafe(body) ?? result;
      }
      // 10. Scoped text read in model mode.
      else if (args.scope !== undefined) {
        body = yield* readScopedElementText(page, args.scope, budget);
      }
      // 11. Default model view.
      else {
        yield* page.capture().pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        body = renderModelView(page, {
          budget,
          ...(args.filter === undefined ? {} : { filter: args.filter }),
          includeContent: args.content === true,
        });
      }

      const drained = yield* drainNotices(page, deps.alerts);
      const combinedNotes = [
        ...extraNotes,
        ...drained.filter((note) => !extraNotes.includes(note)),
      ];
      return {
        text: body,
        notes: combinedNotes,
        ...(structuredData === undefined ? {} : { data: structuredData }),
      };
    }),
  );

  return {
    text: outcome.text,
    images: [],
    notes: outcome.notes,
    ...(outcome.data === undefined ? {} : { data: outcome.data }),
  };
});
