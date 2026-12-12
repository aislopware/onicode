import { type ImageRef, type OniError, oniError } from "@onicode/contracts";
import type { UiAction, UiDriver } from "@onicode/locator-engine/driver";
import {
  isUnchanged,
  type LocatorExpr,
  NotToggled,
  Refusal,
  type RootRef,
  type Step,
  type StepsExpr,
} from "@onicode/locator-engine/expression";
import { validateExpr } from "@onicode/locator-engine/match";
import {
  type ColorScheme,
  type ConsoleLogEntry,
  type DialogSummary,
  type DownloadSummary,
  EVALUATE_RESULT_CAP,
  type NetworkLogEntry,
  type ObuWorkerError,
  PerformAction,
  SeeArgs,
  StateOp,
  VisionArgs,
  type VisionFormat,
  type WaitUntil,
} from "@onicode/obu-core/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ObuWorkerClient } from "../../browserUse/ObuWorkerSessions.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import { codeModeScriptPath } from "../codeModeScriptPath.ts";
import type { TextMatchInput } from "./uiShared.ts";

export interface BrowserTab {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserDialog {
  readonly type: string;
  readonly message: string;
}

export interface ObuToolResult {
  readonly text: string;
  readonly images: ReadonlyArray<ImageRef>;
  readonly notes: ReadonlyArray<string>;
  readonly data?: unknown;
}

export type ImageFormat = "png" | "jpeg" | "webp";

interface BrowserCookie {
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

interface ObuEvaluateOutput {
  readonly value: unknown;
  readonly notes: ReadonlyArray<string>;
  readonly dialog: BrowserDialog | null;
}

const REFUSAL_CODES: ReadonlySet<string> = new Set<Refusal["code"]>([
  "NODE_STALE",
  "COVERED",
  "MOVING",
  "DISABLED",
  "NOT_EDITABLE",
  "OUTSIDE_VIEWPORT",
]);

const rateLimited = (error: ObuWorkerError) =>
  oniError("rate_limited", error.message, {
    data: error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs },
  });

/** Translates obu-core's internal tool names (`tabs.list`, `tabs.open`) into code-mode methods. */
const rewriteObuMessage = (message: string): string =>
  message
    .replace(/(?<![.\w])tabs\.list\b/g, "browser.tabs()")
    .replace(/(?<![.\w])tabs\.open\b/g, "browser.newPage()");

/** spec-ui §2.5: obu worker's error code to the script's error. */
const mapObuError = (error: ObuWorkerError): OniError => {
  const message = rewriteObuMessage(error.message);
  switch (error.code) {
    case "TAB_NOT_FOUND":
      return oniError("not_found", message, { reason: "tab_not_found" });
    case "BROWSER_CLOSED":
      return oniError("unavailable", message, { reason: "browser_closed" });
    case "CONSENT_DECLINED":
      return oniError("permission_denied", message, { reason: "host_authorization" });
    case "PANEL_RESTRICTED":
      return oniError("unavailable", message, { reason: "panel_cdp_restricted" });
    case "PANEL_CONTROL":
      return error.controlReason === "closed"
        ? oniError("not_found", message, { reason: "tab_not_found" })
        : oniError("conflict", message, {
            reason: "human_control",
            data: { controlReason: error.controlReason ?? "unknown" },
          });
    case "BAD_ARGUMENT":
      return oniError("invalid_arguments", message, { reason: "unsupported_argument" });
    // The page could not run the locator: unparsable CSS, or contentFrame() on no frame.
    case "BAD_LOCATOR":
      return oniError("invalid_arguments", message, { reason: "bad_locator" });
    case "RESULT_TOO_LARGE":
      return oniError("result_too_large", message, {
        data: { driverCode: error.code, dispatched: error.dispatched },
      });
    case "TIMEOUT":
      return oniError("unavailable", message, { reason: "upstream_timeout" });
  }
  if (error.status === 429) return rateLimited(error);
  return oniError("upstream_error", message, {
    data: {
      driverCode: error.code,
      dispatched: error.dispatched,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    },
  });
};

const detailOf = (error: ObuWorkerError) => {
  const detail = error.by ?? error.detail;
  return detail === undefined ? {} : { detail };
};

/** A refusal dispatched nothing; anything else is the script's error. */
const mapRefusal = (error: ObuWorkerError): Refusal | OniError =>
  REFUSAL_CODES.has(error.code) && error.dispatched === "no"
    ? new Refusal({ code: error.code as Refusal["code"], dispatched: "no", ...detailOf(error) })
    : mapObuError(error);

/** `NOT_TOGGLED` follows a click obu sent, so it is never a refusal. */
const mapPerformError = (error: ObuWorkerError): Refusal | NotToggled | OniError =>
  error.code === "NOT_TOGGLED"
    ? new NotToggled({ dispatched: "unknown", ...detailOf(error) })
    : mapRefusal(error);

const unsupported = (message: string) =>
  oniError("invalid_arguments", message, { reason: "unsupported_argument" });

/** The page evaluates steps only: nested roots were checked by `UiRootPins.resolveLocator`. */
const stepsOnly = (expr: LocatorExpr): StepsExpr => ({ steps: expr.steps.map(stepOnly) });

const stepOnly = (step: Step<LocatorExpr>): Step<StepsExpr> => {
  switch (step.k) {
    case "filter": {
      const { has, hasNot, ...rest } = step;
      return {
        ...rest,
        ...(has === undefined ? {} : { has: stepsOnly(has) }),
        ...(hasNot === undefined ? {} : { hasNot: stepsOnly(hasNot) }),
      };
    }
    case "or":
    case "and":
      return { k: step.k, other: stepsOnly(step.other) };
    default:
      return step;
  }
};

const decodePerformAction = Schema.decodeUnknownEffect(PerformAction);
const decodeSeeArgs = Schema.decodeUnknownEffect(SeeArgs);
const decodeVisionArgs = Schema.decodeUnknownEffect(VisionArgs);
const decodeStateOp = Schema.decodeUnknownEffect(StateOp);

const SEE_REFUSED = ["url", "block", "clear"] as const;
const VISION_REFUSED = ["url", "path"] as const;
const STATE_READS: ReadonlySet<string> = new Set(["cookies", "ls", "ss", "block"]);
const STATE_WRITES: ReadonlySet<string> = new Set([
  "set-cookie",
  "del-cookie",
  "set-ls",
  "set-ss",
  "rm-ls",
  "rm-ss",
  "clear-ls",
  "clear-ss",
  "block",
]);
const VISION_FORMATS: ReadonlySet<string> = new Set(["png", "jpeg", "webp"]);

type ObuArgs = Readonly<Record<string, unknown>>;

const refuseKeys = (tool: string, args: ObuArgs, keys: ReadonlyArray<string>) => {
  const key = keys.find((name) => args[name] !== undefined);
  return key === undefined
    ? Effect.void
    : Effect.fail(unsupported(`browser.obu.${tool} does not take ${key}.`));
};

const stateOp = (args: ObuArgs) => (typeof args.op === "string" ? args.op : "");
const blockWrites = (args: ObuArgs) => args.classes !== undefined || args.clear !== undefined;

const checkState = (args: ObuArgs) => {
  const op = stateOp(args);
  return STATE_READS.has(op) && !(op === "block" && blockWrites(args))
    ? Effect.void
    : Effect.fail(
        unsupported(
          `browser.obu.state reads cookies, ls, ss or block; ${op === "" ? "op is missing" : `not ${op}${op === "block" ? " with classes or clear" : ""}`}.`,
        ),
      );
};

const checkSetState = (args: ObuArgs) => {
  const op = stateOp(args);
  return STATE_WRITES.has(op) && (op !== "block" || blockWrites(args))
    ? Effect.void
    : Effect.fail(
        unsupported(
          op === "block"
            ? "browser.obu.setState blocks with classes or clear."
            : `browser.obu.setState does not run ${op === "" ? "without an op" : op}; use browser.tabs(), newPage() or page.close() for tabs.`,
        ),
      );
};

const asStrings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseCookiesData = (data: unknown): ReadonlyArray<BrowserCookie> => {
  if (!Array.isArray(data)) return [];
  const out: Array<BrowserCookie> = [];
  for (const item of data) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    out.push({
      name: item.name,
      value: typeof item.value === "string" ? item.value : "",
      domain: typeof item.domain === "string" ? item.domain : "",
      path: typeof item.path === "string" ? item.path : "/",
      secure: item.secure === true,
      httpOnly: item.httpOnly === true,
      ...(typeof item.sameSite === "string" ? { sameSite: item.sameSite } : {}),
      ...(typeof item.expires === "number" ? { expires: item.expires } : {}),
      ...(typeof item.session === "boolean" ? { session: item.session } : {}),
    });
  }
  return out;
};

const parseStorageData = (data: unknown): Readonly<Record<string, string>> => {
  if (!isRecord(data)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = typeof value === "string" ? value : String(value ?? "");
  }
  return out;
};

const resolveTimeoutMs = (
  timeout: number | undefined,
): Effect.Effect<number | undefined, OniError> => {
  if (timeout === undefined) return Effect.undefined;
  if (!Number.isFinite(timeout) || timeout < 0) {
    return Effect.fail(unsupported("timeout must be a non-negative finite number."));
  }
  return Effect.succeed(Math.min(600_000, Math.trunc(timeout)));
};

/**
 * The browser surface over one exec's OBU worker session (spec-ui §2.5): the `UiDriver` the
 * engine runs, and the page, tab and `obu.*` operations the runs call directly.
 */
export const make = Effect.fn("BrowserDriver.make")(function* (
  ctx: ExecContext,
  client: ObuWorkerClient,
) {
  const media = yield* CodeModeMedia.CodeModeMedia;
  const lanes = yield* CodeModeLanes.CodeModeLanes;

  const tabOf = (root: RootRef) =>
    root.kind === "page"
      ? Effect.succeed(root.tab)
      : Effect.fail(
          oniError("invalid_arguments", "A browser locator needs a page.", {
            reason: "bad_locator",
          }),
        );

  const imageFile = Effect.fn("BrowserDriver.screenshot")(function* (target: {
    readonly tab: string;
    readonly h?: string;
    readonly fullPage?: boolean;
    readonly format: ImageFormat;
    readonly quality?: number;
  }) {
    if (
      target.quality !== undefined &&
      (!Number.isInteger(target.quality) || target.quality < 0 || target.quality > 100)
    ) {
      return yield* unsupported("screenshot quality must be an integer between 0 and 100.");
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const slot = yield* media.allocateSlot(ctx, target.format);
        yield* client
          .Screenshot({
            tab: target.tab,
            ...(target.h === undefined ? {} : { h: target.h }),
            ...(target.fullPage === undefined ? {} : { fullPage: target.fullPage }),
            path: slot.path,
            format: target.format,
            ...(target.quality === undefined ? {} : { quality: target.quality }),
          })
          .pipe(Effect.mapError(mapRefusal));
        return yield* media.ingestFile(slot);
      }),
    );
  });

  /** `setInputFiles` paths resolved against the checkout before the worker sees them. */
  const resolveFiles = Effect.fn("BrowserDriver.resolveFiles")(function* (args: unknown) {
    const files =
      typeof args === "object" && args !== null && "files" in args
        ? asStrings((args as { readonly files: unknown }).files)
        : [];
    return yield* Effect.forEach(files, (file) => codeModeScriptPath(ctx, file));
  });

  const buildPerformAction = Effect.fn("BrowserDriver.performAction")(function* (
    action: UiAction,
    args: unknown,
  ) {
    const fields =
      typeof args === "object" && args !== null && !Array.isArray(args)
        ? (args as Readonly<Record<string, unknown>>)
        : {};
    const candidate =
      action === "setInputFiles"
        ? { type: action, files: yield* resolveFiles(args) }
        : { ...fields, type: action };
    return yield* decodePerformAction(candidate).pipe(
      Effect.mapError((error) => unsupported(error.message)),
    );
  });

  /**
   * The engine's port for one op: `screenshot` takes the op's format, `onDialog` hears the dialogs
   * `perform` reports, and `read` goes to the tab the engine last observed.
   */
  const ui = (
    options: {
      readonly format?: ImageFormat;
      readonly quality?: number;
      readonly onDialog?: (dialog: BrowserDialog) => void;
    } = {},
  ): UiDriver => {
    let observedTab: string | undefined;
    const observe: UiDriver["observe"] = Effect.fn("BrowserDriver.observe")(
      function* (expr, observeOptions) {
        const tab = yield* tabOf(expr.root);
        observedTab = tab;
        const waitMs = Math.max(0, Math.min(600_000, Math.trunc(observeOptions.waitMs)));
        return yield* client
          .Observe({
            tab,
            expr: stepsOnly(expr),
            ...(observeOptions.sinceRev === undefined ? {} : { sinceRev: observeOptions.sinceRev }),
            waitMs,
            ...(observeOptions.nearest === undefined ? {} : { nearest: observeOptions.nearest }),
          })
          .pipe(Effect.mapError(mapObuError));
      },
    );
    const perform: UiDriver["perform"] = Effect.fn("BrowserDriver.perform")(
      function* (expr, h, action, args) {
        const tab = yield* tabOf(expr.root);
        if (h === undefined) {
          return yield* oniError("invalid_arguments", `${action} needs a matched element.`, {
            reason: "unsupported_action",
          });
        }
        const performAction = yield* buildPerformAction(action, args);
        const performed = yield* client
          .Perform({ tab, h, action: performAction })
          .pipe(Effect.mapError(mapPerformError));
        const dialog = performed.dialog ?? undefined;
        if (dialog !== undefined) options.onDialog?.(dialog);
        if (
          action === "setInputFiles" &&
          isRecord(performed.readback) &&
          performed.readback.verified === false
        ) {
          const note =
            typeof performed.readback.note === "string" && performed.readback.note.length > 0
              ? performed.readback.note
              : "setInputFiles could not verify that the file input received the files.";
          if (performed.readback.delivered === false) {
            return yield* oniError("conflict", note, {
              reason: "NOT_ACTIONABLE",
              data: { why: "upload_unverified", readback: performed.readback },
            });
          }
          yield* Effect.logDebug("setInputFiles readback unavailable", { tab, note });
        }
        return {
          ...(performed.readback === undefined ? {} : { readback: performed.readback }),
          ...(performed.navigated === undefined ? {} : { navigated: performed.navigated }),
          ...(dialog === undefined ? {} : { dialog }),
        };
      },
    );
    const readAll: NonNullable<UiDriver["readAll"]> = Effect.fn("BrowserDriver.readAll")(
      function* (expr, what) {
        const tab = yield* tabOf(expr.root);
        const result = yield* client
          .ReadAll({ tab, expr: stepsOnly(expr), what })
          .pipe(Effect.mapError(mapObuError));
        return result.values;
      },
    );
    const diagnostics: NonNullable<UiDriver["diagnostics"]> = (root) => {
      if (root.kind !== "page") return Effect.undefined;
      return Effect.all(
        [
          client.TabMeta({ tab: root.tab }).pipe(Effect.orElseSucceed(() => undefined)),
          client
            .PageLogs({ tab: root.tab, kind: "all", limit: 5 })
            .pipe(Effect.orElseSucceed(() => undefined)),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([meta, logs]) => {
          if (meta === undefined && logs === undefined) return undefined;
          const recentErrors = (logs?.console ?? [])
            .filter((entry) => entry.level === "error" || entry.level === "assert")
            .slice(-5)
            .map((entry) => ({
              level: entry.level,
              text: entry.text,
              ...(entry.source === undefined ? {} : { source: entry.source }),
            }));
          const failedRequests = (logs?.network ?? [])
            .filter(
              (entry) =>
                entry.failed === true || (entry.status !== undefined && entry.status >= 400),
            )
            .slice(-5)
            .map((entry) => ({
              method: entry.method,
              url: entry.url,
              ...(entry.status === undefined ? {} : { status: entry.status }),
              ...(entry.errorText === undefined ? {} : { errorText: entry.errorText }),
            }));
          return {
            ...(meta === undefined ? {} : { url: meta.url, title: meta.title }),
            recentErrors,
            failedRequests,
          };
        }),
      );
    };
    const screenshot: UiDriver["screenshot"] = Effect.fn("BrowserDriver.elementScreenshot")(
      function* (target) {
        const tab = yield* tabOf(target.root);
        return yield* imageFile({
          tab,
          ...(target.h === undefined ? {} : { h: target.h }),
          ...(target.fullPage === undefined ? {} : { fullPage: target.fullPage }),
          format: options.format ?? "png",
          ...(options.quality === undefined ? {} : { quality: options.quality }),
        });
      },
    );
    return {
      observe,
      perform,
      read: (h, what) =>
        client.Read({ ...(observedTab === undefined ? {} : { tab: observedTab }), h, what }).pipe(
          Effect.mapError(mapRefusal),
          Effect.map((result) => result.value),
        ),
      readAll,
      screenshot,
      diagnostics,
      withSurfaceLane: (root, effect) =>
        root.kind === "page"
          ? lanes.withLane(ctx, `browser:${ctx.threadId}:${root.tab}`, effect)
          : effect,
      withWaitsLane: (effect) => lanes.withLane(ctx, "waits", effect),
    };
  };

  /** A whole-page screenshot: no element, so no refusal. */
  const pageScreenshot = (target: {
    readonly tab: string;
    readonly fullPage?: boolean;
    readonly format: ImageFormat;
    readonly quality?: number;
  }) =>
    imageFile(target).pipe(
      Effect.catchTags({
        Refusal: (refusal) =>
          Effect.fail(
            oniError("upstream_error", `obu refused the screenshot (${refusal.code}).`, {
              data: { driverCode: refusal.code },
            }),
          ),
      }),
    );

  const tabs = client.TabsList().pipe(
    Effect.mapError(mapObuError),
    Effect.map((result): ReadonlyArray<BrowserTab> => result.tabs),
  );

  const tabNotFound = (id?: string) =>
    oniError("not_found", id === undefined ? "No tab is open." : `Tab ${id} is not open.`, {
      reason: "tab_not_found",
    });

  /** A tab's entry from `TabsList`, or the active one. */
  const tab = Effect.fn("BrowserDriver.tab")(function* (id?: string) {
    const list = yield* tabs;
    const entry = list.find((candidate) =>
      id === undefined ? candidate.active : candidate.id === id,
    );
    if (entry === undefined) return yield* tabNotFound(id);
    return entry;
  });

  /** Lightweight URL and title lookup for a tab without listing targets. */
  const tabMeta = (id?: string) =>
    client.TabMeta(id === undefined ? {} : { tab: id }).pipe(Effect.mapError(mapObuError));

  const navigate = Effect.fn("BrowserDriver.navigate")(function* (
    tabId: string,
    kind: "goto" | "reload" | "back" | "forward",
    options: {
      readonly url?: string;
      readonly waitUntil?: WaitUntil;
      readonly ignoreCache?: boolean;
    } = {},
  ) {
    const payload =
      kind === "goto"
        ? options.url === undefined || options.url.length === 0
          ? yield* unsupported("page.goto requires a non-empty URL.")
          : {
              tab: tabId,
              kind: "goto" as const,
              url: options.url,
              ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
            }
        : kind === "reload"
          ? {
              tab: tabId,
              kind: "reload" as const,
              ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
              ...(options.ignoreCache === undefined ? {} : { ignoreCache: options.ignoreCache }),
            }
          : {
              tab: tabId,
              kind,
              ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
            };
    const navigated = yield* client
      .Navigate(payload)
      .pipe(
        Effect.mapError((error) =>
          error.code === "NAVIGATION_FAILED" && error.status === 429
            ? rateLimited(error)
            : mapObuError(error),
        ),
      );
    const { dialog, ...rest } = navigated;
    return { ...rest, dialog: dialog ?? null };
  });

  const keyboard = Effect.fn("BrowserDriver.keyboard")(function* (
    tabId: string,
    op: "press" | "type" | "down" | "up",
    value: string,
    delayMs?: number,
  ) {
    if (op !== "type") {
      if (value.length === 0) return yield* unsupported("keyboard requires a key name.");
      yield* client.Keyboard({ tab: tabId, op, key: value }).pipe(Effect.mapError(mapObuError));
      return;
    }
    if (delayMs !== undefined && (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 10_000)) {
      return yield* unsupported("keyboard.type delay must be between 0 and 10000 ms.");
    }
    yield* client
      .Keyboard({
        tab: tabId,
        op: "type",
        text: value,
        ...(delayMs !== undefined && delayMs > 0 ? { delayMs } : {}),
      })
      .pipe(Effect.mapError(mapObuError));
  });

  const dialogPolicy = (tabId: string, accept: boolean, promptText?: string) =>
    client
      .DialogPolicy({
        tab: tabId,
        mode: accept ? "accept" : "dismiss",
        ...(promptText === undefined ? {} : { promptText }),
      })
      .pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const expectDialog = (
    tabId: string,
    policy: {
      readonly accept: boolean;
      readonly promptText?: string;
      readonly matchText?: string;
    },
  ) =>
    client
      .ExpectDialog({
        tab: tabId,
        accept: policy.accept,
        ...(policy.promptText === undefined ? {} : { promptText: policy.promptText }),
        ...(policy.matchText === undefined ? {} : { matchText: policy.matchText }),
      })
      .pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const dialogs = (tabId: string): Effect.Effect<ReadonlyArray<DialogSummary>, OniError> =>
    client.DialogsList({ tab: tabId }).pipe(
      Effect.mapError(mapObuError),
      Effect.map((result) => result.dialogs),
    );

  const downloads = (tabId: string): Effect.Effect<ReadonlyArray<DownloadSummary>, OniError> =>
    client.DownloadsList({ tab: tabId }).pipe(
      Effect.mapError(mapObuError),
      Effect.map((result) => result.downloads),
    );

  const waitForDownload = Effect.fn("BrowserDriver.waitForDownload")(function* (
    tabId: string,
    options: { readonly timeout?: number } = {},
  ): Effect.fn.Return<DownloadSummary, OniError> {
    const timeoutMs = yield* resolveTimeoutMs(options.timeout);
    const result = yield* client
      .WaitForDownload({
        tab: tabId,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      .pipe(Effect.mapError(mapObuError));
    return result.download;
  });

  const waitForURL = Effect.fn("BrowserDriver.waitForURL")(function* (
    tabId: string,
    pattern: TextMatchInput,
    options: { readonly timeout?: number } = {},
  ): Effect.fn.Return<string, OniError> {
    const patternStr =
      typeof pattern === "string"
        ? pattern
        : "s" in pattern
          ? pattern.s
          : `/${pattern.re}/${pattern.flags}`;
    if (patternStr.length === 0) {
      return yield* unsupported("page.waitForURL requires a non-empty pattern.");
    }
    const timeoutMs = yield* resolveTimeoutMs(options.timeout);
    const result = yield* client
      .WaitFor({
        tab: tabId,
        kind: "url",
        pattern: patternStr,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      .pipe(Effect.mapError(mapObuError));
    if (!result.matched) {
      return yield* oniError(
        "unavailable",
        `Timed out waiting for URL to match ${patternStr} (current URL: ${result.url}).`,
        { reason: "upstream_timeout", data: { url: result.url } },
      );
    }
    return result.url;
  });

  const waitForLoadState = Effect.fn("BrowserDriver.waitForLoadState")(function* (
    tabId: string,
    state: "load" | "domcontentloaded" | "networkidle" = "load",
    options: { readonly timeout?: number } = {},
  ): Effect.fn.Return<void, OniError> {
    const timeoutMs = yield* resolveTimeoutMs(options.timeout);
    const result = yield* client
      .WaitFor({
        tab: tabId,
        kind: "loadState",
        state,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      .pipe(Effect.mapError(mapObuError));
    if (!result.matched) {
      return yield* oniError(
        "unavailable",
        `Timed out waiting for load state "${state}" (current URL: ${result.url}).`,
        { reason: "upstream_timeout", data: { url: result.url } },
      );
    }
  });

  const cookies = Effect.fn("BrowserDriver.cookies")(function* (
    tabId: string,
    filter: { readonly url?: string; readonly domain?: string } = {},
  ): Effect.fn.Return<ReadonlyArray<BrowserCookie>, OniError> {
    const op = yield* decodeStateOp({
      op: "cookies",
      ...(filter.url === undefined ? {} : { url: filter.url }),
      ...(filter.domain === undefined ? {} : { domain: filter.domain }),
    }).pipe(Effect.mapError((error) => unsupported(error.message)));
    const result = yield* client.ObuState({ tab: tabId, op }).pipe(Effect.mapError(mapObuError));
    return parseCookiesData(result.data);
  });

  const setCookie = Effect.fn("BrowserDriver.setCookie")(function* (
    tabId: string,
    cookie: {
      readonly name: string;
      readonly value: string;
      readonly url?: string;
      readonly domain?: string;
      readonly path?: string;
      readonly secure?: boolean;
      readonly httpOnly?: boolean;
      readonly sameSite?: "Strict" | "Lax" | "None";
    },
  ): Effect.fn.Return<void, OniError> {
    const op = yield* decodeStateOp({ op: "set-cookie", ...cookie }).pipe(
      Effect.mapError((error) => unsupported(error.message)),
    );
    yield* client.ObuState({ tab: tabId, op }).pipe(Effect.mapError(mapObuError));
  });

  const deleteCookie = Effect.fn("BrowserDriver.deleteCookie")(function* (
    tabId: string,
    cookie: {
      readonly name: string;
      readonly url?: string;
      readonly domain?: string;
      readonly path?: string;
    },
  ): Effect.fn.Return<void, OniError> {
    const op = yield* decodeStateOp({ op: "del-cookie", ...cookie }).pipe(
      Effect.mapError((error) => unsupported(error.message)),
    );
    yield* client.ObuState({ tab: tabId, op }).pipe(Effect.mapError(mapObuError));
  });

  const storage = Effect.fn("BrowserDriver.storage")(function* (
    tabId: string,
    kind: "local" | "session",
  ): Effect.fn.Return<Readonly<Record<string, string>>, OniError> {
    const result = yield* client
      .ObuState({ tab: tabId, op: { op: kind === "local" ? "ls" : "ss" } })
      .pipe(Effect.mapError(mapObuError));
    return parseStorageData(result.data);
  });

  const setStorage = Effect.fn("BrowserDriver.setStorage")(function* (
    tabId: string,
    kind: "local" | "session",
    key: string,
    value: string,
  ): Effect.fn.Return<void, OniError> {
    const op = yield* decodeStateOp({
      op: kind === "local" ? "set-ls" : "set-ss",
      name: key,
      value,
    }).pipe(Effect.mapError((error) => unsupported(error.message)));
    yield* client.ObuState({ tab: tabId, op }).pipe(Effect.mapError(mapObuError));
  });

  const removeStorage = Effect.fn("BrowserDriver.removeStorage")(function* (
    tabId: string,
    kind: "local" | "session",
    key: string,
  ): Effect.fn.Return<void, OniError> {
    const op = yield* decodeStateOp({
      op: kind === "local" ? "rm-ls" : "rm-ss",
      name: key,
    }).pipe(Effect.mapError((error) => unsupported(error.message)));
    yield* client.ObuState({ tab: tabId, op }).pipe(Effect.mapError(mapObuError));
  });

  const clearStorage = Effect.fn("BrowserDriver.clearStorage")(function* (
    tabId: string,
    kind: "local" | "session",
  ): Effect.fn.Return<void, OniError> {
    yield* client
      .ObuState({ tab: tabId, op: { op: kind === "local" ? "clear-ls" : "clear-ss" } })
      .pipe(Effect.mapError(mapObuError));
  });

  const consoleLogs = (
    tabId: string,
    options: { readonly clear?: boolean; readonly limit?: number } = {},
  ): Effect.Effect<ReadonlyArray<ConsoleLogEntry>, OniError> =>
    client
      .PageLogs({
        tab: tabId,
        kind: "console",
        ...(options.clear === undefined ? {} : { clear: options.clear }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      })
      .pipe(
        Effect.mapError(mapObuError),
        Effect.map((result) => result.console),
      );

  const networkLogs = (
    tabId: string,
    options: { readonly clear?: boolean; readonly limit?: number } = {},
  ): Effect.Effect<ReadonlyArray<NetworkLogEntry>, OniError> =>
    client
      .PageLogs({
        tab: tabId,
        kind: "network",
        ...(options.clear === undefined ? {} : { clear: options.clear }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      })
      .pipe(
        Effect.mapError(mapObuError),
        Effect.map((result) => result.network),
      );

  const setViewportSize = (
    tabId: string,
    size: { readonly width: number; readonly height: number; readonly scale?: number },
  ) =>
    client
      .ViewportSet({
        tab: tabId,
        width: size.width,
        height: size.height,
        ...(size.scale === undefined ? {} : { scale: size.scale }),
      })
      .pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const emulateMedia = (tabId: string, media: { readonly colorScheme?: ColorScheme | null }) =>
    client
      .EmulateMedia({ tab: tabId, colorScheme: media.colorScheme ?? null })
      .pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const blockUrls = (tabId: string, patterns: ReadonlyArray<string>) =>
    client
      .BlockUrls({ tab: tabId, patterns: [...patterns] })
      .pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const openTab = (url?: string, options?: { readonly waitUntil?: WaitUntil }) =>
    client
      .TabsOpen({
        ...(url === undefined ? {} : { url }),
        ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
      })
      .pipe(
        Effect.mapError(mapObuError),
        Effect.map((result) => result.id),
      );

  const closeTab = (id: string) =>
    client.TabsClose({ id }).pipe(Effect.mapError(mapObuError), Effect.asVoid);

  const obu = {
    see: Effect.fn("BrowserDriver.obu.see")(function* (tab: string, args: ObuArgs) {
      yield* refuseKeys("see", args, SEE_REFUSED);
      const decodedArgs = yield* decodeSeeArgs(args).pipe(
        Effect.mapError((error) => unsupported(error.message)),
      );
      const result = yield* client
        .ObuSee({ tab, args: decodedArgs })
        .pipe(Effect.mapError(mapObuError));
      const images = yield* Effect.forEach(result.images, (image) =>
        media.ingestBytes(ctx, Buffer.from(image.data, "base64"), image.mimeType),
      );
      return {
        text: result.text,
        images,
        notes: result.notes,
        ...(result.data === undefined ? {} : { data: result.data }),
      } satisfies ObuToolResult;
    }),
    state: Effect.fn("BrowserDriver.obu.state")(function* (tab: string, args: ObuArgs) {
      yield* checkState(args);
      const op = yield* decodeStateOp(args).pipe(
        Effect.mapError((error) => unsupported(error.message)),
      );
      const result = yield* client.ObuState({ tab, op }).pipe(Effect.mapError(mapObuError));
      return {
        text: result.text,
        images: [],
        notes: result.notes,
        ...(result.data === undefined ? {} : { data: result.data }),
      } satisfies ObuToolResult;
    }),
    setState: Effect.fn("BrowserDriver.obu.setState")(function* (tab: string, args: ObuArgs) {
      yield* checkSetState(args);
      const op = yield* decodeStateOp(args).pipe(
        Effect.mapError((error) => unsupported(error.message)),
      );
      const result = yield* client.ObuState({ tab, op }).pipe(Effect.mapError(mapObuError));
      return {
        text: result.text,
        images: [],
        notes: result.notes,
        ...(result.data === undefined ? {} : { data: result.data }),
      } satisfies ObuToolResult;
    }),
    vision: Effect.fn("BrowserDriver.obu.vision")(function* (tab: string, args: ObuArgs) {
      yield* refuseKeys("vision", args, VISION_REFUSED);
      const format = args.format ?? "png";
      if (typeof format !== "string" || !VISION_FORMATS.has(format)) {
        return yield* unsupported(`browser.obu.vision does not write ${String(format)} images.`);
      }
      const { format: _format, ...visionRest } = args;
      const decodedArgs = yield* decodeVisionArgs(visionRest).pipe(
        Effect.mapError((error) => unsupported(error.message)),
      );
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const slot = yield* media.allocateSlot(ctx, format as VisionFormat);
          const result = yield* client
            .ObuVision({
              tab,
              args: decodedArgs,
              path: slot.path,
              format: format as VisionFormat,
            })
            .pipe(Effect.mapError(mapObuError));
          const image = yield* media.ingestFile(slot);
          return { text: result.text, images: [image], notes: [] } satisfies ObuToolResult;
        }),
      );
    }),
    evaluate: Effect.fn("BrowserDriver.obu.evaluate")(function* (
      tab: string,
      code: string,
      options?: {
        readonly ref?: string;
        readonly h?: string;
        readonly onDialog?: (dialog: BrowserDialog) => void;
      },
    ): Effect.fn.Return<ObuEvaluateOutput, OniError> {
      if (code.length === 0) return { value: null, notes: [], dialog: null };
      if (code.length > EVALUATE_RESULT_CAP) {
        return yield* unsupported("browser.obu.evaluate code exceeds 1 MiB.");
      }
      if (options?.ref !== undefined && options?.h !== undefined) {
        return yield* unsupported("browser.obu.evaluate cannot combine ref and h.");
      }
      const result = yield* client
        .ObuEvaluate({
          tab,
          js: code,
          ...(options?.ref === undefined ? {} : { ref: options.ref }),
          ...(options?.h === undefined ? {} : { h: options.h }),
        })
        .pipe(Effect.mapError(mapObuError));
      const dialog = result.dialog ?? null;
      if (dialog !== null) options?.onDialog?.(dialog);
      return { value: result.value, notes: result.notes, dialog };
    }),
  };

  const evaluateLocator = Effect.fn("BrowserDriver.evaluateLocator")(function* (
    expr: LocatorExpr,
    code: string,
    options: {
      readonly timeoutMs?: number;
      readonly onDialog?: (dialog: BrowserDialog) => void;
    } = {},
  ): Effect.fn.Return<ObuEvaluateOutput, OniError> {
    const invalid = validateExpr(expr, expr.surface);
    if (invalid !== undefined) {
      return yield* oniError("invalid_arguments", `The locator is invalid: ${invalid}`, {
        reason: "bad_locator",
      });
    }
    if (code.length === 0) return { value: null, notes: [], dialog: null };
    if (code.length > EVALUATE_RESULT_CAP) {
      return yield* unsupported("locator.evaluate code exceeds 1 MiB.");
    }
    const tab = yield* tabOf(expr.root);
    const timeoutMs = (yield* resolveTimeoutMs(options.timeoutMs)) ?? 10_000;
    const driver = ui();

    const resolveHandle = Effect.fnUntraced(function* (deadline: number) {
      let sinceRev: string | undefined;
      for (;;) {
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) break;
        const observation = yield* driver.observe(expr, {
          ...(sinceRev === undefined ? {} : { sinceRev }),
          waitMs: Math.min(remaining, 8_000),
        });
        if (isUnchanged(observation)) continue;
        if (observation.total > 1) {
          return yield* oniError(
            "conflict",
            `The locator resolved to ${observation.total} elements; a locator for one element must match exactly one. Narrow it, or add .first() when either will do.`,
            {
              reason: "LOCATOR_AMBIGUOUS",
              data: {
                candidates: observation.nodes.slice(0, 5).map((node) => ({
                  role: node.role,
                  name: node.name,
                  ...(node.box === undefined ? {} : { box: node.box }),
                })),
              },
            },
          );
        }
        if (observation.ambiguousFrame !== undefined) {
          return yield* oniError(
            "conflict",
            `contentFrame() resolved to ${observation.ambiguousFrame.total} elements; contentFrame() needs exactly one. Narrow it, or add .first() before .contentFrame().`,
            { reason: "LOCATOR_AMBIGUOUS", data: { candidates: [] } },
          );
        }
        const node = observation.nodes[0];
        if (node !== undefined) {
          if (node.h === undefined) {
            return yield* oniError("conflict", "The matched element cannot be addressed.", {
              reason: "NOT_ACTIONABLE",
              data: { why: "not_addressable", candidates: [] },
            });
          }
          return node.h;
        }
        sinceRev = observation.rev;
      }
      const last = yield* driver.observe(expr, { waitMs: 0, nearest: true });
      const nearest = isUnchanged(last) ? [] : (last.nearest ?? []);
      const diag =
        driver.diagnostics === undefined ? undefined : yield* driver.diagnostics(expr.root);
      return yield* oniError("not_found", "The locator matched no element.", {
        reason: "LOCATOR_NOT_FOUND",
        data: { nearest, ...(diag === undefined ? {} : { diagnostics: diag }) },
      });
    });

    return yield* lanes.withLane(
      ctx,
      `browser:${ctx.threadId}:${tab}`,
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const h = yield* resolveHandle(deadline);
          const evaluated = yield* client.ObuEvaluate({ tab, js: code, h }).pipe(
            Effect.map((res) => ({ _tag: "Ok" as const, res })),
            Effect.catch((error) =>
              error.code === "NODE_STALE" && error.dispatched === "no" && attempt === 0
                ? Effect.succeed({ _tag: "Stale" as const })
                : Effect.fail(mapObuError(error)),
            ),
          );
          if (evaluated._tag === "Stale") continue;
          const dialog = evaluated.res.dialog ?? null;
          if (dialog !== null) options.onDialog?.(dialog);
          return { value: evaluated.res.value, notes: evaluated.res.notes, dialog };
        }
        return yield* oniError(
          "unavailable",
          "The locator kept going stale while it was used; the page keeps replacing it.",
          { reason: "node_unstable" },
        );
      }),
    );
  });

  return {
    ui,
    tabs,
    tab,
    tabMeta,
    navigate,
    keyboard,
    dialogPolicy,
    expectDialog,
    dialogs,
    downloads,
    waitForDownload,
    waitForURL,
    waitForLoadState,
    cookies,
    setCookie,
    deleteCookie,
    storage,
    setStorage,
    removeStorage,
    clearStorage,
    console: consoleLogs,
    network: networkLogs,
    setViewportSize,
    emulateMedia,
    blockUrls,
    screenshot: pageScreenshot,
    openTab,
    closeTab,
    evaluateLocator,
    obu,
  };
});

export type BrowserDriver = Effect.Success<ReturnType<typeof make>>;
