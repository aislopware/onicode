import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { toObuWorkerError } from "../cdp/errors.ts";
import { at, isJsonObject, numberAt } from "../cdp/json.ts";
import { keyEvent, parseKeyCombo, parseSingleKey } from "../input/keys.ts";
import type { DownloadRecord } from "../page/model.ts";
import { readDocumentMeta, validateNavUrl } from "../page/navigate.ts";
import type { ScreenshotClip } from "../page/perception/capture.ts";
import { waitForSettleAdaptive, waitForUrl, waitUntil } from "../page/perception/wait.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type {
  BlockUrlsPayload,
  ConsoleLogEntry,
  DialogPolicyPayload,
  DialogsListPayload,
  DialogsListResult,
  DownloadsListPayload,
  DownloadsListResult,
  DownloadSummary,
  EmulateMediaPayload,
  ExpectDialogPayload,
  KeyboardPayload,
  NavigatePayload,
  NavigateResult,
  NetworkLogEntry,
  PageLogsPayload,
  PageLogsResult,
  ReadAllPayload,
  ReadAllResult,
  ReadPayload,
  ScreenshotPayload,
  ScreenshotResult,
  TabMetaPayload,
  TabMetaResult,
  ViewportSetPayload,
  WaitForDownloadPayload,
  WaitForDownloadResult,
  WaitForPayload,
  WaitForResult,
} from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { mapKeyError, mapLocatorError } from "./observe.ts";
import { ELEMENT_CALL_TIMEOUT_MS } from "./perform.ts";

/** Read runs without holding the per-tab page lock. */
export const runRead = Effect.fn("Actions.read")(function* (
  session: Session.Session["Service"],
  payload: ReadPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  const value = yield* tab.page.locator
    .read(tab.page.session, payload.h, payload.what, ELEMENT_CALL_TIMEOUT_MS)
    .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
  return { value };
});

/** ReadAll evaluates every matched node in one in-page CDP call without holding the page lock. */
export const runReadAll = Effect.fn("Actions.readAll")(function* (
  session: Session.Session["Service"],
  payload: ReadAllPayload,
): Effect.fn.Return<ReadAllResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  const values = yield* tab.page.locator
    .readAll(tab.page.session, payload.expr, payload.what, ELEMENT_CALL_TIMEOUT_MS)
    .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
  return { values: [...values] };
});

/** TabMeta reads live URL and title directly from the resolved tab without disk I/O or target refresh. */
export const runTabMeta = Effect.fn("Actions.tabMeta")(function* (
  session: Session.Session["Service"],
  payload: TabMetaPayload,
): Effect.fn.Return<TabMetaResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  if (page.isClosed()) {
    return yield* new ObuWorkerError({
      code: "BROWSER_CLOSED",
      message: "the browser tab is closed",
      dispatched: "no",
    });
  }
  const meta = yield* readDocumentMeta(page.session, {
    url: page.state.model.url,
    title: page.state.model.title,
  });
  page.state.model.url = meta.url;
  page.state.model.title = meta.title;
  return { id: tab.id, url: meta.url, title: meta.title };
});

export const runNavigate = Effect.fn("Actions.navigate")(function* (
  session: Session.Session["Service"],
  payload: NavigatePayload,
): Effect.fn.Return<NavigateResult, ObuWorkerError> {
  if (payload.kind === "goto") {
    const validated = validateNavUrl(payload.url);
    if (Result.isFailure(validated)) {
      return yield* new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: validated.failure.message,
        dispatched: "no",
      });
    }
  }

  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;

  return yield* tab.withLock(
    Effect.gen(function* () {
      const dialogStartIndex = page.state.dialogs.length;
      page.state.drainNotices();

      const waitUntilOption =
        payload.waitUntil === undefined ? undefined : { waitUntil: payload.waitUntil };

      const navEffect = (() => {
        switch (payload.kind) {
          case "goto":
            return page.navigate(payload.url, waitUntilOption);
          case "reload":
            return page.reload({
              ...(payload.waitUntil === undefined ? {} : { waitUntil: payload.waitUntil }),
              ...(payload.ignoreCache === undefined ? {} : { ignoreCache: payload.ignoreCache }),
            });
          case "back":
            return page.goBack(waitUntilOption);
          case "forward":
            return page.goForward(waitUntilOption);
        }
      })();

      const outcome = yield* navEffect.pipe(
        Effect.mapError((error) => {
          if (error._tag === "NavigationError") {
            return new ObuWorkerError({
              code: "NAVIGATION_FAILED",
              message: error.message,
              dispatched: "unknown",
            });
          }
          const mapped = toObuWorkerError(error, "unknown");
          if (mapped.code === "DRIVER_ERROR") {
            return new ObuWorkerError({
              code: "NAVIGATION_FAILED",
              message: mapped.message,
              dispatched: "unknown",
            });
          }
          return mapped;
        }),
      );

      if (outcome.status === 429) {
        const retryAfterMs = page.state.network.lastDocResponse?.retryAfterMs;
        return yield* new ObuWorkerError({
          code: "NAVIGATION_FAILED",
          message: "HTTP 429 Too Many Requests",
          dispatched: "unknown",
          status: 429,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
      }

      const dialogs = page.state.dialogs;
      const latest =
        dialogs.length > dialogStartIndex ? dialogs[dialogs.length - 1] : outcome.dialog;

      const result: NavigateResult = {
        url: outcome.url,
        title: outcome.title,
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.blocked === undefined ? {} : { blocked: outcome.blocked }),
        ...(latest === undefined ? {} : { dialog: { type: latest.kind, message: latest.message } }),
      };
      return result;
    }),
  );
});

export const runKeyboard = Effect.fn("Actions.keyboard")(function* (
  session: Session.Session["Service"],
  payload: KeyboardPayload,
) {
  if (payload.op === "press") {
    const parsed = parseKeyCombo(payload.key);
    if (Result.isFailure(parsed)) {
      return yield* new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: parsed.failure.message,
        dispatched: "no",
      });
    }
  } else if (payload.op === "down" || payload.op === "up") {
    const parsed = parseSingleKey(payload.key);
    if (Result.isFailure(parsed)) {
      return yield* new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: parsed.failure.message,
        dispatched: "no",
      });
    }
  }

  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;

  yield* tab.withLock(
    page.withBusy(
      Effect.gen(function* () {
        switch (payload.op) {
          case "press":
            yield* page.input
              .pressKey(page.session, payload.key)
              .pipe(Effect.mapError(mapKeyError));
            return;
          case "type":
            yield* page.input
              .typeText(page.session, payload.text, { delayMs: payload.delayMs ?? 0 })
              .pipe(Effect.mapError(mapKeyError));
            return;
          case "down": {
            const parsed = parseSingleKey(payload.key);
            if (Result.isFailure(parsed)) return yield* mapKeyError(parsed.failure);
            const spec = parsed.success;
            tab.heldModifiers |= spec.modifierBit ?? 0;
            const eventType =
              spec.text.length > 0 && spec.modifierBit === undefined ? "keyDown" : "rawKeyDown";
            yield* page.session
              .send("Input.dispatchKeyEvent", keyEvent(eventType, spec, tab.heldModifiers))
              .pipe(Effect.mapError(mapKeyError));
            return;
          }
          case "up": {
            const parsed = parseSingleKey(payload.key);
            if (Result.isFailure(parsed)) return yield* mapKeyError(parsed.failure);
            const spec = parsed.success;
            tab.heldModifiers &= ~(spec.modifierBit ?? 0);
            yield* page.session
              .send("Input.dispatchKeyEvent", keyEvent("keyUp", spec, tab.heldModifiers))
              .pipe(Effect.mapError(mapKeyError));
            return;
          }
        }
      }),
    ),
  );
  return {};
});

/** Dialog policy updates without holding the page lock. */
export const runDialogPolicy = Effect.fn("Actions.dialogPolicy")(function* (
  session: Session.Session["Service"],
  payload: DialogPolicyPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  yield* tab.page.setDialogPolicy({
    mode: payload.mode,
    ...(payload.promptText === undefined ? {} : { promptText: payload.promptText }),
  });
  return {};
});

interface ParsedBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const parseElementBox = (raw: unknown): ParsedBox | undefined => {
  if (Array.isArray(raw) && raw.length >= 4) {
    const [x, y, width, height] = raw;
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      typeof width === "number" &&
      typeof height === "number"
    ) {
      return { x, y, width, height };
    }
  }
  if (isJsonObject(raw)) {
    const x = numberAt(raw, "x");
    const y = numberAt(raw, "y");
    const width = numberAt(raw, "width");
    const height = numberAt(raw, "height");
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      return { x, y, width, height };
    }
  }
  return undefined;
};

export const runScreenshot = Effect.fn("Actions.screenshot")(function* (
  session: Session.Session["Service"],
  payload: ScreenshotPayload,
): Effect.fn.Return<ScreenshotResult, ObuWorkerError> {
  if (payload.h !== undefined && payload.fullPage === true) {
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: "screenshot cannot combine h and fullPage",
      dispatched: "no",
    });
  }
  if (payload.quality !== undefined && payload.format === "png") {
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: "screenshot quality is only supported for jpeg and webp formats",
      dispatched: "no",
    });
  }

  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;

  // Read element boundingBox before taking the page lock, matching Rust data mode.
  let elementBox: ParsedBox | undefined;
  if (payload.h !== undefined) {
    const rawBox = yield* page.locator
      .read(page.session, payload.h, "boundingBox", ELEMENT_CALL_TIMEOUT_MS)
      .pipe(Effect.mapError((error) => mapLocatorError(error, "no")));
    const parsed = parseElementBox(rawBox);
    if (parsed === undefined || parsed.width < 1 || parsed.height < 1) {
      return yield* new ObuWorkerError({
        code: "OUTSIDE_VIEWPORT",
        message: "the target has an empty box",
        dispatched: "no",
      });
    }
    elementBox = parsed;
  }

  return yield* tab.withLock(
    Effect.gen(function* () {
      let clip: ScreenshotClip | undefined;
      let dpr: number | undefined;

      if (elementBox !== undefined) {
        const metricsReply = yield* page.session
          .evalIsolated(
            "[window.scrollX||0,window.scrollY||0,window.innerWidth||0,window.innerHeight||0,window.devicePixelRatio||1]",
            { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 },
          )
          .pipe(Effect.orElseSucceed(() => undefined));
        const values = at(metricsReply, "result", "value");
        const sx = Array.isArray(values) && typeof values[0] === "number" ? values[0] : 0;
        const sy = Array.isArray(values) && typeof values[1] === "number" ? values[1] : 0;
        const rawDpr = Array.isArray(values) && typeof values[4] === "number" ? values[4] : 1;
        dpr = rawDpr;
        clip = {
          x: sx + elementBox.x,
          y: sy + elementBox.y,
          width: elementBox.width,
          height: elementBox.height,
        };
      }

      const shot = yield* page
        .screenshot({
          path: payload.path,
          format: payload.format,
          ...(payload.quality === undefined ? {} : { quality: payload.quality }),
          ...(payload.fullPage === true || clip !== undefined ? { fullPage: true } : {}),
          ...(clip === undefined ? {} : { clip }),
          ...(dpr === undefined ? {} : { dpr }),
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "CaptureError"
              ? new ObuWorkerError({
                  code: "DRIVER_ERROR",
                  message: error.message,
                  dispatched: "no",
                })
              : toObuWorkerError(error, "no"),
          ),
        );

      const out: ScreenshotResult = {
        path: shot.path,
        width: shot.width,
        height: shot.height,
        bytes: shot.bytes,
        mimeType: shot.mimeType,
        ...(shot.scaled === undefined ? {} : { scaled: shot.scaled }),
      };
      return out;
    }),
  );
});

const toDownloadSummary = (record: DownloadRecord): DownloadSummary => ({
  guid: record.guid,
  url: record.url,
  suggestedFilename: record.suggestedFilename,
  state: record.state,
  ...(record.filePath === undefined ? {} : { filePath: record.filePath }),
  ...(record.totalBytes === undefined ? {} : { totalBytes: record.totalBytes }),
  ...(record.receivedBytes === undefined ? {} : { receivedBytes: record.receivedBytes }),
  startedAtMs: record.startedAtMs,
  ...(record.completedAtMs === undefined ? {} : { completedAtMs: record.completedAtMs }),
});

/** Registers a one-shot dialog expectation without holding the page lock. */
export const runExpectDialog = Effect.fn("Actions.expectDialog")(function* (
  session: Session.Session["Service"],
  payload: ExpectDialogPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  yield* tab.page.expectDialog({
    accept: payload.accept,
    ...(payload.promptText === undefined ? {} : { promptText: payload.promptText }),
    ...(payload.matchText === undefined ? {} : { matchText: payload.matchText }),
    ...(payload.origin === undefined ? {} : { origin: payload.origin }),
  });
  return {};
});

export const runDialogsList = Effect.fn("Actions.dialogsList")(function* (
  session: Session.Session["Service"],
  payload: DialogsListPayload,
): Effect.fn.Return<DialogsListResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  return {
    dialogs: tab.page.dialogs().map((record) => ({
      type: record.kind,
      message: record.message,
      handled: record.handled,
      ...(record.accepted === undefined ? {} : { accepted: record.accepted }),
      via: record.via,
      timestampMs: record.timestampMs,
    })),
  };
});

export const runDownloadsList = Effect.fn("Actions.downloadsList")(function* (
  session: Session.Session["Service"],
  payload: DownloadsListPayload,
): Effect.fn.Return<DownloadsListResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  return {
    downloads: tab.page.downloads().map(toDownloadSummary),
  };
});

const tabClosedError = () =>
  new ObuWorkerError({
    code: "BROWSER_CLOSED",
    message: "the browser tab is closed",
    dispatched: "no",
  });

export const runWaitForDownload = Effect.fn("Actions.waitForDownload")(function* (
  session: Session.Session["Service"],
  payload: WaitForDownloadPayload,
): Effect.fn.Return<WaitForDownloadResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  if (page.isClosed() || page.state.closed) {
    return yield* tabClosedError();
  }

  const timeoutMs = payload.timeoutMs ?? 30_000;
  const alreadyFinished = new Set<string>();
  for (const record of page.state.downloads.values()) {
    if (record.state !== "inProgress") {
      alreadyFinished.add(record.guid);
    }
  }

  const findFinished = (): DownloadRecord | undefined => {
    for (const record of page.state.downloads.values()) {
      if (record.state !== "inProgress" && !alreadyFinished.has(record.guid)) {
        return record;
      }
    }
    return undefined;
  };

  const done = yield* Deferred.make<DownloadRecord, ObuWorkerError>();
  const check = () => {
    const match = findFinished();
    if (match !== undefined) {
      Deferred.doneUnsafe(done, Effect.succeed(match));
      return;
    }
    if (page.isClosed() || page.state.closed) {
      Deferred.doneUnsafe(done, Effect.fail(tabClosedError()));
    }
  };

  const waited = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      page.state.downloadWaiters.add(check);
      check();
      return check;
    }),
    () => Deferred.await(done).pipe(Effect.timeoutOption(Duration.millis(timeoutMs))),
    (waiter) =>
      Effect.sync(() => {
        page.state.downloadWaiters.delete(waiter);
      }),
  );
  if (Option.isNone(waited)) {
    return yield* new ObuWorkerError({
      code: "TIMEOUT",
      message: `timed out after ${timeoutMs}ms waiting for download`,
      dispatched: "no",
    });
  }
  return { download: toDownloadSummary(waited.value) };
});

const parseUrlMatcher = (pattern: string): Result.Result<string | RegExp, ObuWorkerError> => {
  const regexMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
  if (regexMatch !== null) {
    try {
      return Result.succeed(new RegExp(regexMatch[1]!, regexMatch[2]));
    } catch (error) {
      return Result.fail(
        new ObuWorkerError({
          code: "BAD_ARGUMENT",
          message: `invalid url pattern ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`,
          dispatched: "no",
        }),
      );
    }
  }
  return Result.succeed(pattern);
};

export const runWaitFor = Effect.fn("Actions.waitFor")(function* (
  session: Session.Session["Service"],
  payload: WaitForPayload,
): Effect.fn.Return<WaitForResult, ObuWorkerError> {
  let urlMatcher: string | RegExp | undefined;
  if (payload.kind === "url") {
    if (payload.pattern === undefined || payload.pattern.length === 0) {
      return yield* new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: "waitFor kind='url' requires a non-empty pattern",
        dispatched: "no",
      });
    }
    const parsed = parseUrlMatcher(payload.pattern);
    if (Result.isFailure(parsed)) return yield* parsed.failure;
    urlMatcher = parsed.success;
  }

  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  const timeoutMs = payload.timeoutMs ?? 15_000;

  switch (payload.kind) {
    case "url": {
      const matchedUrl = yield* waitForUrl(page.session, urlMatcher!, timeoutMs);
      if (matchedUrl !== undefined) {
        page.state.model.url = matchedUrl;
        return { matched: true, url: matchedUrl };
      }
      const meta = yield* readDocumentMeta(page.session, { url: page.state.model.url });
      return { matched: false, url: meta.url };
    }
    case "loadState": {
      const targetState = payload.state ?? "load";
      const ok = yield* waitUntil(page.session, page.state.network, targetState, timeoutMs);
      const meta = yield* readDocumentMeta(page.session, { url: page.state.model.url });
      return { matched: ok, url: meta.url };
    }
    case "settle": {
      const report = yield* waitForSettleAdaptive(page.session, page.state.network, timeoutMs);
      const meta = yield* readDocumentMeta(page.session, { url: page.state.model.url });
      return { matched: report.settled, url: meta.url };
    }
  }
});

export const runViewportSet = Effect.fn("Actions.viewportSet")(function* (
  session: Session.Session["Service"],
  payload: ViewportSetPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  const scale = payload.scale ?? 1;
  yield* tab.withLock(
    page.session
      .send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: payload.width,
          height: payload.height,
          deviceScaleFactor: scale,
          mobile: false,
        },
        5_000,
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            page.state.emulation.viewport = {
              width: payload.width,
              height: payload.height,
              deviceScaleFactor: scale,
            };
          }),
        ),
        Effect.mapError((error) => toObuWorkerError(error, "no")),
      ),
  );
  return {};
});

export const runEmulateMedia = Effect.fn("Actions.emulateMedia")(function* (
  session: Session.Session["Service"],
  payload: EmulateMediaPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  const features =
    payload.colorScheme === null
      ? []
      : [{ name: "prefers-color-scheme", value: payload.colorScheme }];
  yield* tab.withLock(
    page.session
      .send("Emulation.setEmulatedMedia", { features }, 5_000)
      .pipe(Effect.mapError((error) => toObuWorkerError(error, "no"))),
  );
  return {};
});

export const runPageLogs = Effect.fn("Actions.pageLogs")(function* (
  session: Session.Session["Service"],
  payload: PageLogsPayload,
): Effect.fn.Return<PageLogsResult, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  const { page } = tab;
  const limit = Math.max(1, Math.min(500, payload.limit ?? 200));
  const collectMs = payload.collectMs ?? 0;

  return yield* tab.withLock(
    Effect.gen(function* () {
      let consoleEntries: Array<ConsoleLogEntry> = [];
      let networkEntries: Array<NetworkLogEntry> = [];

      if (payload.kind === "console" || payload.kind === "all") {
        const read = yield* page
          .readConsole({ collectMs, maxEntries: Math.min(200, limit) })
          .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
        consoleEntries = read.map((entry) => ({
          level: entry.level,
          text: entry.text,
          ...(entry.source === undefined ? {} : { source: entry.source }),
          ...(entry.lineNumber === undefined ? {} : { lineNumber: entry.lineNumber }),
          timestampMs: entry.timestampMs,
        }));
        if (payload.clear === true) {
          yield* page.clearConsole();
        }
      }

      if (payload.kind === "network" || payload.kind === "all") {
        networkEntries = page.state.network.entries.slice(-limit).map((entry) => ({
          requestId: entry.requestId,
          method: entry.method,
          url: entry.url,
          resourceType: entry.resourceType,
          ...(entry.status === undefined ? {} : { status: entry.status }),
          ...(entry.statusText === undefined ? {} : { statusText: entry.statusText }),
          ...(entry.failed === undefined ? {} : { failed: entry.failed }),
          ...(entry.errorText === undefined ? {} : { errorText: entry.errorText }),
          startedAtMs: entry.startedAtMs,
          ...(entry.finishedAtMs === undefined ? {} : { finishedAtMs: entry.finishedAtMs }),
        }));
        if (payload.clear === true) {
          page.state.network.entries.length = 0;
          page.state.network.xhrs.length = 0;
        }
      }

      return { console: consoleEntries, network: networkEntries };
    }),
  );
});

export const runBlockUrls = Effect.fn("Actions.blockUrls")(function* (
  session: Session.Session["Service"],
  payload: BlockUrlsPayload,
) {
  const tab = yield* session.resolveTab(payload.tab);
  yield* tab.withLock(tab.page.setBlockedUrls(payload.patterns));
  return {};
});
