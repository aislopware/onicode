import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CdpEvent } from "../cdp/CdpClient.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { type Json, at, isJsonObject, numberAt, stringAt } from "../cdp/json.ts";

export const MAX_CONSOLE_ENTRIES = 200;
export const MAX_CONSOLE_TEXT_CHARS = 400;
const MAX_OBJECT_EXPANSIONS = 40;
const DEFAULT_COLLECT_MS = 120;

export interface ConsoleEntry {
  readonly level: string;
  readonly text: string;
  readonly source?: string;
  readonly lineNumber?: number;
  readonly timestampMs: number;
}

const truncate = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;

const stringifyValue = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

const formatStackTop = (stackTrace: unknown): string | undefined => {
  if (!isJsonObject(stackTrace)) return undefined;
  const frames = stackTrace.callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return undefined;
  const parts: Array<string> = [];
  for (let i = 0; i < Math.min(3, frames.length); i += 1) {
    const frame = frames[i];
    if (!isJsonObject(frame)) continue;
    const fn = stringAt(frame, "functionName") ?? "<anonymous>";
    const url = stringAt(frame, "url") ?? "";
    const line = numberAt(frame, "lineNumber");
    const loc = url.length > 0 ? `${url}${line !== undefined ? `:${line + 1}` : ""}` : "<eval>";
    parts.push(`${fn} (${loc})`);
  }
  return parts.length > 0 ? parts.join(" <- ") : undefined;
};

const formatRemoteArgSync = (
  arg: unknown,
): { readonly text: string; readonly expandObjectId?: string } => {
  if (!isJsonObject(arg)) return { text: stringifyValue(arg) };
  const type = stringAt(arg, "type");
  const subtype = stringAt(arg, "subtype");
  if (type === "string" || type === "number" || type === "boolean") {
    return { text: stringifyValue(arg.value) };
  }
  if (type === "undefined") return { text: "undefined" };
  if (subtype === "null") return { text: "null" };
  const unserializable = stringAt(arg, "unserializableValue");
  if (unserializable !== undefined) return { text: unserializable };
  const description = stringAt(arg, "description") ?? type ?? "object";
  const objectId = stringAt(arg, "objectId");
  const expandable =
    objectId !== undefined && type === "object" && (subtype === undefined || subtype === "array");
  return {
    text: description,
    ...(expandable ? { expandObjectId: objectId } : {}),
  };
};

const expandRemoteObject = Effect.fnUntraced(function* (session: CdpSession, objectId: string) {
  const reply = yield* session
    .send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration:
          "function(){try{return JSON.stringify(this);}catch(e){return String(this);}}",
        returnByValue: true,
      },
      1_500,
    )
    .pipe(Effect.orElseSucceed(() => undefined));
  const value = stringAt(reply, "result", "value");
  return value === undefined ? undefined : truncate(value, MAX_CONSOLE_TEXT_CHARS);
});

export const formatConsoleEntries = (entries: ReadonlyArray<ConsoleEntry>): string => {
  if (entries.length === 0) return "(no console entries)";
  return entries
    .map((entry) => {
      const loc =
        entry.source !== undefined && entry.source.length > 0
          ? ` (${entry.source}${entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ""})`
          : "";
      return `[${entry.level}] ${entry.text}${loc}`;
    })
    .join("\n");
};

const isIsolatedContext = (isolatedContextIds: ReadonlySet<number>, params: unknown): boolean => {
  const ctxId = numberAt(params, "executionContextId");
  return ctxId !== undefined && isolatedContextIds.has(ctxId);
};

/**
 * Reads buffered console messages and uncaught exceptions in a strictly bounded
 * `Runtime.enable` / `Runtime.disable` bracket. This is the only place `Runtime.enable`
 * is ever called, and `Effect.ensuring` guarantees `Runtime.disable` always runs.
 */
export const readConsoleLog = Effect.fn("Console.readConsoleLog")(function* (
  session: CdpSession,
  options?: { readonly collectMs?: number; readonly maxEntries?: number },
) {
  const collectMs = Math.max(0, options?.collectMs ?? DEFAULT_COLLECT_MS);
  const maxEntries = Math.max(
    1,
    Math.min(MAX_CONSOLE_ENTRIES, options?.maxEntries ?? MAX_CONSOLE_ENTRIES),
  );
  const mySessionId = session.sessionId;
  const isolatedContextIds = new Set<number>();
  const collected: Array<CdpEvent> = [];

  const entries = yield* Effect.scoped(
    Effect.gen(function* () {
      const sub = yield* session.subscribeAll;
      let runtimeEnabled = false;
      let logEnabled = false;

      const drainNow = () => {
        while (true) {
          const item = sub.poll();
          if (item === undefined) break;
          if (item === Lagged) continue;
          if (item.sessionId !== mySessionId) continue;
          if (item.method === "Runtime.executionContextCreated") {
            const aux = at(item.params, "context", "auxData");
            const isDefault = isJsonObject(aux) && aux.isDefault === true;
            const id = numberAt(item.params, "context", "id");
            if (!isDefault && id !== undefined) isolatedContextIds.add(id);
            continue;
          }
          if (
            item.method === "Runtime.consoleAPICalled" ||
            item.method === "Runtime.exceptionThrown" ||
            item.method === "Log.entryAdded"
          ) {
            collected.push(item);
          }
        }
      };

      const expandBudget = { remaining: MAX_OBJECT_EXPANSIONS };
      const out: Array<ConsoleEntry> = [];

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const logRes = yield* Effect.result(session.send("Log.enable", undefined, 3_000));
          if (Result.isSuccess(logRes)) logEnabled = true;

          yield* session.send("Runtime.enable", undefined, 3_000);
          runtimeEnabled = true;

          if (collectMs > 0) {
            yield* Effect.sleep(Duration.millis(collectMs));
          }
          drainNow();

          const nowMs = yield* Clock.currentTimeMillis;
          for (const event of collected) {
            if (out.length >= maxEntries) break;
            if (isIsolatedContext(isolatedContextIds, event.params)) continue;

            if (event.method === "Runtime.consoleAPICalled") {
              const level = stringAt(event.params, "type") ?? "log";
              const rawArgs = Array.isArray(event.params.args) ? event.params.args : [];
              const rendered: Array<string> = [];
              for (const rawArg of rawArgs) {
                const formatted = formatRemoteArgSync(rawArg);
                if (formatted.expandObjectId !== undefined && expandBudget.remaining > 0) {
                  expandBudget.remaining -= 1;
                  const expanded = yield* expandRemoteObject(session, formatted.expandObjectId);
                  rendered.push(expanded ?? formatted.text);
                } else {
                  rendered.push(formatted.text);
                }
              }
              const stack = formatStackTop(event.params.stackTrace);
              const joined = rendered.join(" ");
              const fullText =
                level === "error" && stack !== undefined ? `${joined} | ${stack}` : joined;
              const ts = numberAt(event.params, "timestamp") ?? nowMs;
              out.push({
                level,
                text: truncate(fullText, MAX_CONSOLE_TEXT_CHARS),
                timestampMs: ts,
              });
            } else if (event.method === "Runtime.exceptionThrown") {
              const details = at(event.params, "exceptionDetails");
              const text =
                stringAt(details, "exception", "description") ??
                stringAt(details, "text") ??
                "uncaught exception";
              const source = stringAt(details, "url");
              const lineNumber = numberAt(details, "lineNumber");
              const stack = formatStackTop(at(details, "stackTrace"));
              const full =
                stack !== undefined && !text.includes("\n") ? `${text} | ${stack}` : text;
              const ts = numberAt(event.params, "timestamp") ?? nowMs;
              out.push({
                level: "exception",
                text: truncate(full, MAX_CONSOLE_TEXT_CHARS),
                ...(source === undefined ? {} : { source }),
                ...(lineNumber === undefined ? {} : { lineNumber: lineNumber + 1 }),
                timestampMs: ts,
              });
            } else if (event.method === "Log.entryAdded") {
              const entry = at(event.params, "entry");
              const level = stringAt(entry, "level") ?? "info";
              const text = stringAt(entry, "text") ?? "";
              const source = stringAt(entry, "url");
              const lineNumber = numberAt(entry, "lineNumber");
              const ts = numberAt(entry, "timestamp") ?? nowMs;
              out.push({
                level,
                text: truncate(text, MAX_CONSOLE_TEXT_CHARS),
                ...(source === undefined ? {} : { source }),
                ...(lineNumber === undefined ? {} : { lineNumber: lineNumber + 1 }),
                timestampMs: ts,
              });
            }
          }
        }),
        Effect.gen(function* () {
          if (runtimeEnabled) {
            yield* session.send("Runtime.disable", undefined, 2_000).pipe(Effect.ignore);
          }
          if (logEnabled) {
            yield* session.send("Log.disable", undefined, 2_000).pipe(Effect.ignore);
          }
        }),
      );

      return out;
    }),
  );

  return entries;
});

export const clearConsoleLog = Effect.fn("Console.clearConsoleLog")(function* (
  session: CdpSession,
) {
  yield* session.send("Log.clear", undefined, 2_000).pipe(Effect.ignore);
  yield* session.send("Runtime.discardConsoleEntries", undefined, 2_000).pipe(Effect.ignore);
});

export type ConsoleJsonEntry = Json;
