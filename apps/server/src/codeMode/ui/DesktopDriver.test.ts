import { describe, expect, it } from "@effect/vitest";
import type { LocatorExpr, Step } from "@onicode/locator-engine/expression";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as CodeModeLanes from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import { type CuaCall, CuaSessions } from "./CuaSessions.ts";
import * as DesktopDriver from "./DesktopDriver.ts";

type Row = Readonly<Record<string, unknown>>;
type Respond = (call: CuaCall) => McpSchema.CallToolResult | undefined;

const ok = (structuredContent: Row) =>
  new McpSchema.CallToolResult({ content: [], structuredContent });
const failed = (structuredContent: Row) =>
  new McpSchema.CallToolResult({ content: [], structuredContent, isError: true });

const frame = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

/** Rows as cua 0.73.0 `tree_format: "elements"` returns them; tokens carry the snapshot id. */
const elements = (sid: string, rows: ReadonlyArray<Row>) =>
  rows.map((row) =>
    typeof row["element_index"] === "number"
      ? { ...row, element_token: `${sid}:${row["element_index"]}` }
      : row,
  );

/** A Finder-style default read: the window, plus the menu bar and a desktop icon at depth 0. */
const calculatorRows = (options: { readonly checked?: boolean; readonly farY?: number } = {}) => [
  {
    element_index: 0,
    depth: 0,
    role: "AXWindow",
    label: "Calculator",
    frame: frame(0, 0, 300, 400),
  },
  { element_index: 1, depth: 1, parent_index: 0, role: "AXGroup", frame: frame(0, 0, 300, 400) },
  {
    element_index: 2,
    depth: 2,
    parent_index: 1,
    role: "AXButton",
    label: "7",
    frame: frame(10, 200, 50, 50),
  },
  {
    element_index: 3,
    depth: 2,
    parent_index: 1,
    role: "AXButton",
    label: "8",
    frame: frame(70, 200, 50, 50),
  },
  {
    element_index: 4,
    depth: 2,
    parent_index: 1,
    role: "AXCheckBox",
    label: "Scientific",
    value: options.checked === true ? "1" : "0",
    frame: frame(130, 200, 50, 20),
  },
  {
    element_index: 5,
    depth: 2,
    parent_index: 1,
    role: "AXTextField",
    label: "Name",
    value: "x",
    frame: frame(190, 200, 100, 20),
  },
  {
    element_index: 6,
    depth: 2,
    parent_index: 1,
    role: "AXScrollArea",
    frame: frame(0, 260, 300, 100),
  },
  {
    element_index: 7,
    depth: 3,
    parent_index: 6,
    role: "AXButton",
    label: "Far",
    frame: frame(10, options.farY ?? 500, 50, 30),
  },
  { element_index: 20, depth: 0, role: "AXMenuBar", frame: frame(0, 0, 1440, 24) },
  {
    element_index: 21,
    depth: 1,
    parent_index: 20,
    role: "AXMenuBarItem",
    label: "File",
    frame: frame(40, 0, 40, 24),
  },
  {
    element_index: 30,
    depth: 0,
    role: "AXImage",
    label: "Macintosh HD",
    frame: frame(1300, 60, 64, 64),
  },
];

const DISPLAY = { role: "AXStaticText", depth: 2, label: "56", frame: frame(10, 10, 280, 40) };

const windowState = (sid: string, rows: ReadonlyArray<Row>, extra: Row = {}) =>
  ok({
    snapshot_id: sid,
    ui_tree_revision: 7,
    truncated: false,
    elements: elements(sid, rows),
    observations: [DISPLAY],
    ...extra,
  });

const MAIN = {
  window_id: 11,
  pid: 100,
  title: "Calculator",
  layer: 0,
  z_index: 5,
  bounds: { x: 0, y: 0, width: 300, height: 400 },
};
const OTHER = {
  window_id: 12,
  pid: 100,
  title: "Tape",
  layer: 0,
  z_index: 2,
  bounds: { x: 400, y: 0, width: 200, height: 200 },
};
const PANEL = {
  window_id: 99,
  pid: 555,
  title: "Save",
  layer: 8,
  z_index: 9,
  bounds: { x: 20, y: 20, width: 200, height: 200 },
};
const INDICATOR = {
  window_id: 13,
  pid: 100,
  kind: "window_sharing_indicator",
  layer: 0,
  z_index: 50,
  bounds: MAIN.bounds,
};

interface Fake {
  respond: Respond;
  readonly calls: Array<CuaCall>;
  /** Snapshot ids handed out so far. */
  sid: number;
}

const nextSid = (fake: Fake) => `s${(++fake.sid).toString(16).padStart(8, "0")}`;

const defaultRespond =
  (fake: Fake): Respond =>
  (call) => {
    if (call.tool === "list_windows")
      return ok({
        windows:
          call.args["app"] !== undefined || call.args["pid"] !== undefined
            ? [MAIN, OTHER, INDICATOR]
            : [MAIN, OTHER, PANEL],
      });
    if (call.tool === "get_window_state") return windowState(nextSid(fake), calculatorRows());
    return ok({ effect: "confirmed" });
  };

const makeFake = (respond?: (fake: Fake) => Respond): Fake => {
  const fake: Fake = { calls: [], sid: 0, respond: () => undefined };
  const custom = respond?.(fake);
  const fallback = defaultRespond(fake);
  fake.respond = (call) => custom?.(call) ?? fallback(call);
  return fake;
};

const layer = (fake: Fake, platform: NodeJS.Platform = "darwin") =>
  DesktopDriver.layer.pipe(
    Layer.provide(
      Layer.succeed(CuaSessions, {
        call: (input) =>
          Effect.sync(() => {
            fake.calls.push(input);
            return fake.respond(input) ?? ok({});
          }),
        close: () => Effect.void,
      }),
    ),
    Layer.provide(CodeModeLanes.layer),
    Layer.provide(
      Layer.mock(CodeModeMedia)({
        attachedPath: () => "/unused",
        allocateSlot: (ctx) =>
          Effect.succeed({
            slotId: "img-1",
            threadId: ctx.threadId,
            execId: ctx.execId,
            path: "/tmp/slot/img-1.png",
            mimeType: "image/png",
          }),
        ingestFile: (slot) =>
          Effect.succeed({
            id: slot.slotId,
            mimeType: "image/png",
            width: 1,
            height: 1,
            bytes: 3,
            sha256: "x",
          }),
      }),
    ),
    Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
  );

type Root = DesktopDriver.AppRoot;
const APP: Root = { kind: "app", threadId: testThreadId, app: "Calculator" };

const driverFor = (root: Root = APP) =>
  Effect.gen(function* () {
    const service = yield* DesktopDriver.DesktopDriver;
    return service.forApp(testExecContext("1"), root);
  });

const expr = (root: Root, ...steps: ReadonlyArray<Step<LocatorExpr>>): LocatorExpr => ({
  surface: "desktop",
  root,
  steps,
});
const button = (name: string, root: Root = APP) =>
  expr(root, { k: "role", role: "button", name: { s: name } });
const text = (s: string, root: Root = APP) => expr(root, { k: "text", m: { s } });

const observeFull = (target: LocatorExpr, root: Root = APP) =>
  Effect.gen(function* () {
    const driver = yield* driverFor(root);
    const observation = yield* driver.observe(target, { waitMs: 0 });
    if ("unchanged" in observation) throw new Error("unexpected unchanged");
    return { driver, observation, h: observation.nodes[0]?.h ?? "" };
  });

const reads = (fake: Fake) => fake.calls.filter((call) => call.tool === "get_window_state");
const writes = (fake: Fake) => fake.calls.filter((call) => call.access === "write");

describe("DesktopDriver", () => {
  it.effect(
    "reads the window subtree, hangs observations by frame, and leaves the menu bar and desktop out",
    () => {
      const fake = makeFake();
      return Effect.gen(function* () {
        const { observation } = yield* observeFull(text("56"));
        expect(observation).toMatchObject({ total: 1, nodes: [{ text: "56" }] });
        expect(observation.nodes[0]?.h).toBeUndefined();
        expect(reads(fake)[0]?.args).toEqual({
          pid: 100,
          window_id: 11,
          tree_format: "elements",
          include_screenshot: false,
          max_elements: 1000,
          query: "56",
        });
        expect(
          (yield* observeFull(expr(APP, { k: "role", role: "menuitem" }))).observation.total,
        ).toBe(0);
        expect((yield* observeFull(expr(APP, { k: "role", role: "img" }))).observation.total).toBe(
          0,
        );
        const menuBar: Root = { ...APP, menuBar: true };
        const inMenu = yield* observeFull(expr(menuBar, { k: "role", role: "menuitem" }), menuBar);
        expect(inMenu.observation).toMatchObject({ total: 1, nodes: [{ name: "File" }] });
        expect((yield* observeFull(button("7", menuBar), menuBar)).observation.total).toBe(0);
      }).pipe(Effect.provide(layer(fake)));
    },
  );

  it.effect("picks the frontmost window, skips the sharing indicator, and narrows by title", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      yield* observeFull(button("7"));
      expect(reads(fake)[0]?.args["window_id"]).toBe(11);
      const tape: Root = { ...APP, window: { s: "tape" } };
      yield* observeFull(button("7", tape), tape);
      expect(reads(fake).at(-1)?.args["window_id"]).toBe(12);
      const driver = yield* driverFor({ ...APP, window: { re: "^(Calc|Tape)", flags: "" } });
      const ambiguous = yield* driver.observe(button("7"), { waitMs: 0 }).pipe(Effect.flip);
      expect(ambiguous).toMatchObject({ code: "conflict", reason: "LOCATOR_AMBIGUOUS" });
      const none = yield* (yield* driverFor({ ...APP, window: { s: "Nope" } }))
        .observe(button("7"), { waitMs: 0 })
        .pipe(Effect.flip);
      expect(none).toMatchObject({ code: "not_found", reason: "window_not_found" });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect("fails app_not_running when the app has no window", () => {
    const fake = makeFake(
      () => (call) => (call.tool === "list_windows" ? ok({ windows: [] }) : undefined),
    );
    return Effect.gen(function* () {
      const error = yield* (yield* driverFor())
        .observe(button("7"), { waitMs: 0 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ code: "not_found", reason: "app_not_running" });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect("finds a modal panel another pid owns and reads it under owner_pid", () => {
    const fake = makeFake((self) => (call) => {
      if (call.tool !== "get_window_state" || call.args["window_id"] !== 99) return undefined;
      if (call.args["pid"] === 555)
        return failed({ code: "window_owner_pid_mismatch", owner_pid: 556 });
      return windowState(nextSid(self), [
        {
          element_index: 0,
          depth: 0,
          role: "AXWindow",
          subrole: "AXDialog",
          frame: frame(20, 20, 200, 200),
        },
        {
          element_index: 1,
          depth: 1,
          parent_index: 0,
          role: "AXButton",
          label: "Save",
          frame: frame(30, 30, 50, 20),
        },
      ]);
    });
    const modal: Root = { ...APP, modal: true };
    return Effect.gen(function* () {
      const { observation } = yield* observeFull(button("Save", modal), modal);
      expect(observation.total).toBe(1);
      const lists = fake.calls
        .filter((call) => call.tool === "list_windows")
        .map((call) => call.args);
      expect(lists).toEqual([
        { app: "Calculator", on_screen_only: true },
        { on_screen_only: true },
      ]);
      expect(reads(fake).map((call) => call.args["pid"])).toEqual([555, 556]);
      expect((yield* observeFull(button("7", modal), modal)).observation.total).toBe(0);
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect(
    "re-reads a truncated tree at 5000 and marks it when still truncated, so a negative never passes",
    () => {
      const fake = makeFake(
        (self) => (call) =>
          call.tool === "get_window_state"
            ? windowState(nextSid(self), calculatorRows(), { truncated: true })
            : undefined,
      );
      return Effect.gen(function* () {
        const { driver, observation } = yield* observeFull(button("Missing"));
        expect(observation).toMatchObject({ total: 0, truncated: true });
        expect(reads(fake).map((call) => call.args["max_elements"])).toEqual([1000, 5000]);
        const engine = yield* LocatorEngine.LocatorEngine;
        const fiber = yield* engine
          .expect(driver, button("Missing"), { kind: "toBeHidden" }, { timeoutMs: 1000 })
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        const error = yield* Fiber.join(fiber);
        expect(error).toMatchObject({
          reason: "ASSERTION_FAILED",
          data: { actual: "tree truncated" },
        });
      }).pipe(Effect.provide(Layer.merge(layer(fake), LocatorEngine.layer)));
    },
  );

  it.effect.each(["ax_tree_empty", "ax_app_launching"])(
    "gives a degraded %s read no nodes, so toBeHidden never passes",
    (code) => {
      const fake = makeFake(
        (self) => (call) =>
          call.tool === "get_window_state"
            ? windowState(nextSid(self), [], {
                degraded: true,
                degraded_reason: `${code}: no tree`,
              })
            : undefined,
      );
      return Effect.gen(function* () {
        const { driver, observation } = yield* observeFull(button("7"));
        expect(observation).toMatchObject({ total: 0, nodes: [], degraded: code });
        const engine = yield* LocatorEngine.LocatorEngine;
        const fiber = yield* engine
          .expect(driver, button("7"), { kind: "toBeHidden" }, { timeoutMs: 1000 })
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        const error = yield* Fiber.join(fiber);
        expect(error).toMatchObject({
          reason: "ASSERTION_FAILED",
          data: { actual: `degraded: ${code}` },
        });
      }).pipe(Effect.provide(Layer.merge(layer(fake), LocatorEngine.layer)));
    },
  );

  it.effect("fails screen_locked at once", () => {
    const fake = makeFake(
      (self) => (call) =>
        call.tool === "get_window_state"
          ? windowState(nextSid(self), [], {
              degraded: true,
              degraded_reason:
                "screen_locked: window_id 1 has no accessibility tree because the screen is locked",
            })
          : undefined,
    );
    return Effect.gen(function* () {
      const error = yield* (yield* driverFor())
        .observe(button("7"), { waitMs: 5000 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ code: "unavailable", reason: "screen_locked" });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect(
    "rebinds tokens on no_change without a full read, and fully re-reads on any other status",
    () => {
      let status = "no_change";
      const fake = makeFake((self) => (call) => {
        if (call.tool !== "get_window_state" || call.args["since"] === undefined) return undefined;
        return ok({
          snapshot_id: nextSid(self),
          since_status: status,
          ui_tree_revision: 7,
          elements: [],
        });
      });
      return Effect.gen(function* () {
        const first = yield* observeFull(button("7"));
        expect(first.h).toBe("s00000001:2");
        const again = yield* first.driver.observe(button("7"), { waitMs: 0 });
        expect(again).toMatchObject({ total: 1, nodes: [{ h: "s00000002:2" }] });
        expect(reads(fake).map((call) => call.args["since"])).toEqual([undefined, "latest"]);
        yield* first.driver.perform(button("7"), "s00000002:2", "click", undefined);
        expect(writes(fake)[0]?.args["element_token"]).toBe("s00000002:2");
        status = "diff";
        const third = yield* first.driver.observe(button("7"), { waitMs: 0 });
        expect(third).toMatchObject({ total: 1, nodes: [{ h: "s00000004:2" }] });
        expect(reads(fake).map((call) => call.args["since"])).toEqual([
          undefined,
          "latest",
          "latest",
          undefined,
        ]);
      }).pipe(Effect.provide(layer(fake)));
    },
  );

  it.effect("paces polls at 100, 250 and 500 ms, then answers unchanged at the deadline", () => {
    const fake = makeFake(
      (self) => (call) =>
        call.tool === "get_window_state" && call.args["since"] !== undefined
          ? ok({ snapshot_id: nextSid(self), since_status: "no_change", elements: [] })
          : undefined,
    );
    return Effect.gen(function* () {
      const { driver, observation } = yield* observeFull(button("7"));
      const before = reads(fake).length;
      const fiber = yield* driver
        .observe(button("7"), { sinceRev: observation.rev, waitMs: 1000 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("99 millis");
      expect(reads(fake).length - before).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(reads(fake).length - before).toBe(2);
      yield* TestClock.adjust("250 millis");
      expect(reads(fake).length - before).toBe(3);
      yield* TestClock.adjust("500 millis");
      expect(reads(fake).length - before).toBe(4);
      yield* TestClock.adjust("150 millis");
      expect(yield* Fiber.join(fiber)).toEqual({ rev: observation.rev, unchanged: true });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect.each([
    [button("7"), "7"],
    [text("56"), "56"],
    [expr(APP, { k: "label", m: { s: "Name" } }), "Name"],
    [expr(APP, { k: "role", role: "button", name: { s: "7" }, exact: true }), undefined],
    [expr(APP, { k: "role", role: "button", name: { re: "7", flags: "" } }), undefined],
    [expr(APP, { k: "text", m: { s: "a|b" } }), undefined],
    [expr(APP, { k: "role", role: "button" }), undefined],
    [expr(APP, { k: "role", role: "group" }, { k: "text", m: { s: "7" } }), undefined],
  ] as const)("pushes %j down as query %s", ([target, query]) => {
    const fake = makeFake();
    return Effect.gen(function* () {
      yield* observeFull(target);
      expect(reads(fake)[0]?.args["query"]).toBe(query);
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect.each([
    ["darwin", { post_action_wait: "none" }],
    ["linux", {}],
    ["win32", {}],
  ] as const)("on %s, element actions carry the token and revision", ([platform, extra]) => {
    const [windowRole, buttonRole] =
      platform === "darwin"
        ? ["AXWindow", "AXButton"]
        : platform === "linux"
          ? ["frame", "push button"]
          : ["Window", "Button"];
    const fake = makeFake(
      (self) => (call) =>
        call.tool === "get_window_state"
          ? windowState(nextSid(self), [
              { element_index: 0, depth: 0, role: windowRole, frame: frame(0, 0, 300, 400) },
              {
                element_index: 1,
                depth: 1,
                parent_index: 0,
                role: buttonRole,
                label: "7",
                frame: frame(10, 10, 50, 50),
              },
            ])
          : undefined,
    );
    return Effect.gen(function* () {
      const { driver, h } = yield* observeFull(button("7"));
      yield* driver.perform(button("7"), h, "click", undefined);
      expect(writes(fake)[0]).toMatchObject({ tool: "click" });
      expect(writes(fake)[0]?.args).toEqual({ element_token: h, ui_tree_revision: 7, ...extra });
    }).pipe(Effect.provide(layer(fake, platform)));
  });

  it.effect("maps press keys to press_key or a hotkey chord", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      const { driver, h } = yield* observeFull(button("7"));
      yield* driver.perform(button("7"), h, "press", "Enter");
      yield* driver.perform(button("7"), h, "press", "Meta+S");
      expect(
        writes(fake).map((call) => [call.tool, call.args["key"] ?? call.args["keys"]]),
      ).toEqual([
        ["press_key", "return"],
        ["hotkey", ["cmd", "s"]],
      ]);
      const error = yield* driver.perform(button("7"), h, "press", "Delete").pipe(Effect.flip);
      expect(error).toMatchObject({ code: "invalid_arguments", reason: "unsupported_action" });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect.each([
    ["a success with committed: not_committed", ok({ committed: "not_committed" }), true],
    ["an isError write_not_applied", failed({ code: "write_not_applied" }), true],
    ["an unproven success", ok({ committed: "unproven" }), false],
  ] as const)(
    "fill after %s falls back to click, select-all and type: %s",
    ([, answer, fallsBack]) => {
      const fake = makeFake(() => (call) => (call.tool === "set_value" ? answer : undefined));
      return Effect.gen(function* () {
        const { driver, h } = yield* observeFull(expr(APP, { k: "label", m: { s: "Name" } }));
        yield* driver.perform(expr(APP, { k: "label", m: { s: "Name" } }), h, "fill", "Bob");
        expect(writes(fake).map((call) => call.tool)).toEqual(
          fallsBack ? ["set_value", "click", "hotkey", "type_text"] : ["set_value"],
        );
        if (fallsBack) {
          expect(writes(fake)[2]?.args["keys"]).toEqual(["cmd", "a"]);
          expect(writes(fake)[3]?.args["text"]).toBe("Bob");
        }
      }).pipe(Effect.provide(layer(fake)));
    },
  );

  it.effect(
    "fill's fallback keys a fresh token after the click, and a failure past it never retries",
    () => {
      let clicked = false;
      let refuseTyping = false;
      const fake = makeFake((self) => (call) => {
        if (call.tool === "set_value") return ok({ committed: "not_committed" });
        if (call.tool === "click") clicked = true;
        if (call.tool === "get_window_state" && clicked)
          return windowState(nextSid(self), calculatorRows(), { ui_tree_revision: 8 });
        const stale = call.args["ui_tree_revision"] === 7 && clicked;
        if ((call.tool === "hotkey" && stale) || (call.tool === "type_text" && refuseTyping))
          return failed({ code: "stale_revision" });
        return undefined;
      });
      const name = expr(APP, { k: "label", m: { s: "Name" } });
      return Effect.gen(function* () {
        const { driver, h } = yield* observeFull(name);
        yield* driver.perform(name, h, "fill", "Bob");
        const [, click, hotkey, typed] = writes(fake);
        expect(click?.args).toMatchObject({ element_token: h, ui_tree_revision: 7 });
        expect(hotkey?.args).toMatchObject({ ui_tree_revision: 8 });
        expect(hotkey?.args["element_token"]).not.toBe(h);
        expect(typed?.args).toMatchObject({ ui_tree_revision: 8, text: "Bob" });

        clicked = false;
        refuseTyping = true;
        const again = yield* observeFull(name);
        const error = yield* again.driver.perform(name, again.h, "fill", "Bob").pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "upstream_error",
          data: { driverCode: "stale_revision", dispatched: "unknown" },
        });
      }).pipe(Effect.provide(layer(fake)));
    },
  );

  it.effect("refuses hover, setInputFiles, a regex selectOption and display-only nodes", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      const { driver, h } = yield* observeFull(button("7"));
      for (const [action, args] of [
        ["hover", undefined],
        ["setInputFiles", ["/tmp/a"]],
        ["selectOption", { re: "Sci.*", flags: "" }],
      ] as const)
        expect(yield* driver.perform(button("7"), h, action, args).pipe(Effect.flip)).toMatchObject(
          {
            code: "invalid_arguments",
            reason: "unsupported_action",
          },
        );
      yield* driver.perform(button("7"), h, "selectOption", { s: "Scientific" });
      expect(writes(fake).map((call) => [call.tool, call.args["value"]])).toEqual([
        ["set_value", "Scientific"],
      ]);
      expect(
        yield* driver.perform(text("56"), undefined, "click", undefined).pipe(Effect.flip),
      ).toMatchObject({
        code: "conflict",
        reason: "NOT_ACTIONABLE",
        data: { why: "not_addressable" },
      });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect.each([
    ["stale_element_token", { _tag: "Refusal", code: "NODE_STALE" }],
    ["stale_revision", { _tag: "Refusal", code: "NODE_STALE" }],
    ["stale_bare_row", { _tag: "Refusal", code: "NODE_STALE" }],
    ["target_occluded", { _tag: "Refusal", code: "COVERED" }],
    ["element_disabled", { _tag: "Refusal", code: "DISABLED" }],
    ["window_id_not_found", { code: "not_found", reason: "window_not_found" }],
    ["window_target_not_found", { code: "not_found", reason: "window_not_found" }],
    ["permission_required", { code: "permission_denied", reason: "host_authorization" }],
    ["automation_consent_required", { code: "permission_denied", reason: "host_authorization" }],
    ["select_menu_would_raise_window", { code: "permission_denied", reason: "host_authorization" }],
    ["screen_capture_consent_denied", { code: "permission_denied", reason: "host_authorization" }],
    ["background_unavailable", { code: "unavailable" }],
    ["delivery_failed", { code: "unavailable" }],
    ["invalid_element_token", { code: "invalid_arguments" }],
    [
      "target_focus_unconfirmed",
      { code: "upstream_error", data: { driverCode: "target_focus_unconfirmed" } },
    ],
  ] as const)("maps cua's %s", ([code, expected]) => {
    const fake = makeFake(() => (call) => (call.tool === "click" ? failed({ code }) : undefined));
    return Effect.gen(function* () {
      const { driver, h } = yield* observeFull(button("7"));
      expect(
        yield* driver.perform(button("7"), h, "click", undefined).pipe(Effect.flip),
      ).toMatchObject(expected);
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect(
    "checks with a readback of the same row once the tree settles, failing NotToggled when it did not flip",
    () => {
      let flips = true;
      let checked = false;
      // Reads after a click that still show the old state, as a slow AX update does.
      let lag = 0;
      let stale = 0;
      const fake = makeFake((self) => (call) => {
        if (call.tool === "click" && flips) {
          checked = !checked;
          stale = lag;
        }
        if (call.tool !== "get_window_state") return undefined;
        const shown = stale > 0 ? !checked : checked;
        stale = Math.max(0, stale - 1);
        return windowState(nextSid(self), calculatorRows({ checked: shown }));
      });
      const unchecked = expr(APP, {
        k: "role",
        role: "checkbox",
        name: { s: "Scientific" },
        checked: false,
      });
      return Effect.gen(function* () {
        const first = yield* observeFull(unchecked);
        yield* first.driver.perform(unchecked, first.h, "check", undefined);
        expect(checked).toBe(true);
        const box = expr(APP, { k: "role", role: "checkbox" });
        const second = yield* observeFull(box);
        yield* second.driver.perform(box, second.h, "check", undefined);
        expect(writes(fake)).toHaveLength(1);
        lag = 2;
        const lagging = yield* second.driver
          .perform(box, second.h, "uncheck", undefined)
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(100);
        expect(yield* Fiber.join(lagging)).toEqual({});
        expect(checked).toBe(false);
        flips = false;
        const third = yield* observeFull(box);
        const failing = yield* third.driver
          .perform(box, third.h, "check", undefined)
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust(DesktopDriver.CHECK_SETTLE_MS);
        expect(yield* Fiber.join(failing)).toMatchObject({ _tag: "NotToggled", dispatched: "yes" });
        expect(writes(fake)).toHaveLength(3);
      }).pipe(Effect.provide(layer(fake)));
    },
  );

  it.effect("scrolls the nearest scroll ancestor until the element's clipped frame shows", () => {
    let farY = 500;
    const fake = makeFake((self) => (call) => {
      if (call.tool === "scroll") farY -= 100;
      return call.tool === "get_window_state"
        ? windowState(nextSid(self), calculatorRows({ farY }))
        : undefined;
    });
    return Effect.gen(function* () {
      const { driver, observation, h } = yield* observeFull(button("Far"));
      expect(observation.nodes[0]?.visible).toBe(false);
      yield* driver.perform(button("Far"), h, "scrollIntoView", undefined);
      const scrolls = writes(fake);
      expect(scrolls.map((call) => [call.tool, call.args["direction"]])).toEqual([
        ["scroll", "down"],
        ["scroll", "down"],
      ]);
      expect(scrolls[0]?.args["element_token"]).toBe("s00000001:6");
      expect(farY).toBe(300);
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect("takes window screenshots into its own slot and refuses node screenshots", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      const { driver, h } = yield* observeFull(button("7"));
      const image = yield* driver.screenshot({ root: APP });
      expect(image).toMatchObject({ id: "img-1" });
      expect(reads(fake).at(-1)?.args).toEqual({
        pid: 100,
        window_id: 11,
        include_screenshot: true,
        include_accessibility_tree: false,
        screenshot_out_file: "/tmp/slot/img-1.png",
      });
      expect(yield* driver.screenshot({ root: APP, h }).pipe(Effect.flip)).toMatchObject({
        reason: "unsupported_action",
        hint: "screenshot the window",
      });
    }).pipe(Effect.provide(layer(fake)));
  });

  it.effect(
    "perform takes no lane, so a click through act, which holds desktop-focus, completes",
    () => {
      const fake = makeFake();
      return Effect.gen(function* () {
        const driver = yield* driverFor();
        const engine = yield* LocatorEngine.LocatorEngine;
        yield* engine.act(driver, button("7"), "click", undefined, { timeoutMs: 1000 });
        expect(writes(fake).map((call) => call.tool)).toEqual(["click"]);
      }).pipe(Effect.provide(Layer.merge(layer(fake), LocatorEngine.layer)));
    },
  );
});
