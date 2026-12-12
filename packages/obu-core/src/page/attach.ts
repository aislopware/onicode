// oxlint-disable effecttsgo/node-builtin-import -- Download paths are joined with platform path separators.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import type { CdpEvent } from "../cdp/CdpClient.ts";
import type { CdpSession, SessionSubscription } from "../cdp/CdpSession.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { type JsonObject, booleanAt, numberAt, stringAt } from "../cdp/json.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import type * as WorkerConfig from "../core/WorkerConfig.ts";
import type { InputDispatcher } from "../input/InputDispatcher.ts";
import { makeMouseState } from "../input/InputDispatcher.ts";
import type { LocatorBridgeService } from "../locator/LocatorBridge.ts";
import { clearConsoleLog, readConsoleLog } from "./console.ts";
import { handlePausedRequest, makeInterceptState } from "./intercept.ts";
import { handleNetworkEvent, makeNetworkTrackerState, runNetworkSweeper } from "./logs.ts";
import {
  type DialogEvent,
  type DialogKind,
  type DialogRecord,
  type DownloadRecord,
  MAX_AMBIENT_NOTICES,
  MAX_DIALOG_HISTORY,
  MAX_DOWNLOAD_HISTORY,
  type Page,
  type PageAttachHooks,
  type PageAttachOptions,
  type PageNotice,
  type PageState,
  makeLivePageModel,
  matchDialogExpect,
} from "./model.ts";
import { goHistory, navigate, reload } from "./navigate.ts";
import { detectBlock } from "./perception/block.ts";
import { capturePage, captureScreenshot, extractBasic } from "./perception/capture.ts";
import { dismissConsentDetailed, parseConsentPolicy } from "./perception/consent.ts";
import {
  captureContent,
  captureMarkdown,
  captureMarkdownScoped,
  captureOutline,
} from "./perception/content.ts";
import { waitForLoad } from "./perception/wait.ts";
import { resumeRefs, saveRefSnapshot } from "./refStore.ts";
import { makeRouteEpoch } from "./route.ts";
import { type UaHintsCache, normalizeLocale, overrideHeadlessUa } from "./ua.ts";

export interface AttachDeps {
  readonly input: InputDispatcher["Service"];
  readonly locator: LocatorBridgeService;
  readonly launchFacts: LaunchFacts.LaunchFacts["Service"];
  readonly paths: ObuPaths.ObuPaths["Service"];
  readonly fs: SecureFs.SecureFs["Service"];
  readonly config: WorkerConfig.WorkerConfig["Service"];
  readonly uaCache: UaHintsCache;
}

const resolveHooks = (options: PageAttachOptions): PageAttachHooks => {
  const applyStealth = options.hooks?.applyStealth ?? options.applyStealth;
  const attachWorkers = options.hooks?.attachWorkers ?? options.attachWorkers;
  const startHum = options.hooks?.startHum ?? options.startHum;
  const captureSink = options.hooks?.captureSink ?? options.captureSink;
  return {
    ...(applyStealth === undefined ? {} : { applyStealth }),
    ...(attachWorkers === undefined ? {} : { attachWorkers }),
    ...(startHum === undefined ? {} : { startHum }),
    ...(captureSink === undefined ? {} : { captureSink }),
  };
};

const toDialogKind = (raw: string | undefined): DialogKind => {
  switch (raw) {
    case "confirm":
    case "prompt":
    case "beforeunload":
      return raw;
    default:
      return "alert";
  }
};

const pushDialogRecord = (state: PageState, record: DialogRecord): void => {
  state.dialogs.push(record);
  if (state.dialogs.length > MAX_DIALOG_HISTORY) {
    state.dialogs.splice(0, state.dialogs.length - MAX_DIALOG_HISTORY);
  }
};

const prepareDialogResponse = (
  state: PageState,
  event: CdpEvent,
  nowMs: number,
): JsonObject | undefined => {
  const kind = toDialogKind(stringAt(event.params, "type"));
  const message = stringAt(event.params, "message") ?? "";
  const defaultPrompt = stringAt(event.params, "defaultPrompt");
  const url = stringAt(event.params, "url");

  const dialogEvent: DialogEvent = {
    kind,
    message,
    ...(defaultPrompt === undefined ? {} : { defaultPrompt }),
    ...(url === undefined ? {} : { url }),
    timestampMs: nowMs,
  };

  const hasAgentBeforeUnloadOverride =
    state.explicitDialogPolicy ||
    (state.dialogExpect !== undefined && matchDialogExpect(state.dialogExpect, dialogEvent));

  // On the panel lane the host UI owns beforeunload prompts unless the agent set a policy or expectation.
  if (kind === "beforeunload" && state.beforeUnloadHandledByHost && !hasAgentBeforeUnloadOverride) {
    const record: DialogRecord = {
      kind,
      message,
      ...(defaultPrompt === undefined ? {} : { defaultPrompt }),
      ...(url === undefined ? {} : { url }),
      handled: false,
      via: "host-deferred",
      timestampMs: nowMs,
    };
    pushDialogRecord(state, record);
    state.pushNotice({
      kind: "dialog",
      text: `beforeunload dialog deferred to host UI: ${message}`,
      timestampMs: nowMs,
    });
    return undefined;
  }

  let accept = state.dialogPolicy.mode === "accept";
  let promptText = state.dialogPolicy.promptText;
  let via: DialogRecord["via"] = "policy";

  if (state.dialogExpect !== undefined && matchDialogExpect(state.dialogExpect, dialogEvent)) {
    accept = state.dialogExpect.accept;
    promptText = state.dialogExpect.promptText;
    state.dialogExpect = undefined;
    via = "expect";
  }

  const record: DialogRecord = {
    kind,
    message,
    ...(defaultPrompt === undefined ? {} : { defaultPrompt }),
    ...(url === undefined ? {} : { url }),
    handled: true,
    accepted: accept,
    ...(promptText === undefined ? {} : { promptText }),
    via,
    timestampMs: nowMs,
  };
  pushDialogRecord(state, record);
  state.pushNotice({
    kind: "dialog",
    text: `${kind} dialog (${accept ? "accepted" : "dismissed"}): ${message}`,
    timestampMs: nowMs,
  });

  return {
    accept,
    ...(kind === "prompt" && promptText !== undefined ? { promptText } : {}),
  };
};

const handleDownloadEvent = Effect.fnUntraced(function* (
  state: PageState,
  downloadsDir: string,
  event: CdpEvent,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  if (event.method === "Page.downloadWillBegin") {
    const guid = stringAt(event.params, "guid");
    if (guid === undefined) return;
    const url = stringAt(event.params, "url") ?? "";
    const suggestedFilename = stringAt(event.params, "suggestedFilename") ?? guid;
    const record: DownloadRecord = {
      guid,
      url,
      suggestedFilename,
      state: "inProgress",
      startedAtMs: nowMs,
    };
    state.downloads.set(guid, record);
    if (state.downloads.size > MAX_DOWNLOAD_HISTORY) {
      const oldest = state.downloads.keys().next().value;
      if (oldest !== undefined) state.downloads.delete(oldest);
    }
    return;
  }

  if (event.method === "Page.downloadProgress") {
    const guid = stringAt(event.params, "guid");
    if (guid === undefined) return;
    const existing = state.downloads.get(guid);
    if (existing === undefined) return;
    const totalBytes = numberAt(event.params, "totalBytes");
    const receivedBytes = numberAt(event.params, "receivedBytes");
    const rawState = stringAt(event.params, "state");
    if (totalBytes !== undefined) existing.totalBytes = totalBytes;
    if (receivedBytes !== undefined) existing.receivedBytes = receivedBytes;
    if (rawState === "completed" || rawState === "canceled") {
      existing.state = rawState;
      existing.completedAtMs = nowMs;
      if (rawState === "completed") {
        existing.filePath = NodePath.join(downloadsDir, existing.guid);
        state.pushNotice({
          kind: "download",
          text: `download completed: ${existing.suggestedFilename}`,
          timestampMs: nowMs,
        });
      }
      for (const wake of state.downloadWaiters) wake();
    }
  }
});

const runPageEventDispatcher = Effect.fn("Page.runEventDispatcher")(function* (
  rawSession: CdpSession,
  readerSession: CdpSession,
  subscription: SessionSubscription,
  state: PageState,
  downloadsDir: string,
  fibers: FiberSet.FiberSet<unknown, unknown>,
) {
  yield* FiberSet.run(
    fibers,
    Effect.forever(
      subscription.recv.pipe(
        Effect.flatMap((event) => {
          if (event === Lagged) {
            return Effect.map(Clock.currentTimeMillis, (nowMs) => {
              handleNetworkEvent(state.network, Lagged, nowMs, () => state.mainFrameId);
            });
          }
          switch (event.method) {
            case "Page.javascriptDialogOpening":
              return Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => {
                  const response = prepareDialogResponse(state, event, nowMs);
                  if (response === undefined) return Effect.void;
                  return FiberSet.run(
                    fibers,
                    rawSession
                      .send("Page.handleJavaScriptDialog", response, 5_000)
                      .pipe(Effect.ignore),
                  ).pipe(Effect.asVoid);
                }),
              );
            case "Page.downloadWillBegin":
            case "Page.downloadProgress":
              return handleDownloadEvent(state, downloadsDir, event);
            case "Network.requestWillBeSent":
            case "Network.responseReceivedExtraInfo":
            case "Network.responseReceived":
            case "Network.loadingFinished":
            case "Network.loadingFailed":
            case "Page.navigatedWithinDocument":
              return Effect.map(Clock.currentTimeMillis, (nowMs) => {
                handleNetworkEvent(state.network, event, nowMs, () => state.mainFrameId);
              });
            case "Fetch.requestPaused":
              return FiberSet.run(
                fibers,
                handlePausedRequest(readerSession, state.intercept, event),
              ).pipe(Effect.asVoid);
            case "Page.windowOpen":
              return Effect.sync(() => {
                state.windowOpenCount += 1;
                state.lastWindowOpenUrl = stringAt(event.params, "url") ?? "";
              });
            default:
              return Effect.void;
          }
        }),
      ),
    ).pipe(
      Effect.catchTags({ CdpClosed: () => Effect.void }),
      Effect.ensuring(
        Effect.sync(() => {
          state.closed = true;
          for (const wake of Array.from(state.downloadWaiters)) wake();
        }),
      ),
    ),
  );
});

const isHttpUrl = (url: string): boolean => url.startsWith("http://") || url.startsWith("https://");

export const attachPage = Effect.fn("Page.attach")(function* (
  rawSession: CdpSession,
  options: PageAttachOptions,
  deps: AttachDeps,
) {
  const parentScope = yield* Scope.Scope;
  const childScope = yield* Scope.fork(parentScope, "parallel");

  const runPipeline = Effect.gen(function* () {
    const hooks = resolveHooks(options);
    const fibers = yield* FiberSet.make<unknown, unknown>().pipe(Scope.provide(childScope));

    let session = rawSession;
    if (options.browserClient !== undefined && options.browserContextId !== undefined) {
      session = session.withCookieContext(options.browserClient, options.browserContextId);
    }

    const locale = options.locale ?? deps.config.env.locale;
    const timezone = options.timezone ?? deps.config.env.timezone;
    const stealth = options.stealth ?? options.lane === "agent";
    const attached = options.attached ?? options.lane === "real";
    const beforeUnloadHandledByHost = options.beforeUnloadHandledByHost ?? false;
    const consentPolicy = options.consentPolicy ?? parseConsentPolicy(deps.config.env.consent);

    const notices: Array<PageNotice> = [];
    const state: PageState = {
      mainFrameId: undefined,
      targetId: options.targetId,
      lane: options.lane,
      attached,
      stealth,
      beforeUnloadHandledByHost,
      closed: false,
      busy: false,
      lastActionEpochMs: 0,
      mouse: makeMouseState(attached, stealth),
      model: makeLivePageModel(),
      network: makeNetworkTrackerState(),
      route: makeRouteEpoch(),
      intercept: makeInterceptState(),
      emulation: {
        ...(locale === undefined ? {} : { locale: normalizeLocale(locale) }),
        ...(timezone === undefined ? {} : { timezone }),
      },
      dialogPolicy: options.dialogPolicy ?? { mode: "dismiss" },
      explicitDialogPolicy: false,
      dialogExpect: undefined,
      dialogs: [],
      downloads: new Map<string, DownloadRecord>(),
      downloadWaiters: new Set<() => void>(),
      windowOpenCount: 0,
      lastWindowOpenUrl: undefined,
      notices,
      captureSink: hooks.captureSink,
      pushNotice: (notice) => {
        notices.push(notice);
        if (notices.length > MAX_AMBIENT_NOTICES) {
          notices.splice(0, notices.length - MAX_AMBIENT_NOTICES);
        }
      },
      drainNotices: () => notices.splice(0),
    };

    // Enable core domains without Runtime.enable (pages can detect standing Runtime.enable).
    yield* Effect.all([session.enable("Page"), session.enableNetwork(), session.enable("DOM")], {
      concurrency: "unbounded",
    });

    // Pipeline independent CDP setup calls concurrently to minimize attach latency.
    const [, probeReply] = yield* Effect.all(
      [
        options.lane === "agent"
          ? session
              .send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3_000)
              .pipe(Effect.ignore)
          : Effect.void,
        session
          .mainWorld()
          .send(
            "Runtime.evaluate",
            {
              expression: "({ua:navigator.userAgent||'',webdriver:!!navigator.webdriver})",
              returnByValue: true,
            },
            3_000,
          )
          .pipe(Effect.orElseSucceed(() => undefined)),
        timezone !== undefined && timezone.trim().length > 0
          ? session
              .send("Emulation.setTimezoneOverride", { timezoneId: timezone.trim() }, 3_000)
              .pipe(Effect.ignore)
          : Effect.void,
        locale !== undefined && locale.trim().length > 0
          ? session
              .send("Emulation.setLocaleOverride", { locale: normalizeLocale(locale) }, 3_000)
              .pipe(Effect.ignore)
          : Effect.void,
        options.lane === "agent"
          ? deps.fs.createDirAll(deps.paths.downloads).pipe(
              Effect.ignore,
              Effect.andThen(
                session
                  .send(
                    "Page.setDownloadBehavior",
                    {
                      behavior: "allowAndName",
                      downloadPath: deps.paths.downloads,
                      eventsEnabled: true,
                    },
                    3_000,
                  )
                  .pipe(Effect.ignore),
              ),
            )
          : Effect.void,
      ],
      { concurrency: "unbounded" },
    );

    const probedUa = stringAt(probeReply, "result", "value", "ua");
    const probedWebdriver = booleanAt(probeReply, "result", "value", "webdriver") === true;

    if (options.lane === "real" && probedWebdriver) {
      yield* Effect.logWarning("[page.attach] real-lane browser reports navigator.webdriver=true");
    }

    if (
      options.lane === "agent" ||
      (probedUa !== undefined && probedUa.includes("HeadlessChrome"))
    ) {
      const uaResult = yield* overrideHeadlessUa(session, {
        ...(probedUa === undefined ? {} : { probedUa }),
        ...(locale === undefined ? {} : { locale }),
        cache: deps.uaCache,
        cacheKeyBase: options.lane,
      }).pipe(Effect.provideService(LaunchFacts.LaunchFacts, deps.launchFacts));
      state.emulation.userAgent = uaResult.userAgent;
    } else if (probedUa !== undefined) {
      state.emulation.userAgent = probedUa;
    }

    if (stealth && hooks.applyStealth !== undefined) {
      const stealthRes = yield* Effect.result(
        hooks.applyStealth(session, {
          ...(locale === undefined ? {} : { locale: normalizeLocale(locale) }),
          ...(timezone === undefined ? {} : { timezone }),
        }),
      );
      if (Result.isFailure(stealthRes) || !stealthRes.success.injected) {
        yield* deps.launchFacts.update({ stealthInjectFailed: true });
      }
    }

    yield* waitForLoad(session, 10_000, { requireComplete: false });

    const frameTree = yield* session
      .send("Page.getFrameTree", undefined, 5_000)
      .pipe(Effect.orElseSucceed(() => undefined));

    const mainFrameId = stringAt(frameTree, "frameTree", "frame", "id");
    const mainLoaderId = stringAt(frameTree, "frameTree", "frame", "loaderId") ?? "";
    state.mainFrameId = mainFrameId;
    const frameUrl = stringAt(frameTree, "frameTree", "frame", "url") ?? "";

    if (hooks.attachWorkers !== undefined) {
      yield* hooks.attachWorkers(session, state.mainFrameId, childScope);
    }

    const readerSession = session.readingApart({
      mainWorld: options.mainWorld ?? deps.config.mainWorld,
      ...(mainFrameId === undefined
        ? {}
        : { initialFrame: { id: mainFrameId, loaderId: mainLoaderId } }),
    });

    // Single per-tab EventBus subscription routes dialogs, downloads, network, interception, and popups.
    const tabSub = yield* session.subscribe.pipe(Scope.provide(childScope));
    yield* runPageEventDispatcher(
      session,
      readerSession,
      tabSub,
      state,
      deps.paths.downloads,
      fibers,
    );
    yield* runNetworkSweeper(state.network, fibers);

    yield* resumeRefs(options.targetId, frameUrl, state.model.refTable).pipe(
      Effect.provideService(ObuPaths.ObuPaths, deps.paths),
      Effect.provideService(SecureFs.SecureFs, deps.fs),
      Effect.ignore,
    );

    if (isHttpUrl(frameUrl)) {
      const consent = yield* dismissConsentDetailed(readerSession, consentPolicy);
      if (consent.dismissed) {
        state.pushNotice({
          kind: "consent",
          text: `dismissed consent banner (${consent.action ?? "auto"})`,
          timestampMs: yield* Clock.currentTimeMillis,
        });
      }
      const blocked = yield* detectBlock(readerSession);
      if (blocked !== undefined) {
        state.pushNotice({
          kind: "block",
          text: `detected ${blocked} challenge on ${frameUrl}`,
          timestampMs: yield* Clock.currentTimeMillis,
        });
      }
    }

    if (hooks.startHum !== undefined) {
      yield* hooks.startHum(readerSession, state, childScope);
    }

    if (options.initialBlockMask !== undefined && options.initialBlockMask !== 0) {
      yield* state.intercept.applyRules(readerSession, options.initialBlockMask);
    }

    // Lazy initial capture: seed URL metadata without scraping 400 DOM elements on attach.
    state.model.setNavigationMeta(frameUrl, "");

    const withBusy = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          state.busy = true;
        }),
        () => effect,
        () =>
          Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
            Effect.sync(() => {
              state.busy = false;
              state.lastActionEpochMs = nowMs;
            }),
          ),
      );

    const page: Page = {
      session: readerSession,
      state,
      targetId: options.targetId,
      get mainFrameId() {
        return state.mainFrameId;
      },
      locator: deps.locator,
      input: deps.input,
      withBusy,
      navigate: (url, navOptions) =>
        withBusy(
          navigate(readerSession, state, url, {
            consentPolicy,
            ...navOptions,
          }),
        ),
      reload: (reloadOptions) =>
        withBusy(
          reload(readerSession, state, {
            consentPolicy,
            ...reloadOptions,
          }),
        ),
      goBack: (histOptions) =>
        withBusy(
          goHistory(readerSession, state, "back", {
            consentPolicy,
            ...histOptions,
          }),
        ),
      goForward: (histOptions) =>
        withBusy(
          goHistory(readerSession, state, "forward", {
            consentPolicy,
            ...histOptions,
          }),
        ),
      capture: (timeoutMs) =>
        Effect.tap(capturePage(readerSession, timeoutMs), (cap) =>
          Effect.sync(() => {
            state.model.ingest(cap);
          }),
        ),
      screenshot: (shotOptions) =>
        captureScreenshot(readerSession, {
          ...shotOptions,
          ...(state.captureSink === undefined ? {} : { captureSink: state.captureSink }),
        }).pipe(
          Effect.provideService(SecureFs.SecureFs, deps.fs),
          Effect.tap((result) =>
            result.note === undefined
              ? Effect.void
              : Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
                  Effect.sync(() => {
                    state.pushNotice({
                      kind: "capture",
                      text: result.note!,
                      timestampMs: nowMs,
                    });
                  }),
                ),
          ),
        ),
      content: (budget) => captureContent(readerSession, budget),
      markdown: (budget) => captureMarkdown(readerSession, budget),
      markdownScoped: (scopeSelector, budget) =>
        captureMarkdownScoped(readerSession, scopeSelector, budget),
      outline: (maxItems) => captureOutline(readerSession, maxItems),
      extractBasic: (kind, limit) => extractBasic(readerSession, kind, limit),
      detectBlock: () => detectBlock(readerSession),
      dismissConsent: (policy) => dismissConsentDetailed(readerSession, policy ?? consentPolicy),
      readConsole: (consoleOptions) => readConsoleLog(readerSession, consoleOptions),
      clearConsole: () => clearConsoleLog(readerSession),
      setDialogPolicy: (policy) =>
        Effect.sync(() => {
          state.dialogPolicy = policy;
          state.explicitDialogPolicy = true;
        }),
      expectDialog: (expect) =>
        Effect.sync(() => {
          state.dialogExpect = expect;
        }),
      lastDialog: () => state.dialogs[state.dialogs.length - 1],
      dialogs: () => [...state.dialogs],
      downloads: () => [...state.downloads.values()],
      setBlockClasses: (mask) => state.intercept.applyRules(readerSession, mask),
      setBlockedUrls: (patterns) => state.intercept.setBlockedUrls(readerSession, patterns),
      saveRefs: () =>
        options.targetId === undefined
          ? Effect.succeed(false)
          : saveRefSnapshot(options.targetId, state.model.refTable.toSnapshot()).pipe(
              Effect.provideService(ObuPaths.ObuPaths, deps.paths),
              Effect.provideService(SecureFs.SecureFs, deps.fs),
            ),
      isClosed: () => state.closed || readerSession.isClosed(),
    };

    return page;
  });

  return yield* runPipeline.pipe(
    Effect.onError((cause) => Scope.close(childScope, Exit.failCause(cause))),
  );
});
