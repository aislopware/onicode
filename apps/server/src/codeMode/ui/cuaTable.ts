import * as Schema from "effect/Schema";

// The static cua-driver tool table code mode offers as `computer.tools.*` (canon 29). The classes
// here are hand-kept; `vp run cua:table` writes `cuaTable.generated.ts` from the pinned version's
// tool specs and fails on a tool no class names. Code mode never reads cua's own annotations.

export type CuaOs = "macos" | "windows" | "linux";
export const CUA_OSES: ReadonlyArray<CuaOs> = ["macos", "windows", "linux"];
export type CuaAccess = "read" | "write";

export const desktopPlatformOf = (platform: NodeJS.Platform): CuaOs =>
  platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
type CuaClass = "hidden" | CuaAccess;

// Browser tools would make a second driver on obu's personal-lane page; the rest change driver
// configuration, sessions or host files the script did not name, or are agent-cursor and
// recording UI.
const HIDDEN_TOOLS = [
  "run_script",
  "set_config",
  "get_config",
  "check_for_update",
  "install_extension",
  "install_ffmpeg",
  "replay_trajectory",
  "get_accessibility_tree",
  "start_session",
  "end_session",
  "get_session",
  "list_sessions",
  "get_browser_state",
  "page",
  "start_recording",
  "stop_recording",
  "get_recording_state",
] as const;
const isHiddenByPattern = (name: string) =>
  name.startsWith("browser_") || name.includes("agent_cursor");

const READ_TOOLS = [
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_desktop_state",
  "get_cursor_position",
  "get_screen_size",
  "check_permissions",
  "health_report",
  "get_guide",
  "zoom",
  "verify_state",
  "clipboard_read",
  "parse_visual_regions",
  "debug_window_info",
] as const;

const WRITE_TOOLS = [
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
  "agent_display",
  "mouse_button_down",
  "mouse_button_up",
  "mouse_drag",
  "parallel_mouse_drag",
] as const;

/**
 * Each write tool's argument keys that carry the script's data into an app (§2.5 sinks): typed
 * text, keys, a value, a menu path, launch URLs, nested steps. `[]` where a write only targets.
 */
export const CUA_WRITE_SINK_KEYS = {
  bring_to_front: [],
  click: [],
  clipboard_write: ["text", "file_path", "image_path"],
  double_click: [],
  drag: [],
  hotkey: ["keys"],
  invoke_menu: ["path"],
  kill_app: [],
  launch_app: ["urls", "additional_arguments"],
  move_cursor: [],
  press_key: ["key", "modifiers"],
  right_click: [],
  run_steps: ["steps"],
  scroll: [],
  set_value: ["value"],
  set_window_frame: [],
  type_text: ["text"],
  agent_display: [],
  mouse_button_down: [],
  mouse_button_up: [],
  mouse_drag: [],
  parallel_mouse_drag: [],
} as const satisfies Record<(typeof WRITE_TOOLS)[number], ReadonlyArray<string>>;

/** Every tool a class names, for the generator's check that none disappeared. */
const CUA_NAMED_TOOLS: ReadonlyArray<string> = [...HIDDEN_TOOLS, ...READ_TOOLS, ...WRITE_TOOLS];

const READ_SET: ReadonlySet<string> = new Set(READ_TOOLS);
const WRITE_SET: ReadonlySet<string> = new Set(WRITE_TOOLS);
const HIDDEN_SET: ReadonlySet<string> = new Set(HIDDEN_TOOLS);

export const cuaToolClass = (name: string): CuaClass | undefined =>
  HIDDEN_SET.has(name) || isHiddenByPattern(name)
    ? "hidden"
    : READ_SET.has(name)
      ? "read"
      : WRITE_SET.has(name)
        ? "write"
        : undefined;

/** Keys cua writes host files to wherever it is told; only Onicode's own driver sets them. */
const CUA_HOST_WRITE_KEYS: ReadonlyArray<string> = ["screenshot_out_file", "debug_image_out"];
/** Code mode sets the cua session per thread, so a script never names one, at any depth. */
const CUA_SESSION_KEY = "session";
/**
 * Arguments only Onicode's settings set, fixed for a script: `prompt` raises macOS permission
 * dialogs, and the direct-capture probe it gates can too.
 */
export const CUA_FIXED_ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  check_permissions: { prompt: false },
};
const CUA_FIXED_STRIPPED: Readonly<Record<string, ReadonlySet<string>>> = {
  check_permissions: new Set(["prompt", "probe_direct_capture"]),
};
/** Keys cua reads host files from; their values go through codeModeScriptPath. */
export const CUA_HOST_READ_KEYS: Readonly<Record<string, ReadonlyArray<string>>> = {
  clipboard_write: ["file_path", "image_path"],
};

export interface CuaToolSpec {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
}

export interface CuaTool {
  readonly name: string;
  readonly access: CuaAccess;
  readonly description: string;
  readonly inputSchema: unknown;
}

export type CuaTable = Readonly<Record<CuaOs, ReadonlyArray<CuaTool>>>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Drops `keys` from every object schema's properties, nested ones included. */
const stripSchemaKeys = (schema: unknown, keys: ReadonlySet<string>): unknown => {
  if (Array.isArray(schema)) return schema.map((item) => stripSchemaKeys(item, keys));
  if (!isRecord(schema)) return schema;
  const properties = schema["properties"];
  const required = schema["required"];
  return {
    ...Object.fromEntries(
      Object.entries(schema).map(([key, value]) => [key, stripSchemaKeys(value, keys)]),
    ),
    ...(isRecord(properties)
      ? {
          properties: Object.fromEntries(
            Object.entries(properties)
              .filter(([key]) => !keys.has(key))
              .map(([key, value]) => [key, stripSchemaKeys(value, keys)]),
          ),
        }
      : {}),
    ...(Array.isArray(required)
      ? { required: required.filter((key) => typeof key !== "string" || !keys.has(key)) }
      : {}),
  };
};

const STRIPPED_KEYS: ReadonlySet<string> = new Set([...CUA_HOST_WRITE_KEYS, CUA_SESSION_KEY]);
const strippedKeysOf = (tool: string): ReadonlySet<string> => {
  const fixed = CUA_FIXED_STRIPPED[tool];
  return fixed === undefined ? STRIPPED_KEYS : new Set([...STRIPPED_KEYS, ...fixed]);
};

/**
 * The offered tools per OS, from the pinned version's specs. Throws on a tool no class names and
 * on a named tool no OS has, so a cua bump cannot add or drop a tool silently.
 */
export const computeCuaTable = (specs: Readonly<Record<CuaOs, ReadonlyArray<CuaToolSpec>>>) => {
  const unclassified = CUA_OSES.flatMap((os) =>
    specs[os]
      .filter((tool) => cuaToolClass(tool.name) === undefined)
      .map((tool) => `${os}:${tool.name}`),
  );
  if (unclassified.length > 0)
    throw new Error(`cua tools without a class in cuaTable.ts: ${unclassified.join(", ")}`);
  const present = new Set(CUA_OSES.flatMap((os) => specs[os].map((tool) => tool.name)));
  const missing = CUA_NAMED_TOOLS.filter((name) => !present.has(name));
  if (missing.length > 0)
    throw new Error(`cua tools named in cuaTable.ts but in no spec: ${missing.join(", ")}`);
  const offered = (os: CuaOs): ReadonlyArray<CuaTool> =>
    specs[os]
      .flatMap((tool) => {
        const access = cuaToolClass(tool.name);
        return access === "read" || access === "write"
          ? [
              {
                name: tool.name,
                access,
                description: tool.description,
                inputSchema: stripSchemaKeys(tool.input_schema, strippedKeysOf(tool.name)),
              },
            ]
          : [];
      })
      .toSorted((left, right) => left.name.localeCompare(right.name));
  return { macos: offered("macos"), windows: offered("windows"), linux: offered("linux") };
};

const jsDoc = (text: string) => [
  "/**",
  ...text
    .replaceAll("*/", "*\\/")
    .split("\n")
    .map((line) => ` * ${line}`.trimEnd()),
  " */",
];

/** The `computer.tools` member typings: cua's description and argument schema, which cua enforces. */
export const cuaToolsTypings = (tools: ReadonlyArray<CuaTool>) =>
  [
    "interface ComputerTools {",
    ...tools.flatMap((tool) => [
      ...jsDoc(
        `${tool.description}\n\n${tool.access === "read" ? "Read" : "Write"}. Arguments (JSON Schema):\n${JSON.stringify(tool.inputSchema, null, 2)}`,
      ).map((line) => `  ${line}`),
      `  ${tool.name}(args?: { readonly [key: string]: unknown }): Promise<unknown>;`,
    ]),
    "}",
  ].join("\n");

export type CuaArgumentRefusal = { readonly key: string; readonly message: string };

/**
 * The first key a script may not pass at any depth: a host path cua would write a file to, or a
 * cua session, which would drive another thread's cursor and element tokens.
 */
export const findRefusedKey = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRefusedKey(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [key, item] of Object.entries(value)) {
    if (CUA_HOST_WRITE_KEYS.includes(key) || key === CUA_SESSION_KEY) return key;
    const found = findRefusedKey(item);
    if (found !== undefined) return found;
  }
  return undefined;
};

// cua's batch_tools.rs STEP_KEYS: what a step may carry besides its tool's arguments.
const STEP_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "args",
  "wait_for",
  "expect",
  "timeout_ms",
]);

/** The tool a `run_steps` step names: `step.tool`, or its single key outside STEP_KEYS. */
const runStepTool = (step: unknown): string | null | { readonly ambiguous: true } => {
  if (!isRecord(step)) return { ambiguous: true };
  const tool = step["tool"];
  if (typeof tool === "string") return tool;
  if (tool !== undefined) return { ambiguous: true };
  const named = Object.keys(step).filter((key) => !STEP_KEYS.has(key));
  if (named.length === 0) return null;
  return named.length === 1 ? named[0]! : { ambiguous: true };
};

/**
 * Checks a `run_steps` call before it reaches cua: every named step tool is an offered tool of
 * this OS's table, and none nests another batch, reads a host file outside codeModeScriptPath or
 * takes a fixed argument.
 */
export const checkRunSteps = (
  args: { readonly steps: ReadonlyArray<unknown> },
  tools: ReadonlyArray<CuaTool>,
): CuaArgumentRefusal | undefined => {
  const offered = new Set(tools.map((tool) => tool.name));
  for (const [index, step] of args.steps.entries()) {
    const tool = runStepTool(step);
    if (tool === null) continue;
    if (typeof tool !== "string")
      return {
        key: `steps[${index}]`,
        message: `run_steps step ${index} names no single tool.`,
      };
    if (
      !offered.has(tool) ||
      tool === "run_steps" ||
      CUA_HOST_READ_KEYS[tool] !== undefined ||
      CUA_FIXED_ARGS[tool] !== undefined
    )
      return {
        key: `steps[${index}]`,
        message:
          tool === "screenshot"
            ? `run_steps step ${index} is a screenshot step; pass observe: { include_screenshot: true } instead.`
            : `run_steps step ${index} names ${tool}, which code mode does not offer in a batch.`,
      };
  }
  return undefined;
};

/** Every other `computer.tools.*` op takes any record; cua checks its own schema. */
export const CUA_TOOL_INPUT_SCHEMA = Schema.Record(Schema.String, Schema.Unknown);

/** A call without a steps array fails decoding before any charge beyond the first. */
export const RUN_STEPS_INPUT_SCHEMA = Schema.StructWithRest(
  Schema.Struct({ steps: Schema.Array(Schema.Unknown) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

/** Charge for the call cap (canon 30): one per step, on args step 3 already decoded. */
export const runStepsCallCost = (args: unknown) =>
  Math.max(1, (args as { readonly steps: ReadonlyArray<unknown> }).steps.length);

/** Removes the window-sharing indicator records from a `list_windows` result. */
export const withoutSharingIndicators = (value: unknown): unknown => {
  if (!isRecord(value) || !Array.isArray(value["windows"])) return value;
  return {
    ...value,
    windows: value["windows"].filter(
      (window) => !isRecord(window) || window["kind"] !== "window_sharing_indicator",
    ),
  };
};

/** Drops cua's nudge `hint` fields, which address an agent calling cua directly. */
export const withoutHints = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutHints);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "hint")
      .map(([key, item]) => [key, withoutHints(item)]),
  );
};
