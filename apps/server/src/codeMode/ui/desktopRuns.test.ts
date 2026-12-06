import { oniError, type OniError } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { testExecContext } from "../codeModeTestkit.ts";
import * as HubExecControl from "../HubExecControl.ts";
import { HubPolicy } from "../HubPolicy.ts";
import { type CuaCall, CuaSessions } from "./CuaSessions.ts";
import * as DesktopDriver from "./DesktopDriver.ts";
import * as DesktopRuns from "./desktopRuns.ts";
import * as UiRootPins from "./UiRootPins.ts";

type Row = Readonly<Record<string, unknown>>;

const ok = (structuredContent: Row, content: McpSchema.CallToolResult["content"] = []) =>
  new McpSchema.CallToolResult({ content, structuredContent });
const failed = (structuredContent: Row) =>
  new McpSchema.CallToolResult({ content: [], structuredContent, isError: true });

const MAIN = {
  window_id: 11,
  pid: 100,
  title: "Calculator",
  layer: 0,
  z_index: 5,
  bounds: { x: 0, y: 0, width: 300, height: 400 },
};
const INDICATOR = { window_id: 13, pid: 100, kind: "window_sharing_indicator", layer: 0 };

interface Harness {
  readonly calls: Array<CuaCall>;
  readonly lanes: Array<string>;
  respond: (call: CuaCall) => McpSchema.CallToolResult | undefined;
}

const defaultRespond = (call: CuaCall) => {
  if (call.tool === "list_windows") return ok({ windows: [MAIN, INDICATOR], hint: "nudge" });
  if (call.tool === "list_apps")
    return ok({
      apps: [
        { name: "Calculator", bundle_id: "com.apple.calculator", running: true, pid: 100 },
        { name: "TextEdit", bundle_id: "com.apple.TextEdit", running: false, pid: 0 },
      ],
    });
  return ok({ effect: "confirmed" });
};

const withRuns = <A, E>(
  body: (input: { readonly runs: OpRuns; readonly harness: Harness }) => Effect.Effect<A, E>,
  platform: NodeJS.Platform = "darwin",
) => {
  const harness: Harness = { calls: [], lanes: [], respond: () => undefined };
  const cua = Layer.succeed(CuaSessions, {
    call: (input) =>
      Effect.sync(() => {
        harness.calls.push(input);
        return harness.respond(input) ?? defaultRespond(input);
      }),
    close: () => Effect.void,
  });
  const lanes = Layer.succeed(CodeModeLanes, {
    withLane: (_ctx, key, effect) =>
      Effect.sync(() => harness.lanes.push(key)).pipe(Effect.andThen(effect)),
  });
  const media = Layer.mock(CodeModeMedia)({
    attachedPath: () => "/unused",
    ingestBytes: (_ctx, bytes, mimeType) =>
      Effect.succeed({
        id: "img-1",
        mimeType,
        width: 1,
        height: 1,
        bytes: bytes.length,
        sha256: "x",
      }),
  });
  const policy = Layer.mock(HubPolicy)({
    confineRead: (_ctx, path) =>
      path.startsWith("/workspace/")
        ? Effect.succeed(`/real${path}`)
        : Effect.fail(oniError("permission_denied", `${path} is outside the roots.`)),
  });
  const platformLayer = Layer.succeed(HostProcess.Platform, platform);
  const layer = Layer.mergeAll(
    LocatorEngine.layer,
    UiRootPins.layer.pipe(
      Layer.provide(Layer.mock(HubExecControl.HubExecControl)({ events: Stream.never })),
    ),
    lanes,
    media,
    policy,
    cua,
    platformLayer,
    DesktopDriver.layer.pipe(
      Layer.provide(cua),
      Layer.provide(lanes),
      Layer.provide(media),
      Layer.provide(platformLayer),
    ),
  );
  return Effect.gen(function* () {
    const runs = yield* DesktopRuns.makeRuns;
    return yield* body({ runs, harness });
  }).pipe(Effect.provide(layer), Effect.scoped);
};

const APP = { kind: "app", app: "Calculator" } as const;
const run = (runs: OpRuns, op: string, args: unknown) => runs[op]!(testExecContext("1"), args);

const failure = <A>(exit: Exit.Exit<A, OniError>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail");
  if (reason?._tag !== "Fail") throw new Error("expected a typed failure");
  return reason.error;
};

const writes = (harness: Harness) =>
  harness.calls.filter((call) => call.access === "write").map((call) => [call.tool, call.args]);

describe("desktopRuns", () => {
  it.effect("launch, press, menu and tool writes hold desktop-focus; reads take no lane", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        const cases = [
          ["computer.app.launch", { root: APP, args: [] }, true],
          ["computer.app.press", { root: APP, args: ["Enter"] }, true],
          ["computer.app.menu", { root: APP, args: [["View", "Basic"]] }, true],
          ["computer.tools.click", { pid: 100, window_id: 11, x: 1, y: 2 }, true],
          ["computer.tools.list_windows", { app: "Calculator" }, false],
          ["computer.app.isRunning", { root: APP, args: [] }, false],
          ["computer.window.title", { root: APP, args: [] }, false],
        ] as const;
        for (const [op, args, focused] of cases) {
          harness.lanes.length = 0;
          yield* run(runs, op, args);
          expect(harness.lanes, op).toEqual(focused ? ["desktop-focus"] : []);
        }
      }),
    ),
  );

  it.effect("app calls carry no element token, revision or post-action wait but press's", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "computer.app.launch", { root: APP, args: [] });
        yield* run(runs, "computer.app.launch", {
          root: { kind: "app", app: "com.apple.TextEdit" },
          args: [],
        });
        yield* run(runs, "computer.app.menu", { root: APP, args: [["View", "Basic"]] });
        yield* run(runs, "computer.app.press", { root: APP, args: ["Meta+S"] });
        expect(writes(harness)).toEqual([
          ["launch_app", { name: "Calculator" }],
          ["launch_app", { bundle_id: "com.apple.TextEdit" }],
          ["invoke_menu", { pid: 100, window_id: 11, path: ["View", "Basic"] }],
          ["hotkey", { pid: 100, window_id: 11, keys: ["cmd", "s"], post_action_wait: "none" }],
        ]);
      }),
    ),
  );

  it.effect("press leaves out post_action_wait off macOS, which refuses it", () =>
    withRuns(
      ({ runs, harness }) =>
        Effect.gen(function* () {
          yield* run(runs, "computer.app.press", { root: APP, args: ["Control+S"] });
          yield* run(runs, "computer.app.press", { root: APP, args: ["Enter"] });
          expect(writes(harness)).toEqual([
            ["hotkey", { pid: 100, window_id: 11, keys: ["ctrl", "s"] }],
            ["press_key", { pid: 100, window_id: 11, key: "return" }],
          ]);
        }),
      "linux",
    ),
  );

  it.effect(
    "isRunning matches a running app by name or bundle id; title is the main window's",
    () =>
      withRuns(({ runs }) =>
        Effect.gen(function* () {
          const running = (app: string) =>
            run(runs, "computer.app.isRunning", { root: { kind: "app", app }, args: [] });
          expect(yield* running("calculator")).toBe(true);
          expect(yield* running("com.apple.calculator")).toBe(true);
          expect(yield* running("TextEdit")).toBe(false);
          expect(yield* run(runs, "computer.window.title", { root: APP, args: [] })).toBe(
            "Calculator",
          );
        }),
      ),
  );

  it.effect.each([
    ["at the top level", "get_window_state", { pid: 1, window_id: 2, screenshot_out_file: "/x" }],
    ["in a batch's observe", "run_steps", { steps: [], observe: { screenshot_out_file: "/x" } }],
    ["in a shorthand step", "run_steps", { steps: [{ click: { debug_image_out: "/x" } }] }],
    ["by a hidden step tool", "run_steps", { steps: [{ tool: "run_script", args: {} }] }],
    ["by a screenshot step", "run_steps", { steps: [{ click: {} }, { screenshot: {} }] }],
    ["by a step's own session", "run_steps", { steps: [{ click: { session: "other" } }] }],
    ["by a permission prompt", "check_permissions", { prompt: true }],
  ] as const)("refuses a host file or an unoffered step %s before any call", ([, tool, args]) =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        const error = failure(yield* run(runs, `computer.tools.${tool}`, args).pipe(Effect.exit));
        expect([error.code, error.reason]).toEqual(["invalid_arguments", "unsupported_argument"]);
        expect(harness.calls).toEqual([]);
      }),
    ),
  );

  it.effect(
    "a wait-only batch step passes; clipboard files go through HubPolicy; permission checks never prompt",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          yield* run(runs, "computer.tools.check_permissions", {});
          yield* run(runs, "computer.tools.check_permissions", { prompt: false });
          expect(
            harness.calls
              .filter((call) => call.tool === "check_permissions")
              .map((call) => call.args),
          ).toEqual([{ prompt: false }, { prompt: false }]);
          yield* run(runs, "computer.tools.run_steps", {
            steps: [{ wait_for: { role: "button" } }],
          });
          yield* run(runs, "computer.tools.clipboard_write", { file_path: "/workspace/a.txt" });
          const outside = failure(
            yield* run(runs, "computer.tools.clipboard_write", { image_path: "/etc/a.png" }).pipe(
              Effect.exit,
            ),
          );
          expect(outside.code).toBe("permission_denied");
          expect(writes(harness)).toEqual([
            ["run_steps", { steps: [{ wait_for: { role: "button" } }] }],
            ["clipboard_write", { file_path: "/real/workspace/a.txt" }],
          ]);
        }),
      ),
  );

  it.effect("tool results drop sharing indicators and hints, and images become references", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        expect(yield* run(runs, "computer.tools.list_windows", {})).toEqual({ windows: [MAIN] });
        harness.respond = (call) =>
          call.tool === "zoom"
            ? ok({ width: 2 }, [
                { type: "image", data: new Uint8Array([1, 2]), mimeType: "image/png" },
              ])
            : undefined;
        expect(yield* run(runs, "computer.tools.zoom", { pid: 1, window_id: 2 })).toEqual({
          width: 2,
          images: [
            { id: "img-1", mimeType: "image/png", width: 1, height: 1, bytes: 2, sha256: "x" },
          ],
        });
      }),
    ),
  );

  it.effect(
    "a tool error maps by the cua table, and a refusal is a conflict on the long tail",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          harness.respond = (call) =>
            call.tool === "click"
              ? failed({ code: "stale_element_token", effect: "refused" })
              : call.tool === "zoom"
                ? failed({ code: "window_id_not_found" })
                : undefined;
          const stale = failure(
            yield* run(runs, "computer.tools.click", { element_token: "s1:2" }).pipe(Effect.exit),
          );
          expect([stale.code, stale.reason]).toEqual(["conflict", "NODE_STALE"]);
          const gone = failure(
            yield* run(runs, "computer.tools.zoom", { window_id: 9 }).pipe(Effect.exit),
          );
          expect([gone.code, gone.reason]).toEqual(["not_found", "window_not_found"]);
        }),
      ),
  );
});
