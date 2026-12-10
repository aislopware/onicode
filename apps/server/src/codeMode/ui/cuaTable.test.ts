import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CUA_TABLE_VERSION as SCRIPT_VERSION, renderCuaTable } from "../../../scripts/cua-table.ts";
import pinnedTools from "../../tools/pinnedTools.json" with { type: "json" };
import {
  CUA_OSES,
  RUN_STEPS_INPUT_SCHEMA,
  checkRunSteps,
  computeCuaTable,
  cuaToolClass,
  cuaToolsTypings,
  findRefusedKey,
  withoutHints,
  withoutSharingIndicators,
  type CuaOs,
  type CuaToolSpec,
} from "./cuaTable.ts";
import { CUA_TABLE, CUA_TABLE_VERSION } from "./cuaTable.generated.ts";

const ToolSpecs = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        input_schema: Schema.Unknown,
      }),
    ),
  }),
);

const fixtureSpecs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (os: CuaOs) =>
    fs
      .readFileString(
        path.join(
          import.meta.dirname,
          "__fixtures__",
          `cua-${CUA_TABLE_VERSION}`,
          `cua-driver-mcp-${os}.json`,
        ),
      )
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ToolSpecs)),
        Effect.map((decoded): ReadonlyArray<CuaToolSpec> => decoded.tools),
        Effect.orDie,
      );
  return {
    macos: yield* read("macos"),
    windows: yield* read("windows"),
    linux: yield* read("linux"),
  };
});

const names = (tools: ReadonlyArray<{ readonly name: string }>) =>
  tools.map((tool) => tool.name).toSorted();

describe("cua table", () => {
  it.effect("matches a fresh generation over the fixtures of the pinned cua version", () =>
    Effect.gen(function* () {
      expect(CUA_TABLE_VERSION).toBe(pinnedTools["cua-driver"].version);
      expect(SCRIPT_VERSION).toBe(CUA_TABLE_VERSION);
      const fs = yield* FileSystem.FileSystem;
      const { target, code } = yield* renderCuaTable();
      expect(yield* fs.readFileString(target), "Stale. Run vp run cua:table.").toBe(code);
      expect(CUA_TABLE).toEqual(computeCuaTable(yield* fixtureSpecs));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("pins the 0.73.7 tool list per OS, including the run_script the daemon keeps", () =>
    Effect.gen(function* () {
      const specs = yield* fixtureSpecs;
      expect(specs.macos).toHaveLength(63);
      expect(specs.windows).toHaveLength(63);
      expect(specs.linux).toHaveLength(66);
      for (const os of CUA_OSES) expect(names(specs[os])).toContain("run_script");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("offers exactly the read and write classes per OS", () => {
    const read = [
      "check_permissions",
      "clipboard_read",
      "get_cursor_position",
      "get_desktop_state",
      "get_guide",
      "get_screen_size",
      "get_window_state",
      "health_report",
      "list_apps",
      "list_windows",
      "parse_visual_regions",
      "verify_state",
      "zoom",
    ];
    const write = [
      "bring_to_front",
      "click",
      "clipboard_write",
      "double_click",
      "drag",
      "hotkey",
      "invoke_menu",
      "kill_app",
      "launch_app",
      "move_cursor",
      "press_key",
      "right_click",
      "run_steps",
      "scroll",
      "set_value",
      "set_window_frame",
      "type_text",
    ];
    const of = (os: CuaOs, access: "read" | "write") =>
      names(CUA_TABLE[os].filter((tool) => tool.access === access));
    expect(of("macos", "read")).toEqual(read);
    expect(of("macos", "write")).toEqual([...write, "agent_display"].toSorted());
    expect(of("windows", "read")).toEqual([...read, "debug_window_info"].toSorted());
    expect(of("windows", "write")).toEqual(write);
    expect(of("linux", "read")).toEqual(read);
    expect(of("linux", "write")).toEqual(
      [
        ...write,
        "mouse_button_down",
        "mouse_button_up",
        "mouse_drag",
        "parallel_mouse_drag",
      ].toSorted(),
    );
    for (const hidden of [
      "run_script",
      "get_accessibility_tree",
      "browser_click",
      "get_browser_state",
      "page",
      "set_agent_cursor_theme",
      "get_agent_cursor_state",
      "start_recording",
      "start_session",
      "set_config",
    ])
      expect(cuaToolClass(hidden)).toBe("hidden");
  });

  it.effect("refuses a cua bump that adds an unclassified tool or drops a named one", () =>
    Effect.gen(function* () {
      const specs = yield* fixtureSpecs;
      const extra = { name: "teleport", description: "", input_schema: {} };
      expect(() => computeCuaTable({ ...specs, linux: [...specs.linux, extra] })).toThrow(
        "linux:teleport",
      );
      const without = (os: CuaOs) => specs[os].filter((tool) => tool.name !== "verify_state");
      expect(() =>
        computeCuaTable({
          macos: without("macos"),
          windows: without("windows"),
          linux: without("linux"),
        }),
      ).toThrow("verify_state");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("removes host-path keys, sessions and permission prompts from schemas and typings", () => {
    for (const os of CUA_OSES) {
      const serialized = JSON.stringify(CUA_TABLE[os].map((tool) => tool.inputSchema));
      // As property keys; include_screenshot's description still mentions the file option.
      expect(serialized).not.toContain('"screenshot_out_file":');
      expect(serialized).not.toContain('"debug_image_out":');
      // At any depth: a parallel_mouse_drag drag carries its own cursor session.
      expect(serialized).not.toContain('"session":');
      const permissions = CUA_TABLE[os].find((tool) => tool.name === "check_permissions")!;
      expect(
        Object.keys((permissions.inputSchema as { properties?: object }).properties ?? {}),
      ).toEqual([]);
      const typings = cuaToolsTypings(CUA_TABLE[os]);
      expect(typings).not.toMatch(/\b(screenshot_out_file|debug_image_out|session)\??:/);
      expect(typings).toContain(
        "  check_permissions(args?: Record<string, never>): Promise<CuaResult>;",
      );
    }
  });

  it("types each tool's arguments as an interface and its result as CuaResult", () => {
    for (const os of CUA_OSES) {
      const typings = cuaToolsTypings(CUA_TABLE[os]);
      expect(typings).not.toContain("JSON Schema");
      expect(typings).not.toContain("Promise<unknown>");
      expect(typings).toContain("  run_steps(args: CuaRunStepsArgs): Promise<CuaResult>;");
      expect(typings).toContain("  steps: readonly CuaRunStepsArgsStep[];");
      for (const tool of CUA_TABLE[os]) {
        expect(typings, tool.name).toMatch(
          new RegExp(`^  ${tool.name}\\(args\\??: [\\w<>, ]+\\): Promise<CuaResult>;$`, "m"),
        );
      }
    }
  });

  it.each([
    [
      "top level",
      { pid: 1, window_id: 2, screenshot_out_file: "/tmp/x.png" },
      "screenshot_out_file",
    ],
    ["observe", { steps: [], observe: { screenshot_out_file: "/x.png" } }, "screenshot_out_file"],
    [
      "a { tool, args } step",
      { steps: [{ tool: "click", args: { debug_image_out: "/x" } }] },
      "debug_image_out",
    ],
    ["a flat step", { steps: [{ tool: "click", debug_image_out: "/x" }] }, "debug_image_out"],
    ["a shorthand step", { steps: [{ click: { debug_image_out: "/x" } }] }, "debug_image_out"],
    [
      "a trailing read step",
      { steps: [{ click: {} }, { get_window_state: { screenshot_out_file: "/x" } }] },
      "screenshot_out_file",
    ],
    ["a top-level session", { pid: 1, session: "other" }, "session"],
    ["a step's own session", { steps: [{ click: { pid: 1, session: "other" } }] }, "session"],
    ["a drag's cursor session", { drags: [{ path: [], session: "other" }] }, "session"],
    ["nowhere", { steps: [{ tool: "click", args: { element_token: "s1:2" } }] }, undefined],
  ])("finds a refused key in %s", (_where, args, key) => {
    expect(findRefusedKey(args)).toBe(key);
  });

  it.each([
    ["a wait-only step", [{ wait_for: { role: "button", name: "OK" } }], undefined],
    ["offered actions", [{ tool: "click", args: {} }, { type_text: { text: "x" } }], undefined],
    ["a hidden tool by tool", [{ tool: "run_script", args: {} }], "steps[0]"],
    ["a hidden tool by shorthand", [{ click: {} }, { browser_click: {} }], "steps[1]"],
    ["cua's screenshot pseudo-step", [{ click: {} }, { screenshot: {} }], "steps[1]"],
    ["a nested batch", [{ run_steps: { steps: [] } }], "steps[0]"],
    ["a host-file read", [{ clipboard_write: { file_path: "/etc/hosts" } }], "steps[0]"],
    ["a permission check, which can prompt", [{ check_permissions: {} }], "steps[0]"],
    ["two tool keys", [{ click: {}, type_text: {} }], "steps[0]"],
  ])("checks run_steps steps: %s", (_what, steps, refusedAt) => {
    expect(checkRunSteps({ steps }, CUA_TABLE.macos)?.key).toBe(refusedAt);
  });

  it("decodes run_steps only with a steps array", () => {
    const decode = Schema.decodeUnknownExit(RUN_STEPS_INPUT_SCHEMA);
    const steps = { steps: [{ click: {} }, { click: {} }, { click: {} }], pid: 4, observe: {} };
    expect(decode(steps)._tag).toBe("Success");
    expect(decode({})._tag).toBe("Failure");
    expect(decode({ steps: "x" })._tag).toBe("Failure");
  });

  it("strips window-sharing indicators and nudge hints from results", () => {
    expect(
      withoutSharingIndicators({
        windows: [{ window_id: 1 }, { window_id: 2, kind: "window_sharing_indicator" }],
      }),
    ).toEqual({ windows: [{ window_id: 1 }] });
    expect(
      withoutHints({ ok: true, hint: "call get_window_state next", nested: [{ hint: 1, a: 2 }] }),
    ).toEqual({ ok: true, nested: [{ a: 2 }] });
  });
});
