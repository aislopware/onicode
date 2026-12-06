import { oniError, OniError } from "@onicode/contracts";
import type { UiDriver } from "@onicode/locator-engine/driver";
import {
  isUnchanged,
  type LocatorExpr,
  NotToggled,
  Refusal,
  type RefusalCode,
  type RootRef,
} from "@onicode/locator-engine/expression";
import {
  type CuaElement,
  type CuaFrame,
  type CuaObservation,
  DESKTOP_ROLE_TABLES,
  type DesktopPlatform,
  joinTrees,
  projectCuaWindow,
} from "@onicode/locator-engine/roles/desktop";
import { createTextMatcher, elementTextOf, type TextMatch } from "@onicode/locator-engine/text";
import * as HostProcess from "@onicode/shared/HostProcess";
import { locateInTree, makeTreeView, type TreeView } from "@onicode/locator-engine/tree";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { type CuaAccess, desktopPlatformOf } from "./cuaTable.ts";
import { CuaSessions } from "./CuaSessions.ts";

export type AppRoot = Extract<RootRef, { readonly kind: "app" }>;

export interface CuaWindowRef {
  readonly pid: number;
  readonly windowId: number;
  readonly title: string;
}

export class DesktopDriver extends Context.Service<
  DesktopDriver,
  {
    /** The exec's `UiDriver` for one app scope (§4.5, §4.6). */
    readonly forApp: (ctx: ExecContext, root: AppRoot) => UiDriver;
    /** The scope's main window, or its panel for `.modal()`, for calls that bypass the engine. */
    readonly mainWindow: (ctx: ExecContext, root: AppRoot) => Effect.Effect<CuaWindowRef, OniError>;
  }
>()("onicode/codeMode/ui/DesktopDriver") {}

const MAX_ELEMENTS = 1000;
const MAX_ELEMENTS_TRUNCATED = 5000;
/** Waits between polls after the first read; then every second (§4.6). */
const POLL_PACING_MS = [100, 250, 500];
const POLL_INTERVAL_MS = 1000;
/** How long a check waits for the tree to show the toggle: macOS acts with no post-action wait. */
export const CHECK_SETTLE_MS = 2000;
const SCROLL_PASSES = 20;
const SCROLL_AMOUNT = 3;
const MODAL_LAYER = 8;

type Payload = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Payload =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const textOfResult = (result: McpSchema.CallToolResult) => {
  for (const block of result.content) if (block.type === "text") return block.text;
  return undefined;
};

/** cua answers with `structuredContent`; older paths put the same JSON in a text block. */
export const payloadOf = (result: McpSchema.CallToolResult): Payload => {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const text = textOfResult(result);
  return text === undefined ? {} : Option.getOrElse(decodeJsonRecord(text), () => ({}));
};

const stringField = (payload: Payload, key: string) => {
  const value = payload[key];
  return typeof value === "string" ? value : undefined;
};

const isRefusal = Schema.is(Refusal);
const isOniError = Schema.is(OniError);

const REFUSALS: Readonly<Record<string, RefusalCode>> = {
  stale_element_token: "NODE_STALE",
  stale_revision: "NODE_STALE",
  stale_bare_row: "NODE_STALE",
  target_occluded: "COVERED",
  element_disabled: "DISABLED",
};

const HOST_AUTHORIZATION_CODES: ReadonlySet<string> = new Set([
  "permission_required",
  "automation_consent_required",
  "select_menu_would_raise_window",
]);

/** The §4.4 table: one failed cua call as a refusal (nothing dispatched) or an `OniError`. */
export const cuaError = (tool: string, result: McpSchema.CallToolResult): OniError | Refusal => {
  const payload = payloadOf(result);
  const code = stringField(payload, "code");
  const message =
    stringField(payload, "message") ??
    stringField(payload, "error") ??
    textOfResult(result) ??
    `${tool} failed${code === undefined ? "" : ` (${code})`}.`;
  if (code === undefined) return oniError("upstream_error", message, { tool });
  const refusal = REFUSALS[code];
  if (refusal !== undefined) return new Refusal({ code: refusal, dispatched: "no", detail: code });
  const data = { driverCode: code };
  if (code === "window_id_not_found" || code === "window_target_not_found")
    return oniError("not_found", message, { reason: "window_not_found", tool, data });
  if (HOST_AUTHORIZATION_CODES.has(code) || /(^|_)consent(_|$)/.test(code))
    return oniError("permission_denied", message, { reason: "host_authorization", tool, data });
  if (code === "window_owner_pid_mismatch") return oniError("conflict", message, { tool, data });
  if (code === "delivery_failed" || code.endsWith("_unavailable"))
    return oniError("unavailable", message, { tool, data });
  if (code.startsWith("invalid_")) return oniError("invalid_arguments", message, { tool, data });
  return oniError("upstream_error", message, {
    tool,
    data: { ...data, ...(payload["effect"] === undefined ? {} : { effect: payload["effect"] }) },
  });
};

/** The long tail (`computer.tools.*`, reads) has no refusal channel: a refusal is a `conflict`. */
export const asConflict = (error: OniError | Refusal): OniError =>
  isRefusal(error)
    ? oniError("conflict", `cua-driver refused the action (${error.detail ?? error.code}).`, {
        reason: error.code,
        data: { driverCode: error.detail, dispatched: "no" },
      })
    : error;

const unsupported = (action: string, hint?: string) =>
  oniError("invalid_arguments", `${action} is not available on the desktop.`, {
    reason: "unsupported_action",
    ...(hint === undefined ? {} : { hint }),
  });

const MODIFIERS: Readonly<Record<string, Readonly<Record<DesktopPlatform, string>>>> = {
  Meta: { macos: "cmd", windows: "win", linux: "super" },
  Control: { macos: "ctrl", windows: "ctrl", linux: "ctrl" },
  ControlOrMeta: { macos: "cmd", windows: "ctrl", linux: "ctrl" },
  Alt: { macos: "option", windows: "alt", linux: "alt" },
  Shift: { macos: "shift", windows: "shift", linux: "shift" },
};

const KEYS: Readonly<Record<string, string>> = {
  Enter: "return",
  Tab: "tab",
  Escape: "escape",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  " ": "space",
  Space: "space",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
};

const keyName = (platform: DesktopPlatform, key: string): string | undefined => {
  if (key === "Backspace") return platform === "linux" ? "backspace" : "delete";
  // macOS and Windows name no forward delete.
  if (key === "Delete") return platform === "linux" ? "delete" : undefined;
  return KEYS[key] ?? (/^(F([1-9]|1[0-2])|[A-Za-z0-9])$/.test(key) ? key.toLowerCase() : undefined);
};

/** A Playwright key (`"Enter"`, `"Meta+S"`) as cua's `press_key` or `hotkey` arguments. */
export const keyCall = (
  platform: DesktopPlatform,
  key: string,
):
  | { readonly tool: "press_key"; readonly args: { readonly key: string } }
  | { readonly tool: "hotkey"; readonly args: { readonly keys: ReadonlyArray<string> } }
  | OniError => {
  const parts = key.length > 1 && key.includes("+") ? key.split("+") : [key];
  const last = parts.at(-1) ?? "";
  const named = keyName(platform, last);
  const modifiers = parts.slice(0, -1).map((part) => MODIFIERS[part]?.[platform]);
  if (named === undefined || modifiers.some((part) => part === undefined))
    return unsupported(
      `press("${key}")`,
      "keys: Enter, Tab, Escape, arrows, letters, digits, F1-F12, with Meta, Control, Alt, Shift",
    );
  if (modifiers.length === 0) return { tool: "press_key", args: { key: named } };
  return {
    tool: "hotkey",
    args: { keys: [...modifiers.filter((part) => part !== undefined), named] },
  };
};

interface ListedWindow {
  readonly window_id: number;
  readonly pid: number;
  readonly title?: string;
  readonly layer?: number;
  readonly z_index?: number | null;
  readonly kind?: string;
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

const isListedWindow = (value: unknown): value is ListedWindow =>
  isRecord(value) && typeof value["window_id"] === "number" && typeof value["pid"] === "number";

const windowsOf = (payload: Payload): ReadonlyArray<ListedWindow> =>
  (Array.isArray(payload["windows"]) ? payload["windows"] : [])
    .filter(isListedWindow)
    .filter((window) => window.kind !== "window_sharing_indicator");

const frontmost = (windows: ReadonlyArray<ListedWindow>) => {
  let best: ListedWindow | undefined;
  for (const window of windows)
    if (
      Number.isInteger(window.z_index) &&
      (best === undefined || (window.z_index ?? 0) > (best.z_index ?? 0))
    )
      best = window;
  // `z_index: null` means stacking is unknown; array order says nothing either.
  return best ?? windows.find((window) => (window.layer ?? 0) === 0) ?? windows[0];
};

const inside = (inner: ListedWindow, outer: ListedWindow) => {
  const a = inner.bounds;
  const b = outer.bounds;
  if (a === undefined || b === undefined) return false;
  return (
    a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height
  );
};

const refOf = (window: ListedWindow): CuaWindowRef => ({
  pid: window.pid,
  windowId: window.window_id,
  title: window.title ?? "",
});

const isElement = (value: unknown): value is CuaElement =>
  isRecord(value) && typeof value["role"] === "string" && typeof value["depth"] === "number";

const rowsOf = (payload: Payload, key: "elements" | "observations") =>
  (Array.isArray(payload[key]) ? payload[key] : []).filter(isElement);

/** `"<code>: <detail>"`; `px_*` reasons only drop the screenshot, the tree stays valid. */
const degradedCodeOf = (payload: Payload): string | undefined => {
  const reason = stringField(payload, "degraded_reason");
  if (payload["degraded"] !== true && reason === undefined) return undefined;
  const code = reason === undefined ? "degraded" : (reason.split(":")[0] ?? reason).trim();
  return code.startsWith("px_") ? undefined : code;
};

interface WindowRead {
  readonly window: CuaWindowRef;
  readonly snapshotId: string;
  readonly revision: unknown;
  readonly elements: ReadonlyArray<CuaElement>;
  readonly observations: ReadonlyArray<CuaObservation>;
  readonly truncated: boolean;
  readonly degraded?: string;
}

interface Scope {
  readonly windows: ReadonlyArray<CuaWindowRef>;
}

interface Snapshot {
  readonly view: TreeView;
  readonly truncated: boolean;
  readonly degraded?: string;
}

/** Push-down only where cua's case-insensitive `a|b` substring filter cannot drop a match. */
const queryOf = (expr: LocatorExpr): string | undefined => {
  const [step, ...rest] = expr.steps;
  if (step === undefined || rest.length > 0) return undefined;
  const match: TextMatch | undefined =
    step.k === "role" ? step.name : step.k === "text" || step.k === "label" ? step.m : undefined;
  if (match === undefined || !("s" in match)) return undefined;
  if ("exact" in step && step.exact === true) return undefined;
  return match.s === "" || match.s.includes("|") ? undefined : match.s;
};

const sidOf = (token: string) => token.slice(0, token.lastIndexOf(":"));

const make = Effect.gen(function* () {
  const platform = desktopPlatformOf(yield* HostProcess.Platform);
  const cua = yield* CuaSessions;
  const media = yield* CodeModeMedia;
  const lanes = yield* CodeModeLanes;
  const table = DESKTOP_ROLE_TABLES[platform];

  const callWith = (ctx: ExecContext) =>
    Effect.fn("DesktopDriver.call")(function* (access: CuaAccess, tool: string, args: Payload) {
      const result = yield* cua.call({
        threadId: ctx.threadId,
        execId: ctx.execId,
        access,
        tool,
        args,
      });
      return { result, payload: payloadOf(result), failed: result.isError === true };
    });

  const resolveScopeWith = (ctx: ExecContext, root: AppRoot) =>
    Effect.fn("DesktopDriver.resolveScope")(function* () {
      const call = callWith(ctx);
      const list = (args: Payload) =>
        call("read", "list_windows", { ...args, on_screen_only: true }).pipe(
          Effect.flatMap(({ result, payload, failed }) =>
            failed
              ? Effect.fail(asConflict(cuaError("list_windows", result)))
              : Effect.succeed(windowsOf(payload)),
          ),
        );
      const appWindows = yield* list({ app: root.app });
      if (appWindows.length === 0)
        return yield* oniError("not_found", `${root.app} has no window on screen.`, {
          reason: "app_not_running",
          hint: `call computer.app("${root.app}").launch() first`,
        });
      let main = frontmost(appWindows);
      if (root.window !== undefined) {
        const matcher = createTextMatcher(root.window, false);
        const titled = appWindows.filter((window) =>
          matcher.matches(elementTextOf(window.title ?? "")),
        );
        if (titled.length > 1)
          return yield* oniError(
            "conflict",
            `${titled.length} windows of ${root.app} match that title.`,
            {
              reason: "LOCATOR_AMBIGUOUS",
              data: {
                candidates: titled.map((window) => ({
                  role: "window",
                  name: window.title ?? "",
                })),
              },
            },
          );
        main = titled[0];
        if (main === undefined)
          return yield* oniError("not_found", `${root.app} has no window with that title.`, {
            reason: "window_not_found",
            data: { titles: appWindows.map((window) => window.title ?? "") },
          });
      }
      if (main === undefined) return { main: undefined, scope: { windows: [] } };
      const anchor = main;
      if (root.modal === true) {
        const panels = (yield* list({})).filter(
          (window) => window.layer === MODAL_LAYER && inside(window, anchor),
        );
        const panel = frontmost(panels);
        return { main: anchor, scope: { windows: panel === undefined ? [] : [refOf(panel)] } };
      }
      if (root.menuBar === true) return { main: anchor, scope: { windows: [refOf(anchor)] } };
      const extras = (yield* list({ pid: anchor.pid })).filter(
        (window) =>
          window.window_id !== anchor.window_id &&
          (window.layer ?? 0) > 0 &&
          inside(window, anchor),
      );
      return { main: anchor, scope: { windows: [refOf(anchor), ...extras.map(refOf)] } };
    });

  const mainWindow: DesktopDriver["Service"]["mainWindow"] = Effect.fn("DesktopDriver.mainWindow")(
    function* (ctx, root) {
      const { main, scope } = yield* resolveScopeWith(ctx, root)();
      const window =
        root.modal === true ? scope.windows[0] : main === undefined ? undefined : refOf(main);
      if (window === undefined)
        return yield* oniError("not_found", `${root.app} shows no modal panel.`, {
          reason: "window_not_found",
        });
      return window;
    },
  );

  const forApp = (ctx: ExecContext, root: AppRoot): UiDriver => {
    const call = callWith(ctx);
    const resolveScope = resolveScopeWith(ctx, root);
    const scopeKind = root.menuBar === true ? "menubar" : "window";
    const reads = new Map<string, WindowRead>();
    const bySnapshot = new Map<string, WindowRead>();
    const latestSid = new Map<number, string>();
    const maxElementsOf = new Map<number, number>();
    const pidOf = new Map<number, number>();
    let latest: Snapshot | undefined;

    const remember = (key: string, read: WindowRead) => {
      reads.set(key, read);
      const previous = latestSid.get(read.window.windowId);
      if (previous !== undefined) bySnapshot.delete(previous);
      latestSid.set(read.window.windowId, read.snapshotId);
      bySnapshot.set(read.snapshotId, read);
      return read;
    };

    /** One `get_window_state`; a panel owned by another pid is retried under `owner_pid` once. */
    const windowState = Effect.fn("DesktopDriver.windowState")(function* (
      window: CuaWindowRef,
      args: Payload,
    ) {
      const pid = pidOf.get(window.windowId) ?? window.pid;
      const first = yield* call("read", "get_window_state", {
        ...args,
        pid,
        window_id: window.windowId,
      });
      let answer = first;
      if (first.failed && stringField(first.payload, "code") === "window_owner_pid_mismatch") {
        const owner = first.payload["owner_pid"];
        if (typeof owner === "number" && owner !== pid) {
          pidOf.set(window.windowId, owner);
          answer = yield* call("read", "get_window_state", {
            ...args,
            pid: owner,
            window_id: window.windowId,
          });
        }
      }
      if (answer.failed) return yield* asConflict(cuaError("get_window_state", answer.result));
      const degraded = degradedCodeOf(answer.payload);
      if (degraded === "screen_locked")
        return yield* oniError(
          "unavailable",
          "The screen is locked, so no window has an accessibility tree.",
          {
            reason: "screen_locked",
            hint: "wake and unlock the Mac, then retry",
          },
        );
      return { payload: answer.payload, degraded, pid: pidOf.get(window.windowId) ?? window.pid };
    });

    const readWindow = Effect.fn("DesktopDriver.readWindow")(function* (
      window: CuaWindowRef,
      query: string | undefined,
    ) {
      const maxElements = maxElementsOf.get(window.windowId) ?? MAX_ELEMENTS;
      const key = `${window.windowId}|${maxElements}|${query ?? ""}`;
      const base = {
        tree_format: "elements",
        include_screenshot: false,
        max_elements: maxElements,
        ...(query === undefined ? {} : { query }),
      };
      const cached = reads.get(key);
      if (cached !== undefined) {
        const polled = yield* windowState(window, { ...base, since: "latest" });
        const snapshotId = stringField(polled.payload, "snapshot_id");
        if (polled.payload["since_status"] === "no_change" && snapshotId !== undefined)
          // The tokens rebind to the new snapshot with the same indices.
          return remember(key, {
            ...cached,
            snapshotId,
            revision: polled.payload["ui_tree_revision"] ?? cached.revision,
            elements: cached.elements.map((row) =>
              row.element_index === undefined || row.element_token === undefined
                ? row
                : { ...row, element_token: `${snapshotId}:${row.element_index}` },
            ),
          });
      }
      let full = yield* windowState(window, base);
      let limit = maxElements;
      if (full.payload["truncated"] === true && limit < MAX_ELEMENTS_TRUNCATED) {
        limit = MAX_ELEMENTS_TRUNCATED;
        maxElementsOf.set(window.windowId, limit);
        full = yield* windowState(window, { ...base, max_elements: limit });
      }
      const read: WindowRead = {
        window: { ...window, pid: full.pid },
        snapshotId: stringField(full.payload, "snapshot_id") ?? "",
        revision: full.payload["ui_tree_revision"],
        elements: rowsOf(full.payload, "elements"),
        observations: rowsOf(full.payload, "observations"),
        truncated: full.payload["truncated"] === true,
        ...(full.degraded === undefined ? {} : { degraded: full.degraded }),
      };
      return remember(`${window.windowId}|${limit}|${query ?? ""}`, read);
    });

    /** `undefined` when a scope window went away between the listing and its read. */
    const readScope = Effect.fn("DesktopDriver.readScope")(function* (
      scope: Scope,
      query: string | undefined,
    ) {
      const windowReads: Array<WindowRead> = [];
      for (const window of scope.windows) {
        const read = yield* readWindow(window, query).pipe(
          Effect.catchIf(
            (error) => error.reason === "window_not_found",
            () => Effect.undefined,
          ),
        );
        if (read === undefined) return undefined;
        windowReads.push(read);
      }
      const degraded = windowReads.find((read) => read.degraded !== undefined)?.degraded;
      const snapshot: Snapshot = {
        view: makeTreeView(
          degraded === undefined
            ? joinTrees(
                windowReads.map((read) =>
                  projectCuaWindow(
                    { elements: read.elements, observations: read.observations },
                    { platform, scope: scopeKind },
                  ),
                ),
              )
            : [],
        ),
        truncated: windowReads.some((read) => read.truncated),
        ...(degraded === undefined ? {} : { degraded }),
      };
      latest = snapshot;
      return snapshot;
    });

    const locate = (snapshot: Snapshot, expr: LocatorExpr, nearest: boolean) => {
      const found = locateInTree(snapshot.view, expr, {
        surface: "desktop",
        nearest,
        ...(snapshot.truncated ? { truncated: true } : {}),
        ...(snapshot.degraded === undefined ? {} : { degraded: snapshot.degraded }),
      });
      return "invalid" in found
        ? Effect.fail(oniError("invalid_arguments", found.invalid, { reason: "bad_locator" }))
        : Effect.succeed(found);
    };

    const observeLoop = Effect.fn("DesktopDriver.observeLoop")(function* (
      expr: LocatorExpr,
      options: {
        readonly sinceRev?: string;
        readonly waitMs: number;
        readonly nearest?: boolean;
      },
    ) {
      const deadline = (yield* Clock.currentTimeMillis) + options.waitMs;
      const query = queryOf(expr);
      let scope: Scope | undefined;
      let vanished = false;
      for (let poll = 0; ;) {
        if (scope === undefined || scope.windows.length === 0)
          scope = (yield* resolveScope()).scope;
        const snapshot = yield* readScope(scope, query);
        if (snapshot === undefined) {
          if (vanished)
            return yield* oniError("not_found", "The window closed while it was being read.", {
              reason: "window_not_found",
            });
          vanished = true;
          scope = undefined;
          continue;
        }
        vanished = false;
        const observation = yield* locate(snapshot, expr, options.nearest === true);
        if (options.sinceRev === undefined || observation.rev !== options.sinceRev)
          return observation;
        const now = yield* Clock.currentTimeMillis;
        if (now >= deadline) return { rev: observation.rev, unchanged: true as const };
        yield* Effect.sleep(Math.min(POLL_PACING_MS[poll] ?? POLL_INTERVAL_MS, deadline - now));
        poll++;
      }
    });

    const observe: UiDriver["observe"] = (expr, options) => observeLoop(expr, options);

    const observeNow = (expr: LocatorExpr) =>
      observeLoop(expr, { waitMs: 0 }).pipe(
        Effect.map((observation) =>
          isUnchanged(observation) ? { rev: observation.rev, total: 0, nodes: [] } : observation,
        ),
      );

    const nodeOf = (h: string) => {
      const view = latest?.view;
      const index = view?.nodes.findIndex((node) => node.h === h) ?? -1;
      return view === undefined || index < 0 ? undefined : { view, index };
    };

    const targetOf = (h: string) => {
      const read = bySnapshot.get(sidOf(h));
      if (read === undefined)
        return Effect.fail(new Refusal({ code: "NODE_STALE", dispatched: "no" }));
      return Effect.succeed({
        element_token: h,
        ...(read.revision === undefined ? {} : { ui_tree_revision: read.revision }),
        ...(platform === "macos" ? { post_action_wait: "none" } : {}),
      });
    };

    /** One element action; a `suspected_noop` effect re-reads once before it counts as done. */
    const act = Effect.fn("DesktopDriver.act")(function* (
      expr: LocatorExpr,
      tool: string,
      h: string,
      args: Payload,
    ) {
      const target = yield* targetOf(h);
      const answer = yield* call("write", tool, { ...target, ...args });
      if (answer.failed) return yield* cuaError(tool, answer.result);
      if (answer.payload["effect"] === "suspected_noop") yield* observeNow(expr);
      return answer.payload;
    });

    const fill = Effect.fn("DesktopDriver.fill")(function* (
      expr: LocatorExpr,
      h: string,
      text: string,
    ) {
      const target = yield* targetOf(h);
      const answer = yield* call("write", "set_value", { ...target, value: text });
      const notApplied = answer.failed
        ? stringField(answer.payload, "code") === "write_not_applied"
        : answer.payload["committed"] === "not_committed";
      if (answer.failed && !notApplied) return yield* cuaError("set_value", answer.result);
      if (!notApplied) return;
      yield* act(expr, "click", h, {});
      // The click committed (and may have bumped the tree revision): what follows takes a fresh
      // token, and a failure past this point is not a refusal the engine may retry from the top.
      yield* Effect.gen(function* () {
        const found = yield* observeNow(expr);
        const fresh = found.total === 1 ? found.nodes[0]?.h : undefined;
        if (fresh === undefined)
          return yield* oniError("upstream_error", "The field changed after it was clicked.", {
            tool: "click",
          });
        yield* act(expr, "hotkey", fresh, { keys: [platform === "macos" ? "cmd" : "ctrl", "a"] });
        yield* act(expr, "type_text", fresh, { text });
      }).pipe(
        Effect.mapError((error) => {
          if (isRefusal(error)) {
            const driverCode = error.detail ?? error.code;
            return oniError(
              "upstream_error",
              `cua-driver refused to finish the fill (${driverCode}).`,
              {
                data: { driverCode, dispatched: "unknown" },
              },
            );
          }
          const data = typeof error.data === "object" && error.data !== null ? error.data : {};
          return oniError(error.code, error.message, {
            ...(error.reason === undefined ? {} : { reason: error.reason }),
            ...(error.tool === undefined ? {} : { tool: error.tool }),
            ...(error.hint === undefined ? {} : { hint: error.hint }),
            data: { ...data, dispatched: "unknown" },
          });
        }),
      );
    });

    const scrollAncestor = (h: string) => {
      const read = bySnapshot.get(sidOf(h));
      const rows = read?.elements ?? [];
      let position = rows.findIndex((row) => row.element_token === h);
      const own = rows[position]?.frame;
      while (position >= 0) {
        const row = rows[position];
        if (row === undefined) break;
        const parent =
          row.parent_index === undefined
            ? rows.findLastIndex((other, at) => at < position && other.depth === row.depth - 1)
            : rows.findIndex((other) => other.element_index === row.parent_index);
        position = parent;
        const candidate = rows[parent];
        if (candidate !== undefined && table.scrollRoles.has(candidate.role))
          return candidate.element_token === undefined ||
            candidate.frame === undefined ||
            own === undefined
            ? undefined
            : { token: candidate.element_token, frame: candidate.frame, own };
      }
      return undefined;
    };

    const directionTo = (own: CuaFrame, port: CuaFrame) => {
      const cy = own.y + own.h / 2;
      const cx = own.x + own.w / 2;
      if (cy < port.y) return "up";
      if (cy > port.y + port.h) return "down";
      return cx < port.x ? "left" : "right";
    };

    const outsideViewport = oniError("conflict", "Scrolling did not bring the element into view.", {
      reason: "NOT_ACTIONABLE",
      data: { why: "outside_viewport" },
    });

    const scrollIntoView = Effect.fn("DesktopDriver.scrollIntoView")(function* (
      expr: LocatorExpr,
      h: string,
    ) {
      let handle = h;
      let known = nodeOf(handle);
      for (let pass = 0; pass < SCROLL_PASSES; pass++) {
        if (known !== undefined && known.view.toUiNode(known.index).visible) return {};
        const ancestor = scrollAncestor(handle);
        if (ancestor === undefined) return yield* outsideViewport;
        yield* act(expr, "scroll", ancestor.token, {
          direction: directionTo(ancestor.own, ancestor.frame),
          amount: SCROLL_AMOUNT,
        });
        const found = yield* observeNow(expr);
        const node = found.total === 1 ? found.nodes[0] : undefined;
        if (node?.h === undefined)
          return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
        handle = node.h;
        known = nodeOf(handle);
      }
      if (known !== undefined && known.view.toUiNode(known.index).visible) return {};
      return yield* outsideViewport;
    });

    const textArg = (args: unknown, key: "text" | "key"): string | undefined => {
      if (typeof args === "string") return args;
      if (Array.isArray(args)) return textArg(args[0], key);
      if (isRecord(args) && typeof args[key] === "string") return args[key];
      return undefined;
    };

    /** The clicked row's state once the tree shows `wanted`, or as it reads once it settles. */
    const checkedAfterClick = Effect.fn("DesktopDriver.checkedAfterClick")(function* (
      expr: LocatorExpr,
      h: string,
      windowId: number | undefined,
      wanted: boolean,
    ) {
      const deadline = (yield* Clock.currentTimeMillis) + CHECK_SETTLE_MS;
      let found = yield* observeNow(expr);
      for (;;) {
        // The same row of the re-read, since a state filter in the locator may drop it.
        const sid = windowId === undefined ? undefined : latestSid.get(windowId);
        const row =
          sid === undefined ? undefined : nodeOf(`${sid}:${h.slice(h.lastIndexOf(":") + 1)}`);
        const checked =
          row === undefined ? found.nodes[0]?.checked : row.view.nodes[row.index]?.checked;
        const left = deadline - (yield* Clock.currentTimeMillis);
        if (checked === wanted || left <= 0) return checked;
        const next = yield* observeLoop(expr, { sinceRev: found.rev, waitMs: left });
        if (isUnchanged(next)) return checked;
        found = next;
      }
    });

    const optionValue = (args: unknown): string | TextMatch | undefined => {
      const first = Array.isArray(args) ? args[0] : args;
      if (typeof first === "string") return first;
      if (isRecord(first) && typeof first["s"] === "string") return { s: first["s"] };
      if (isRecord(first) && typeof first["re"] === "string")
        return {
          re: first["re"],
          flags: typeof first["flags"] === "string" ? first["flags"] : "",
        };
      return undefined;
    };

    const perform: UiDriver["perform"] = Effect.fn("DesktopDriver.perform")(
      function* (expr, h, action, args) {
        if (action === "hover")
          return yield* unsupported(
            "hover",
            "cua's move_cursor takes screenshot pixels and most background apps see no hover",
          );
        if (action === "setInputFiles")
          return yield* unsupported("setInputFiles", "a browser page takes files");
        if (h === undefined)
          return yield* oniError(
            "conflict",
            "The element is display-only, so nothing can act on it.",
            {
              reason: "NOT_ACTIONABLE",
              data: { why: "not_addressable" },
            },
          );
        switch (action) {
          case "click":
            yield* act(expr, "click", h, {});
            return {};
          case "dblclick":
            yield* act(expr, "double_click", h, {});
            return {};
          case "fill":
          case "pressSequentially": {
            const text = textArg(args, "text");
            if (text === undefined)
              return yield* oniError("invalid_arguments", `${action} needs the text to type.`);
            if (action === "fill") yield* fill(expr, h, text);
            else yield* act(expr, "type_text", h, { text });
            return {};
          }
          case "press": {
            const call = keyCall(platform, textArg(args, "key") ?? "");
            if (isOniError(call)) return yield* call;
            yield* act(expr, call.tool, h, call.args);
            return {};
          }
          case "check":
          case "uncheck": {
            const wanted = action === "check";
            const known = nodeOf(h);
            if (known !== undefined && known.view.nodes[known.index]?.checked === wanted) return {};
            const windowId = bySnapshot.get(sidOf(h))?.window.windowId;
            yield* act(expr, "click", h, {});
            if ((yield* checkedAfterClick(expr, h, windowId, wanted)) !== wanted)
              return yield* new NotToggled({ dispatched: "yes" });
            return {};
          }
          case "selectOption": {
            const value = optionValue(args);
            if (value === undefined)
              return yield* oniError(
                "invalid_arguments",
                "selectOption needs the option to choose.",
              );
            if (typeof value !== "string" && !("s" in value))
              return yield* unsupported(
                "selectOption with a regex",
                "cua matches an option's title or value as text",
              );
            yield* act(expr, "set_value", h, {
              value: typeof value === "string" ? value : value.s,
            });
            return {};
          }
          case "scrollIntoView":
          case "scrollUntilVisible":
            return yield* scrollIntoView(expr, h);
          default:
            return yield* unsupported(action);
        }
      },
    );

    const read: UiDriver["read"] = Effect.fn("DesktopDriver.read")(function* (h, what) {
      const known = nodeOf(h);
      if (known === undefined) return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
      const node = known.view.nodes[known.index];
      switch (what) {
        case "textContent":
        case "innerText":
          return known.view.text(known.index).full;
        case "inputValue":
          return node?.value ?? "";
        case "checked":
          return node?.checked ?? false;
        case "boundingBox": {
          const box = node?.box;
          return box === undefined ? null : { x: box[0], y: box[1], width: box[2], height: box[3] };
        }
      }
    });

    const screenshot: UiDriver["screenshot"] = Effect.fn("DesktopDriver.screenshot")(
      function* (shot) {
        if (shot.h !== undefined)
          return yield* unsupported("A node screenshot", "screenshot the window");
        const window = yield* mainWindow(ctx, root);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const slot = yield* media.allocateSlot(ctx, "png");
            const answer = yield* call("read", "get_window_state", {
              pid: window.pid,
              window_id: window.windowId,
              include_screenshot: true,
              include_accessibility_tree: false,
              screenshot_out_file: slot.path,
            });
            if (answer.failed)
              return yield* asConflict(cuaError("get_window_state", answer.result));
            return yield* media.ingestFile(slot);
          }),
        );
      },
    );

    return {
      observe,
      perform,
      read,
      screenshot,
      withSurfaceLane: (_root, effect) => lanes.withLane(ctx, "desktop-focus", effect),
      withWaitsLane: (effect) => lanes.withLane(ctx, "waits", effect),
    } satisfies UiDriver;
  };

  return DesktopDriver.of({ forApp, mainWindow });
});

export const layer = Layer.effect(DesktopDriver, make);
