// oxlint-disable effecttsgo/node-builtin-import -- Paths in payloads are checked with the platform rules.
import * as NodePath from "node:path";

import { Observation, StepsExpr, TextMatch } from "@onicode/locator-engine/expression";
import * as Schema from "effect/Schema";

export { Observation, StepsExpr };

export const OBU_WORKER_PROTOCOL = 2;

const KiB = 1024;
const MiB = 1024 * KiB;

const bounded = (maxLength: number) => Schema.String.check(Schema.isMaxLength(maxLength));
const nonEmpty = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

const Short = bounded(64 * KiB);
const Text = bounded(MiB);
const Url = bounded(2 * MiB);
const Handle = nonEmpty(4 * KiB);
const TabId = nonEmpty(256);
const Key = nonEmpty(256);
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const AbsolutePath = nonEmpty(4 * KiB).check(
  Schema.makeFilter((path: string) => NodePath.isAbsolute(path) || "the path must be absolute"),
);

const JsonRecord = Schema.Record(Schema.String, Schema.Json);
const jsonWithin = (maxChars: number) =>
  Schema.makeFilter(
    (value: typeof JsonRecord.Type) =>
      JSON.stringify(value).length <= maxChars ||
      `must serialize to at most ${maxChars} characters`,
  );
export const BoundedJsonRecord = JsonRecord.check(jsonWithin(MiB));

/** `OBU_SESSION`'s rule: 1–32 of `[A-Za-z0-9-_.]`, not starting with `.`. */
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,31}$/;
export const SessionName = Schema.String.check(Schema.isPattern(SESSION_NAME_PATTERN));

export const BrowserTarget = Schema.Literals(["panel", "isolated", "personal"]);
export type BrowserTarget = typeof BrowserTarget.Type;

export const PersonalBrowserSpec = Schema.Struct({
  port: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
});
export type PersonalBrowserSpec = typeof PersonalBrowserSpec.Type;

export const InitPayload = Schema.Struct({
  protocol: Schema.Literal(OBU_WORKER_PROTOCOL),
  buildHash: nonEmpty(128),
  home: AbsolutePath,
  sessionName: SessionName,
  target: BrowserTarget,
  personal: Schema.optionalKey(PersonalBrowserSpec),
  chromePath: Schema.optionalKey(AbsolutePath),
  noActivate: Schema.Literal(true),
});
export type InitPayload = typeof InitPayload.Type;

export const WorkerLane = Schema.Literals(["real", "agent"]);
export type WorkerLane = typeof WorkerLane.Type;

export const InitResult = Schema.Struct({ version: Schema.String, lane: WorkerLane });

export const Empty = Schema.Struct({});

export const ObservePayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  expr: StepsExpr,
  waitMs: NonNegativeInt.check(Schema.isLessThanOrEqualTo(600_000)),
  sinceRev: Schema.optionalKey(Short),
  nearest: Schema.optionalKey(Schema.Boolean),
});
export type ObservePayload = typeof ObservePayload.Type;

const MouseButton = Schema.Literals(["left", "right", "middle"]);
export const Modifier = Schema.Literals(["Alt", "Control", "Meta", "Shift"]);
export type Modifier = typeof Modifier.Type;

export const PerformAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["click", "dblclick"]),
    button: Schema.optionalKey(MouseButton),
    modifiers: Schema.optionalKey(Schema.Array(Modifier).check(Schema.isMaxLength(4))),
  }),
  Schema.Struct({ type: Schema.Literal("hover") }),
  Schema.Struct({ type: Schema.Literal("fill"), value: Text }),
  Schema.Struct({
    type: Schema.Literal("pressSequentially"),
    text: Text,
    delay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({ type: Schema.Literal("press"), key: Key }),
  Schema.Struct({ type: Schema.Literals(["check", "uncheck"]) }),
  Schema.Struct({
    type: Schema.Literal("selectOption"),
    values: Schema.Array(TextMatch).check(Schema.isMaxLength(1024)),
  }),
  Schema.Struct({
    type: Schema.Literal("setInputFiles"),
    files: Schema.Array(nonEmpty(4 * KiB)).check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({ type: Schema.Literals(["scrollIntoView", "scrollUntilVisible"]) }),
]);
export type PerformAction = typeof PerformAction.Type;

export const PerformPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  h: Handle,
  action: PerformAction,
  watchNavigationMs: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(30_000))),
});
export type PerformPayload = typeof PerformPayload.Type;

export const Dialog = Schema.Struct({ type: Schema.String, message: Schema.String });
export type Dialog = typeof Dialog.Type;

export const PerformResult = Schema.Struct({
  readback: Schema.optionalKey(Schema.Json),
  navigated: Schema.optionalKey(Schema.Literal(true)),
  dialog: Schema.optionalKey(Schema.NullOr(Dialog)),
  openedTab: Schema.optionalKey(Schema.String),
});
export type PerformResult = typeof PerformResult.Type;

export const ReadWhat = Schema.Literals([
  "textContent",
  "innerText",
  "inputValue",
  "boundingBox",
  "checked",
]);

export const ReadPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  h: Handle,
  what: ReadWhat,
});
export type ReadPayload = typeof ReadPayload.Type;

export const ReadResult = Schema.Struct({ value: Schema.Json });

export const ReadAllWhat = Schema.Literals(["textContent"]);
export type ReadAllWhat = typeof ReadAllWhat.Type;

export const ReadAllPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  expr: StepsExpr,
  what: ReadAllWhat,
});
export type ReadAllPayload = typeof ReadAllPayload.Type;

export const ReadAllResult = Schema.Struct({
  values: Schema.Array(Schema.NullOr(Schema.String)),
});
export type ReadAllResult = typeof ReadAllResult.Type;

export const KeyboardPayload = Schema.Union([
  Schema.Struct({ tab: Schema.optionalKey(TabId), op: Schema.Literal("press"), key: Key }),
  Schema.Struct({ tab: Schema.optionalKey(TabId), op: Schema.Literals(["down", "up"]), key: Key }),
  Schema.Struct({
    tab: Schema.optionalKey(TabId),
    op: Schema.Literal("type"),
    text: Text,
    delayMs: Schema.optionalKey(
      Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10_000)),
    ),
  }),
]);
export type KeyboardPayload = typeof KeyboardPayload.Type;

export const WaitUntil = Schema.Literals(["load", "domcontentloaded", "commit", "networkidle"]);
export type WaitUntil = typeof WaitUntil.Type;

export const NavigatePayload = Schema.Union([
  Schema.Struct({
    tab: Schema.optionalKey(TabId),
    kind: Schema.Literal("goto"),
    url: nonEmpty(2 * MiB),
    waitUntil: Schema.optionalKey(WaitUntil),
  }),
  Schema.Struct({
    tab: Schema.optionalKey(TabId),
    kind: Schema.Literal("reload"),
    waitUntil: Schema.optionalKey(WaitUntil),
    ignoreCache: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    tab: Schema.optionalKey(TabId),
    kind: Schema.Literals(["back", "forward"]),
    waitUntil: Schema.optionalKey(WaitUntil),
  }),
]);
export type NavigatePayload = typeof NavigatePayload.Type;

export const NavigateResult = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  blocked: Schema.optionalKey(Schema.String),
  dialog: Schema.optionalKey(Schema.NullOr(Dialog)),
});
export type NavigateResult = typeof NavigateResult.Type;

export const TabSummary = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  title: Schema.String,
  active: Schema.Boolean,
});
export const TabsListResult = Schema.Struct({ tabs: Schema.Array(TabSummary) });
export const TabsOpenPayload = Schema.Struct({
  url: Schema.optionalKey(Url),
  waitUntil: Schema.optionalKey(WaitUntil),
});
export type TabsOpenPayload = typeof TabsOpenPayload.Type;
export const TabsOpenResult = Schema.Struct({ id: Schema.String });
export const TabsClosePayload = Schema.Struct({ id: TabId });

export const TabMetaPayload = Schema.Struct({ tab: Schema.optionalKey(TabId) });
export type TabMetaPayload = typeof TabMetaPayload.Type;
export const TabMetaResult = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  title: Schema.String,
});
export type TabMetaResult = typeof TabMetaResult.Type;

export const DialogPolicyPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  mode: Schema.Literals(["accept", "dismiss"]),
  promptText: Schema.optionalKey(Text),
});
export type DialogPolicyPayload = typeof DialogPolicyPayload.Type;

export const ExpectDialogPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  accept: Schema.Boolean,
  promptText: Schema.optionalKey(Text),
  matchText: Schema.optionalKey(Short),
  origin: Schema.optionalKey(Short),
});
export type ExpectDialogPayload = typeof ExpectDialogPayload.Type;

export const DialogsListPayload = Schema.Struct({ tab: Schema.optionalKey(TabId) });
export type DialogsListPayload = typeof DialogsListPayload.Type;

export const DialogSummary = Schema.Struct({
  type: Schema.String,
  message: Schema.String,
  handled: Schema.Boolean,
  accepted: Schema.optionalKey(Schema.Boolean),
  via: Schema.optionalKey(Schema.String),
  timestampMs: Schema.optionalKey(Schema.Number),
});
export type DialogSummary = typeof DialogSummary.Type;

export const DialogsListResult = Schema.Struct({
  dialogs: Schema.Array(DialogSummary),
});
export type DialogsListResult = typeof DialogsListResult.Type;

export const DownloadsListPayload = Schema.Struct({ tab: Schema.optionalKey(TabId) });
export type DownloadsListPayload = typeof DownloadsListPayload.Type;

export const DownloadSummary = Schema.Struct({
  guid: Schema.String,
  url: Schema.String,
  suggestedFilename: Schema.String,
  state: Schema.Literals(["inProgress", "completed", "canceled"]),
  filePath: Schema.optionalKey(Schema.String),
  totalBytes: Schema.optionalKey(Schema.Number),
  receivedBytes: Schema.optionalKey(Schema.Number),
  startedAtMs: Schema.optionalKey(Schema.Number),
  completedAtMs: Schema.optionalKey(Schema.Number),
});
export type DownloadSummary = typeof DownloadSummary.Type;

export const DownloadsListResult = Schema.Struct({
  downloads: Schema.Array(DownloadSummary),
});
export type DownloadsListResult = typeof DownloadsListResult.Type;

export const WaitForDownloadPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  timeoutMs: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(600_000))),
});
export type WaitForDownloadPayload = typeof WaitForDownloadPayload.Type;

export const WaitForDownloadResult = Schema.Struct({
  download: DownloadSummary,
});
export type WaitForDownloadResult = typeof WaitForDownloadResult.Type;

export const WaitForPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  kind: Schema.Literals(["url", "loadState", "settle"]),
  pattern: Schema.optionalKey(Short),
  state: Schema.optionalKey(WaitUntil),
  timeoutMs: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(600_000))),
});
export type WaitForPayload = typeof WaitForPayload.Type;

export const WaitForResult = Schema.Struct({
  matched: Schema.Boolean,
  url: Schema.String,
});
export type WaitForResult = typeof WaitForResult.Type;

export const ViewportSetPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  width: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 8_192 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 8_192 })),
  scale: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0.25), Schema.isLessThanOrEqualTo(4)),
  ),
});
export type ViewportSetPayload = typeof ViewportSetPayload.Type;

export const ColorScheme = Schema.Literals(["light", "dark", "no-preference"]);
export type ColorScheme = typeof ColorScheme.Type;

export const EmulateMediaPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  colorScheme: Schema.NullOr(ColorScheme),
});
export type EmulateMediaPayload = typeof EmulateMediaPayload.Type;

export const PageLogsKind = Schema.Literals(["console", "network", "all"]);
export type PageLogsKind = typeof PageLogsKind.Type;

export const PageLogsPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  kind: PageLogsKind,
  clear: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(500))),
  collectMs: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(10_000))),
});
export type PageLogsPayload = typeof PageLogsPayload.Type;

export const ConsoleLogEntry = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  source: Schema.optionalKey(Schema.String),
  lineNumber: Schema.optionalKey(Schema.Number),
  timestampMs: Schema.Number,
});
export type ConsoleLogEntry = typeof ConsoleLogEntry.Type;

export const NetworkLogEntry = Schema.Struct({
  requestId: Schema.String,
  method: Schema.String,
  url: Schema.String,
  resourceType: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  statusText: Schema.optionalKey(Schema.String),
  failed: Schema.optionalKey(Schema.Boolean),
  errorText: Schema.optionalKey(Schema.String),
  startedAtMs: Schema.Number,
  finishedAtMs: Schema.optionalKey(Schema.Number),
});
export type NetworkLogEntry = typeof NetworkLogEntry.Type;

export const PageLogsResult = Schema.Struct({
  console: Schema.Array(ConsoleLogEntry),
  network: Schema.Array(NetworkLogEntry),
});
export type PageLogsResult = typeof PageLogsResult.Type;

export const BlockUrlsPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  patterns: Schema.Array(Short).check(Schema.isMaxLength(256)),
});
export type BlockUrlsPayload = typeof BlockUrlsPayload.Type;

export const ScreenshotPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  h: Schema.optionalKey(Handle),
  fullPage: Schema.optionalKey(Schema.Boolean),
  path: AbsolutePath,
  format: Schema.Literals(["png", "jpeg", "webp"]),
  quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
});
export type ScreenshotPayload = typeof ScreenshotPayload.Type;

export const ScreenshotResult = Schema.Struct({
  path: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  bytes: Schema.Number,
  mimeType: Schema.String,
  /** The `clip.scale` the capture cap applied, when below 1. */
  scaled: Schema.optionalKey(Schema.Number),
});
export type ScreenshotResult = typeof ScreenshotResult.Type;

/** `see`'s arguments; `url`, `block` and `clear` are not part of the data surface. */
export const SeeArgs = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(["model", "content", "outline"])),
  filter: Schema.optionalKey(Short),
  content: Schema.optionalKey(Schema.Boolean),
  find: Schema.optionalKey(Short),
  extract: Schema.optionalKey(Schema.Literals(["links", "forms", "json", "auto"])),
  sort: Schema.optionalKey(
    Schema.Literals(["confidence", "top", "new", "controversial", "old", "qa"]),
  ),
  template: Schema.optionalKey(BoundedJsonRecord),
  limit: Schema.optionalKey(NonNegativeInt),
  logs: Schema.optionalKey(Schema.Literals(["console", "network", "xhr"])),
  preview: Schema.optionalKey(Schema.Boolean),
  changes: Schema.optionalKey(Schema.Boolean),
  items: Schema.optionalKey(Schema.Boolean),
  scope: Schema.optionalKey(Short),
  budget: Schema.optionalKey(NonNegativeInt),
  artifact: Schema.optionalKey(bounded(4 * KiB)),
  offset: Schema.optionalKey(NonNegativeInt),
  format: Schema.optionalKey(Schema.Literals(["text", "json"])),
});
export type SeeArgs = typeof SeeArgs.Type;

export const ImageBlock = Schema.Struct({ mimeType: Schema.String, data: Schema.String });

export const ObuSeePayload = Schema.Struct({ tab: Schema.optionalKey(TabId), args: SeeArgs });
export const ObuSeeResult = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(ImageBlock),
  notes: Schema.Array(Schema.String),
  data: Schema.optionalKey(Schema.Json),
});
export type ObuSeeResult = typeof ObuSeeResult.Type;

export const VisionFormat = Schema.Literals(["png", "jpeg", "webp"]);
export type VisionFormat = typeof VisionFormat.Type;

/** `vision`'s arguments; Onicode names the output `path` and `format` itself. */
export const VisionArgs = Schema.Struct({
  marks: Schema.optionalKey(Schema.Boolean),
  full: Schema.optionalKey(Schema.Boolean),
  size: Schema.optionalKey(bounded(64)),
  quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  ref: Schema.optionalKey(Short),
  selector: Schema.optionalKey(Short),
});
export type VisionArgs = typeof VisionArgs.Type;

export const ObuVisionPayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  args: VisionArgs,
  path: AbsolutePath,
  format: VisionFormat,
});
export const ObuVisionResult = Schema.Struct({
  text: Schema.String,
  path: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});

const SameSite = Schema.Literals(["Strict", "Lax", "None"]);

/** `state`'s operations on the data surface: reads and writes in one union, tabs and sessions excluded. */
export const StateOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("cookies"),
    url: Schema.optionalKey(Url),
    domain: Schema.optionalKey(Short),
  }),
  Schema.Struct({ op: Schema.Literals(["ls", "ss", "clear-ls", "clear-ss"]) }),
  Schema.Struct({
    op: Schema.Literal("set-cookie"),
    name: nonEmpty(64 * KiB),
    value: Text,
    url: Schema.optionalKey(Url),
    domain: Schema.optionalKey(Short),
    path: Schema.optionalKey(Short),
    secure: Schema.optionalKey(Schema.Boolean),
    httpOnly: Schema.optionalKey(Schema.Boolean),
    sameSite: Schema.optionalKey(SameSite),
  }),
  Schema.Struct({
    op: Schema.Literal("del-cookie"),
    name: nonEmpty(64 * KiB),
    url: Schema.optionalKey(Url),
    domain: Schema.optionalKey(Short),
    path: Schema.optionalKey(Short),
  }),
  Schema.Struct({ op: Schema.Literals(["set-ls", "set-ss"]), name: Short, value: Text }),
  Schema.Struct({ op: Schema.Literals(["rm-ls", "rm-ss"]), name: Short }),
  Schema.Struct({
    op: Schema.Literal("block"),
    classes: Schema.optionalKey(Short),
    clear: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type StateOp = typeof StateOp.Type;

export const ObuStatePayload = Schema.Struct({ tab: Schema.optionalKey(TabId), op: StateOp });
export const TextResult = Schema.Struct({ text: Schema.String });
export const ObuStateResult = Schema.Struct({
  text: Schema.String,
  notes: Schema.Array(Schema.String),
  data: Schema.optionalKey(Schema.Json),
});
export type ObuStateResult = typeof ObuStateResult.Type;

export const EVALUATE_RESULT_CAP = MiB;

export const ObuEvaluatePayload = Schema.Struct({
  tab: Schema.optionalKey(TabId),
  js: nonEmpty(MiB),
  ref: Schema.optionalKey(Short),
  h: Schema.optionalKey(Handle),
});
export const ObuEvaluateResult = Schema.Struct({
  value: Schema.Json,
  notes: Schema.Array(Schema.String),
  dialog: Schema.optionalKey(Schema.NullOr(Dialog)),
});
export type ObuEvaluateResult = typeof ObuEvaluateResult.Type;

export const CloseOwnTabsPayload = Schema.Struct({ forget: Schema.Boolean });
export const CloseOwnTabsResult = Schema.Struct({
  closed: NonNegativeInt,
  kept: Schema.Array(Schema.String),
});

export const WorkerStatus = Schema.Struct({
  rssBytes: Schema.Number,
  inFlight: NonNegativeInt,
  tabs: NonNegativeInt,
  lane: BrowserTarget,
  launched: Schema.Boolean,
  cdpLagged: NonNegativeInt,
  cdpShrunk: NonNegativeInt,
});
export type WorkerStatus = typeof WorkerStatus.Type;

export const PanelTarget = Schema.Struct({
  targetId: Schema.String,
  url: Schema.String,
  title: Schema.String,
  own: Schema.Boolean,
});
export const PanelTabsResult = Schema.Struct({ targets: Schema.Array(PanelTarget) });

export const PanelTargetMethod = Schema.Literals([
  "Target.createTarget",
  "Target.closeTarget",
  "Target.getTargets",
  "Target.getTargetInfo",
]);

export const AttachId = NonNegativeInt;

export const PanelTargetPayload = Schema.Struct({
  method: PanelTargetMethod,
  params: BoundedJsonRecord,
  attachId: Schema.optionalKey(AttachId),
});
export const PanelAttachPayload = Schema.Struct({ targetId: nonEmpty(256) });
export const PanelAttachResult = Schema.Struct({ attachId: AttachId });
export const PanelDetachPayload = Schema.Struct({ attachId: AttachId });
export const PanelCapturePayload = Schema.Struct({
  attachId: AttachId,
  params: BoundedJsonRecord,
  path: AbsolutePath,
});
export const CaptureResult = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  bytes: Schema.Number,
  mimeType: Schema.String,
});
