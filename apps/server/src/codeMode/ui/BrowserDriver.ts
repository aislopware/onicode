import { type ImageRef, type OniError, oniError } from "@onicode/contracts";
import type { UiDriver } from "@onicode/locator-engine/driver";
import {
  type LocatorExpr,
  NotToggled,
  Observation,
  Refusal,
  type RootRef,
  type Step,
  type StepsExpr,
} from "@onicode/locator-engine/expression";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ObuDataClient, ObuDataError } from "../../browserUse/ObuDataSessions.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import * as HubPolicy from "../HubPolicy.ts";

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
}

export type ImageFormat = "png" | "jpeg";

const REFUSAL_CODES: ReadonlySet<string> = new Set<Refusal["code"]>([
  "NODE_STALE",
  "COVERED",
  "MOVING",
  "DISABLED",
  "NOT_EDITABLE",
  "OUTSIDE_VIEWPORT",
]);

const rateLimited = (error: ObuDataError) =>
  oniError("rate_limited", error.message, {
    data: error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs },
  });

/** spec-ui §2.5: obu's `data.code` to the script's error. */
const mapObuError = (error: ObuDataError): OniError => {
  switch (error.code) {
    case "TAB_NOT_FOUND":
      return oniError("not_found", error.message, { reason: "tab_not_found" });
    case "BROWSER_CLOSED":
      return oniError("unavailable", error.message, { reason: "browser_closed" });
    case "CONSENT_DECLINED":
      return oniError("permission_denied", error.message, { reason: "host_authorization" });
    case "PANEL_RESTRICTED":
      return oniError("unavailable", error.message, { reason: "panel_cdp_restricted" });
    case "PANEL_CONTROL":
      return error.controlReason === "closed"
        ? oniError("not_found", error.message, { reason: "tab_not_found" })
        : oniError("conflict", error.message, {
            reason: "human_control",
            data: { controlReason: error.controlReason ?? "unknown" },
          });
    case "BAD_ARGUMENT":
      return oniError("invalid_arguments", error.message, { reason: "unsupported_argument" });
    // The page could not run the locator: unparsable CSS, or contentFrame() on no frame.
    case "BAD_LOCATOR":
      return oniError("invalid_arguments", error.message, { reason: "bad_locator" });
  }
  if (error.status === 429) return rateLimited(error);
  return oniError("upstream_error", error.message, {
    data: {
      driverCode: error.code,
      dispatched: error.dispatched,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    },
  });
};

const detailOf = (error: ObuDataError) => {
  const detail = error.by ?? error.detail;
  return detail === undefined ? {} : { detail };
};

/** A refusal dispatched nothing; anything else is the script's error. */
const mapRefusal = (error: ObuDataError): Refusal | OniError =>
  REFUSAL_CODES.has(error.code) && error.dispatched === "no"
    ? new Refusal({ code: error.code as Refusal["code"], dispatched: "no", ...detailOf(error) })
    : mapObuError(error);

/** `NOT_TOGGLED` follows a click obu sent, so it is never a refusal. */
const mapPerformError = (error: ObuDataError): Refusal | NotToggled | OniError =>
  error.code === "NOT_TOGGLED"
    ? new NotToggled({ dispatched: "unknown", ...detailOf(error) })
    : mapRefusal(error);

const unsupported = (message: string) =>
  oniError("invalid_arguments", message, { reason: "unsupported_argument" });

const badResult = (method: string) =>
  oniError("upstream_error", `obu answered ${method} with an unexpected result.`, {
    data: { driverCode: "BAD_RESULT" },
  });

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

const decodeObservation = Schema.decodeUnknownEffect(Observation);
const TabsResult = Schema.Struct({
  tabs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      url: Schema.String,
      title: Schema.String,
      active: Schema.Boolean,
    }),
  ),
});
const decodeTabs = Schema.decodeUnknownEffect(TabsResult);
const DialogSchema = Schema.Struct({ type: Schema.String, message: Schema.String });
const PerformResultSchema = Schema.Struct({
  readback: Schema.optionalKey(Schema.Unknown),
  navigated: Schema.optionalKey(Schema.Boolean),
  dialog: Schema.optionalKey(Schema.NullOr(DialogSchema)),
});
const decodePerform = Schema.decodeUnknownEffect(PerformResultSchema);
const NavigateResult = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  blocked: Schema.optionalKey(Schema.String),
  dialog: Schema.optionalKey(Schema.NullOr(DialogSchema)),
});
const decodeNavigate = Schema.decodeUnknownEffect(NavigateResult);
const ReadResult = Schema.Struct({ value: Schema.Unknown });
const decodeRead = Schema.decodeUnknownEffect(ReadResult);
const OpenResult = Schema.Struct({ id: Schema.String });
const decodeOpen = Schema.decodeUnknownEffect(OpenResult);
const ContentBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
  Schema.Struct({ type: Schema.String }),
]);
const ObuCallResult = Schema.Struct({
  content: Schema.Array(ContentBlock),
  isError: Schema.optionalKey(Schema.Boolean),
});
const decodeObuCall = Schema.decodeUnknownEffect(ObuCallResult);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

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

/**
 * The browser surface over one exec's `obu data` session (spec-ui §2.5): the `UiDriver` the engine
 * runs, and the page, tab and `obu.call` operations the runs call directly.
 */
export const make = Effect.fn("BrowserDriver.make")(function* (
  ctx: ExecContext,
  client: ObuDataClient,
) {
  const media = yield* CodeModeMedia.CodeModeMedia;
  const policy = yield* HubPolicy.HubPolicy;
  const lanes = yield* CodeModeLanes.CodeModeLanes;

  const send = (method: string, params: unknown) =>
    client.call(method, params).pipe(Effect.mapError(mapObuError));
  const decoded =
    <A>(method: string, decode: (u: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
    (result: unknown) =>
      decode(result).pipe(Effect.mapError(() => badResult(method)));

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
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const slot = yield* media.allocateSlot(ctx, target.format);
        yield* client
          .call("screenshot", {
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

  /** `setInputFiles` paths under the `oni.fs.read` rules, resolved, before obu sees them. */
  const confineFiles = Effect.fn("BrowserDriver.confineFiles")(function* (args: unknown) {
    const files =
      typeof args === "object" && args !== null && "files" in args
        ? asStrings((args as { readonly files: unknown }).files)
        : [];
    const confined = yield* Effect.forEach(files, (file) => policy.confineRead(ctx, file));
    return { ...(args as object), files: confined };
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
        const result = yield* send("observe", {
          tab,
          expr: stepsOnly(expr),
          ...(observeOptions.sinceRev === undefined ? {} : { sinceRev: observeOptions.sinceRev }),
          waitMs: observeOptions.waitMs,
          ...(observeOptions.nearest === undefined ? {} : { nearest: observeOptions.nearest }),
        });
        return yield* decoded("observe", decodeObservation)(result);
      },
    );
    const perform: UiDriver["perform"] = Effect.fn("BrowserDriver.perform")(
      function* (expr, h, action, args) {
        const tab = yield* tabOf(expr.root);
        if (h === undefined)
          return yield* oniError("invalid_arguments", `${action} needs a matched element.`, {
            reason: "unsupported_action",
          });
        const sent = action === "setInputFiles" ? yield* confineFiles(args) : args;
        const result = yield* client
          .call("perform", { tab, h, action, args: sent })
          .pipe(Effect.mapError(mapPerformError));
        const performed = yield* decoded("perform", decodePerform)(result);
        const dialog = performed.dialog ?? undefined;
        if (dialog !== undefined) options.onDialog?.(dialog);
        return {
          ...(performed.readback === undefined ? {} : { readback: performed.readback }),
          ...(performed.navigated === undefined ? {} : { navigated: performed.navigated }),
          ...(dialog === undefined ? {} : { dialog }),
        };
      },
    );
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
        client
          .call("read", { ...(observedTab === undefined ? {} : { tab: observedTab }), h, what })
          .pipe(
            Effect.mapError(mapRefusal),
            Effect.flatMap(decoded("read", decodeRead)),
            Effect.map((result) => result.value),
          ),
      screenshot,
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

  const tabs = send("tabs.list", {}).pipe(
    Effect.flatMap(decoded("tabs.list", decodeTabs)),
    Effect.map((result): ReadonlyArray<BrowserTab> => result.tabs),
  );

  const tabNotFound = (id?: string) =>
    oniError("not_found", id === undefined ? "No tab is open." : `Tab ${id} is not open.`, {
      reason: "tab_not_found",
    });

  /** A tab's entry from `tabs.list`, or the active one. */
  const tab = Effect.fn("BrowserDriver.tab")(function* (id?: string) {
    const list = yield* tabs;
    const entry = list.find((candidate) =>
      id === undefined ? candidate.active : candidate.id === id,
    );
    if (entry === undefined) return yield* tabNotFound(id);
    return entry;
  });

  const navigate = Effect.fn("BrowserDriver.navigate")(function* (
    tabId: string,
    kind: "goto" | "reload" | "back" | "forward",
    options: {
      readonly url?: string;
      readonly waitUntil?: "load" | "domcontentloaded" | "commit";
    } = {},
  ) {
    const result = yield* client
      .call("navigate", {
        tab: tabId,
        kind,
        ...(options.url === undefined ? {} : { url: options.url }),
        ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
      })
      .pipe(
        Effect.mapError((error) =>
          error.code === "NAVIGATION_FAILED" && error.status === 429
            ? rateLimited(error)
            : mapObuError(error),
        ),
      );
    const navigated = yield* decoded("navigate", decodeNavigate)(result);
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
      yield* send("keyboard", { tab: tabId, op, key: value });
      return;
    }
    if (delayMs === undefined || delayMs <= 0) {
      yield* send("keyboard", { tab: tabId, op, text: value });
      return;
    }
    const chars = [...value];
    for (const [index, char] of chars.entries()) {
      if (index > 0) yield* Effect.sleep(delayMs);
      yield* send("keyboard", { tab: tabId, op, text: char });
    }
  });

  const dialogPolicy = (tabId: string, accept: boolean, promptText?: string) =>
    send("dialog.policy", {
      tab: tabId,
      mode: accept ? "accept" : "dismiss",
      ...(promptText === undefined ? {} : { promptText }),
    }).pipe(Effect.asVoid);

  const openTab = (url?: string) =>
    send("tabs.open", url === undefined ? {} : { url }).pipe(
      Effect.flatMap(decoded("tabs.open", decodeOpen)),
      Effect.map((result) => result.id),
    );

  const closeTab = (id: string) => send("tabs.close", { id }).pipe(Effect.asVoid);

  const obuCall = (tab: string, tool: "see" | "state" | "vision" | "act", args: ObuArgs) =>
    send("obu.call", { tab, tool, args }).pipe(
      Effect.flatMap(decoded("obu.call", decodeObuCall)),
      Effect.flatMap((result) => {
        const text = result.content
          .flatMap((block) => (block.type === "text" && "text" in block ? [block.text] : []))
          .join("\n");
        return result.isError === true
          ? Effect.fail(
              oniError("upstream_error", text === "" ? `obu ${tool} failed.` : text, {
                data: { driverCode: "TOOL_ERROR" },
              }),
            )
          : Effect.succeed({ text, content: result.content });
      }),
    );

  const inlineImages = (content: ReadonlyArray<typeof ContentBlock.Type>) =>
    Effect.forEach(
      content.flatMap((block) =>
        block.type === "image" && "data" in block
          ? [{ data: block.data, mimeType: block.mimeType }]
          : [],
      ),
      (image) => media.ingestBytes(ctx, Buffer.from(image.data, "base64"), image.mimeType),
    );

  const withInlineImages = (tab: string, tool: "see" | "state", args: ObuArgs) =>
    obuCall(tab, tool, args).pipe(
      Effect.flatMap(({ text, content }) =>
        inlineImages(content).pipe(Effect.map((images): ObuToolResult => ({ text, images }))),
      ),
    );

  const obu = {
    see: Effect.fn("BrowserDriver.obu.see")(function* (tab: string, args: ObuArgs) {
      yield* refuseKeys("see", args, SEE_REFUSED);
      return yield* withInlineImages(tab, "see", args);
    }),
    state: Effect.fn("BrowserDriver.obu.state")(function* (tab: string, args: ObuArgs) {
      yield* checkState(args);
      return yield* withInlineImages(tab, "state", args);
    }),
    setState: Effect.fn("BrowserDriver.obu.setState")(function* (tab: string, args: ObuArgs) {
      yield* checkSetState(args);
      return yield* withInlineImages(tab, "state", args);
    }),
    vision: Effect.fn("BrowserDriver.obu.vision")(function* (tab: string, args: ObuArgs) {
      yield* refuseKeys("vision", args, VISION_REFUSED);
      const format = args.format ?? "png";
      if (typeof format !== "string" || !VISION_FORMATS.has(format))
        return yield* unsupported(`browser.obu.vision does not write ${String(format)} images.`);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const slot = yield* media.allocateSlot(ctx, format as "png" | "jpeg" | "webp");
          const { text } = yield* obuCall(tab, "vision", { ...args, path: slot.path });
          const image = yield* media.ingestFile(slot);
          return { text, images: [image] } satisfies ObuToolResult;
        }),
      );
    }),
    evaluate: Effect.fn("BrowserDriver.obu.evaluate")(function* (tab: string, code: string) {
      const { text } = yield* obuCall(tab, "act", { action: "eval", js: code, format: "json" });
      const trimmed = text.trim();
      if (trimmed === "" || trimmed === "undefined") return null;
      const parsed = decodeJson(trimmed);
      return parsed._tag === "Some" ? parsed.value : text;
    }),
  };

  return {
    ui,
    tabs,
    tab,
    navigate,
    keyboard,
    dialogPolicy,
    screenshot: pageScreenshot,
    openTab,
    closeTab,
    obu,
  };
});

export type BrowserDriver = Effect.Success<ReturnType<typeof make>>;
