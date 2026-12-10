import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { CdpClient } from "../cdp/CdpClient.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import type { CdpFailure } from "../cdp/errors.ts";
import type { Json } from "../cdp/json.ts";
import type { InputDispatcher, MouseState } from "../input/InputDispatcher.ts";
import type { LocatorBridgeService } from "../locator/LocatorBridge.ts";
import type { WorkerLane } from "../rpc/schemas.ts";
import type { ConsoleEntry } from "./console.ts";
import type { InterceptState } from "./intercept.ts";
import type { NetworkTrackerState } from "./logs.ts";
import type { BlockKind } from "./perception/block.ts";
import type {
  CaptureError,
  CaptureResult,
  CaptureSink,
  ScreenshotOptions,
} from "./perception/capture.ts";
import type { ConsentOutcome, ConsentPolicy } from "./perception/consent.ts";
import type { WaitUntil } from "./perception/wait.ts";
import {
  type PageCapture,
  type RefEntry,
  type RefTable,
  type StateChange,
  makeRefTable,
  unansweredCapture,
} from "./refs.ts";
import type { RouteEpoch } from "./route.ts";

export type { CaptureResult, CaptureSink, MouseState, NetworkTrackerState, RefEntry };

export const MAX_AMBIENT_NOTICES = 128;
export const MAX_DIALOG_HISTORY = 64;
export const MAX_DOWNLOAD_HISTORY = 64;

export type PageElement = RefEntry;

export interface PageDelta {
  readonly urlChanged: boolean;
  readonly titleChanged: boolean;
  readonly added: ReadonlyArray<RefEntry>;
  readonly removed: ReadonlyArray<string>;
  readonly stateChanges: ReadonlyArray<StateChange>;
}

export interface LivePageModel {
  url: string;
  title: string;
  capture: PageCapture;
  readonly refTable: RefTable;
  lastDelta: PageDelta | undefined;
  readonly ingest: (capture: PageCapture) => PageDelta;
  readonly setNavigationMeta: (url: string, title: string) => void;
}

export const makeLivePageModel = (): LivePageModel => {
  const refTable = makeRefTable();
  const model: LivePageModel = {
    url: "",
    title: "",
    capture: unansweredCapture(),
    refTable,
    lastDelta: undefined,
    ingest: (capture) => {
      const urlChanged = capture.url !== model.url;
      const titleChanged = capture.title !== model.title;
      const stabilized = refTable.ingest(capture.url, capture.elements);
      model.url = capture.url;
      model.title = capture.title;
      model.capture = capture;
      const delta: PageDelta = {
        urlChanged,
        titleChanged,
        added: stabilized.added,
        removed: stabilized.removed,
        stateChanges: stabilized.stateChanges,
      };
      model.lastDelta = delta;
      return delta;
    },
    setNavigationMeta: (url, title) => {
      if (model.url !== url && model.url.length > 0 && url.length > 0) {
        refTable.clear(url);
      }
      model.url = url;
      model.title = title;
      model.capture = unansweredCapture(url, title);
      model.lastDelta = undefined;
    },
  };
  return model;
};

export type DialogKind = "alert" | "confirm" | "prompt" | "beforeunload";
export type DialogVia = "policy" | "expect" | "host-deferred";

export interface DialogEvent {
  readonly kind: DialogKind;
  readonly message: string;
  readonly defaultPrompt?: string;
  readonly url?: string;
  readonly timestampMs: number;
}

export interface DialogRecord {
  readonly kind: DialogKind;
  readonly message: string;
  readonly defaultPrompt?: string;
  readonly url?: string;
  readonly handled: boolean;
  readonly accepted?: boolean;
  readonly promptText?: string;
  readonly via: DialogVia;
  readonly timestampMs: number;
}

export interface DialogPolicy {
  readonly mode: "accept" | "dismiss";
  readonly promptText?: string;
}

export interface DialogExpect {
  readonly accept: boolean;
  readonly promptText?: string;
  readonly origin?: string;
  readonly matchText?: string;
}

export const originOf = (rawUrl: string | undefined): string => {
  if (rawUrl === undefined || rawUrl.length === 0) return "";
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+)/.exec(rawUrl.trim());
  return match?.[1]?.toLowerCase() ?? "";
};

export const matchDialogExpect = (expect: DialogExpect, event: DialogEvent): boolean => {
  if (expect.origin !== undefined && expect.origin.length > 0) {
    if (originOf(event.url) !== originOf(expect.origin)) return false;
  }
  if (expect.matchText !== undefined && expect.matchText.length > 0) {
    if (!event.message.toLowerCase().includes(expect.matchText.toLowerCase())) return false;
  }
  return true;
};

export interface DownloadRecord {
  readonly guid: string;
  readonly url: string;
  readonly suggestedFilename: string;
  state: "inProgress" | "completed" | "canceled";
  filePath?: string;
  totalBytes?: number;
  receivedBytes?: number;
  readonly startedAtMs: number;
  completedAtMs?: number;
}

export interface PageNotice {
  readonly kind: "dialog" | "download" | "http" | "block" | "consent" | "capture" | "info";
  readonly text: string;
  readonly timestampMs: number;
}

export interface EmulationState {
  locale?: string;
  timezone?: string;
  userAgent?: string;
  viewport?: {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor?: number;
  };
}

export interface PageState {
  mainFrameId: string | undefined;
  readonly targetId: string | undefined;
  readonly lane: WorkerLane;
  readonly attached: boolean;
  readonly stealth: boolean;
  readonly beforeUnloadHandledByHost: boolean;
  closed: boolean;
  busy: boolean;
  lastActionEpochMs: number;
  readonly mouse: MouseState;
  readonly model: LivePageModel;
  readonly network: NetworkTrackerState;
  readonly route: RouteEpoch;
  readonly intercept: InterceptState;
  readonly emulation: EmulationState;
  dialogPolicy: DialogPolicy;
  explicitDialogPolicy: boolean;
  dialogExpect: DialogExpect | undefined;
  readonly dialogs: Array<DialogRecord>;
  readonly downloads: Map<string, DownloadRecord>;
  readonly downloadWaiters: Set<() => void>;
  windowOpenCount: number;
  lastWindowOpenUrl: string | undefined;
  readonly notices: Array<PageNotice>;
  readonly captureSink: CaptureSink | undefined;
  readonly pushNotice: (notice: PageNotice) => void;
  readonly drainNotices: () => ReadonlyArray<PageNotice>;
}

export interface StealthApplyResult {
  readonly injected: boolean;
  readonly note?: string;
}

export interface PageAttachHooks {
  readonly applyStealth?: (
    session: CdpSession,
    context: {
      readonly locale?: string;
      readonly timezone?: string;
      readonly mainFrameId?: string;
    },
  ) => Effect.Effect<StealthApplyResult, CdpFailure>;
  readonly attachWorkers?: (
    session: CdpSession,
    mainFrameId: string | undefined,
    scope: Scope.Scope,
  ) => Effect.Effect<void, CdpFailure>;
  readonly startHum?: (
    session: CdpSession,
    state: PageState,
    scope: Scope.Scope,
  ) => Effect.Effect<void>;
  readonly captureSink?: CaptureSink;
}

export interface PageAttachOptions extends PageAttachHooks {
  readonly lane: WorkerLane;
  readonly attached?: boolean;
  readonly stealth?: boolean;
  /** When true (panel lane), `beforeunload` dialogs are left for the host UI prompt. */
  readonly beforeUnloadHandledByHost?: boolean;
  readonly locale?: string;
  readonly timezone?: string;
  readonly targetId?: string;
  readonly browserClient?: CdpClient;
  readonly browserContextId?: string;
  readonly mainWorld?: boolean;
  readonly consentPolicy?: ConsentPolicy;
  readonly initialBlockMask?: number;
  readonly dialogPolicy?: DialogPolicy;
  readonly hooks?: PageAttachHooks;
}

export interface NavigateOptions {
  readonly waitUntil?: WaitUntil;
  readonly timeoutMs?: number;
  readonly referrer?: string;
  readonly consentPolicy?: ConsentPolicy;
}

export interface NavigateOutcome {
  readonly url: string;
  readonly title: string;
  readonly status?: number;
  readonly blocked?: BlockKind;
  readonly dialog?: DialogRecord;
  readonly capture: PageCapture;
  readonly note?: string;
}

export interface NavigationFailure {
  readonly _tag: "NavigationError";
  readonly url: string;
  readonly reason: string;
  readonly message: string;
}

export interface Page {
  readonly session: CdpSession;
  readonly state: PageState;
  readonly targetId: string | undefined;
  readonly mainFrameId: string | undefined;
  readonly locator: LocatorBridgeService;
  readonly input: InputDispatcher["Service"];
  readonly withBusy: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly navigate: (
    url: string,
    options?: NavigateOptions,
  ) => Effect.Effect<NavigateOutcome, CdpFailure | NavigationFailure>;
  readonly reload: (options?: {
    readonly waitUntil?: WaitUntil;
    readonly ignoreCache?: boolean;
    readonly timeoutMs?: number;
  }) => Effect.Effect<NavigateOutcome, CdpFailure>;
  readonly goBack: (options?: {
    readonly waitUntil?: WaitUntil;
    readonly timeoutMs?: number;
  }) => Effect.Effect<NavigateOutcome, CdpFailure>;
  readonly goForward: (options?: {
    readonly waitUntil?: WaitUntil;
    readonly timeoutMs?: number;
  }) => Effect.Effect<NavigateOutcome, CdpFailure>;
  readonly capture: (timeoutMs?: number) => Effect.Effect<PageCapture, CdpFailure>;
  readonly screenshot: (
    options: Omit<ScreenshotOptions, "captureSink">,
  ) => Effect.Effect<CaptureResult, CaptureError | CdpFailure>;
  readonly content: (budget?: number) => Effect.Effect<string, CdpFailure>;
  readonly markdown: (budget?: number) => Effect.Effect<string, CdpFailure>;
  readonly markdownScoped: (
    scopeSelector: string,
    budget?: number,
  ) => Effect.Effect<string, CdpFailure>;
  readonly outline: (maxItems?: number) => Effect.Effect<string, CdpFailure>;
  readonly extractBasic: (
    kind: "links" | "forms",
    limit?: number,
  ) => Effect.Effect<Json, CdpFailure>;
  readonly detectBlock: () => Effect.Effect<BlockKind | undefined>;
  readonly dismissConsent: (policy?: ConsentPolicy) => Effect.Effect<ConsentOutcome>;
  readonly readConsole: (options?: {
    readonly collectMs?: number;
    readonly maxEntries?: number;
  }) => Effect.Effect<ReadonlyArray<ConsoleEntry>, CdpFailure>;
  readonly clearConsole: () => Effect.Effect<void>;
  readonly setDialogPolicy: (policy: DialogPolicy) => Effect.Effect<void>;
  readonly expectDialog: (expect: DialogExpect | undefined) => Effect.Effect<void>;
  readonly lastDialog: () => DialogRecord | undefined;
  readonly dialogs: () => ReadonlyArray<DialogRecord>;
  readonly downloads: () => ReadonlyArray<DownloadRecord>;
  readonly setBlockClasses: (mask: number) => Effect.Effect<void>;
  readonly setBlockedUrls: (patterns: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly saveRefs: () => Effect.Effect<boolean>;
  readonly isClosed: () => boolean;
}
