// oxlint-disable effecttsgo/global-json-in-effect -- serializes arbitrary eval harness JSON payloads verbatim
/**
 * `device.*` ops of a run_code script. `list`, `open`, `close` and `screen().screenshot()` are their
 * device tools' calls. Other ops drive agent-device in the thread's own session, so they run as the
 * launcher command that does the same and share its shell history; the simulator answers locators.
 */
import * as Effect from "effect/Effect";

import { describeExpr } from "../../packages/locator-engine/src/engine/describe.ts";
import type { StepsExpr } from "../../packages/locator-engine/src/expression.ts";
import { validateExpr } from "../../packages/locator-engine/src/match.ts";
import type { OpOutcome, ScriptError } from "./browserScript.ts";
import { imageRef } from "./browserScript.ts";
import { renderHtmlPng, screenHtml } from "./screenRender.ts";
import type { DeviceTools } from "./devices.ts";

/** A `device.*` op's outcome, and the call graders read: a device tool's, or the op's own. */
export interface DeviceOpAnswer {
  readonly outcome: OpOutcome;
  readonly call?: {
    readonly tool: string;
    readonly input: unknown;
    readonly text: string;
    readonly failed: boolean;
  };
}

/** What answers a script's device ops in one sample. */
export interface DeviceOpHost {
  /** A device tool's call, answered as the agent's own call is: the case's mock, else the world. */
  readonly direct: (
    tool: string,
    input: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<{ readonly text: string; readonly isError: boolean }>;
  /** The world's device tools; undefined in a world without devices. */
  readonly devices: DeviceTools | undefined;
  /** A shell command's canned output (a mock or agent-device's own refusal), not run. */
  readonly canned: (command: string) => string | undefined;
  /** A call's output, canned or simulated, kept in the shell history. */
  readonly run: (tool: string, input: unknown) => Effect.Effect<string>;
}

interface On {
  readonly deviceId?: string | undefined;
  readonly hostId?: string | undefined;
}
interface OpenDevice {
  readonly hostId: string;
  readonly deviceId: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const onOf = (value: unknown): On =>
  isRecord(value)
    ? {
        ...(typeof value.deviceId === "string" ? { deviceId: value.deviceId } : {}),
        ...(typeof value.hostId === "string" ? { hostId: value.hostId } : {}),
      }
    : {};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Onicode's `deviceFailure`: a device service error reaches the script as `unavailable`. */
const failure = (op: string, message: string): ScriptError => ({
  code: "unavailable",
  message,
  tool: op,
});

const notOpen = (op: string, on: On): ScriptError => ({
  code: "not_found",
  reason: "device_not_open",
  hint: "call device.open() first",
  message:
    on.deviceId === undefined
      ? "No device is open in this thread."
      : `Device ${on.deviceId} is not open in this thread.`,
  tool: op,
});

/** DeviceDriver's `callError`: SESSION_NOT_FOUND means no app runs in the session. */
const agentDeviceError = (
  op: string,
  code: string,
  message: string,
  hint: string | undefined,
): ScriptError =>
  code === "SESSION_NOT_FOUND"
    ? {
        code: "conflict",
        reason: "app_not_launched",
        hint: "call device.launch(appId) first",
        message: "No app is running in this device session.",
        tool: op,
      }
    : {
        code: "upstream_error",
        message,
        ...(hint === undefined ? {} : { hint }),
        data: { driverCode: code },
        tool: op,
      };

const AGENT_DEVICE_ERROR = /\bError \(([A-Z_]+)\): ([^\n]*)(?:\nHint: ([^\n]*))?/;

/** agent-device's answer to a launcher command, as Onicode's client hands it to the script. */
const launcherOutcome = (op: string, text: string): OpOutcome => {
  const body = text.replace(/^Exit code \d+\n?/, "");
  const json = parsed(body);
  if (isRecord(json) && json.success === false) {
    const error = isRecord(json.error) ? json.error : {};
    const details = isRecord(error.details) ? error.details : {};
    return {
      error: agentDeviceError(
        op,
        String(typeof details.reason === "string" ? details.reason : (error.code ?? "UNKNOWN")),
        String(error.message ?? body),
        typeof error.hint === "string" ? error.hint : undefined,
      ),
    };
  }
  if (isRecord(json) && json.success === true) return { value: json.data ?? null };
  const refused = AGENT_DEVICE_ERROR.exec(body);
  if (refused !== null)
    return { error: agentDeviceError(op, refused[1]!, refused[2]!, refused[3]) };
  if (/^Exit code [1-9]/.test(text))
    return { error: agentDeviceError(op, "UNKNOWN", body, undefined) };
  return { value: json ?? body.trim() };
};

/** `apps.list` gives the ids alone. */
const appIds = (data: unknown): Array<string> => {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.apps)
      ? data.apps
      : [];
  return list.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (!isRecord(entry)) return [];
    const id = entry.id ?? entry.appId ?? entry.bundleId ?? entry.packageName ?? entry.package;
    return typeof id === "string" ? [id] : [];
  });
};

const flag = (name: string, value: unknown) =>
  value === undefined ? [] : value === true ? [name] : value === false ? [] : [name, String(value)];

const settleFlags = (args: Readonly<Record<string, unknown>>) => [
  ...flag("--settle", args.settle),
  ...flag("--settle-quiet", args.settleQuietMs),
  ...flag("--timeout", args.timeoutMs),
];

/** The agent-device command each `device.command` row's SDK call is (deviceRuns' COMMAND_CALLS). */
const commandWords = (name: string, args: Readonly<Record<string, unknown>>): Array<string> => {
  const text = (key: string) => (args[key] === undefined ? [] : [String(args[key])]);
  switch (name) {
    case "apps":
      return ["apps", ...(args.appsFilter === "all" ? ["--all"] : [])];
    case "appState":
      return ["appstate"];
    case "clipboardRead":
      return ["clipboard", "read"];
    case "clipboardWrite":
      return ["clipboard", "write", ...text("text")];
    case "logs":
    case "logsControl":
      return ["logs", ...text("action"), ...text("message")];
    case "alert":
      return ["alert", ...text("action"), ...text("timeoutMs")];
    case "deepLink":
      return ["open", ...text("app"), ...text("url")];
    case "settings":
      return args.setting === "location" && args.latitude !== undefined
        ? ["settings", "location", "set", ...text("latitude"), ...text("longitude")]
        : ["settings", ...text("setting"), ...text("state"), ...flag("--app", args.app)];
    case "permission":
      return [
        "settings",
        "permission",
        ...text("state"),
        ...text("permission"),
        ...text("mode"),
        ...flag("--app", args.app),
      ];
    case "swipe": {
      const point = (value: unknown) => (isRecord(value) ? [String(value.x), String(value.y)] : []);
      return [
        "swipe",
        ...point(args.from),
        ...point(args.to),
        ...flag("--count", args.count),
        ...flag("--pause-ms", args.pauseMs),
        ...flag("--pattern", args.pattern),
        ...settleFlags(args),
      ];
    }
    case "pinch":
      return [
        "gesture",
        "pinch",
        ...text("scale"),
        ...text("x"),
        ...text("y"),
        ...settleFlags(args),
      ];
    case "longPress":
      return [
        "longpress",
        ...(typeof args.selector === "string" ? [args.selector] : [...text("x"), ...text("y")]),
        ...text("durationMs"),
        ...settleFlags(args),
      ];
    case "rotate":
      return ["orientation", ...text("orientation")];
    case "record":
      return [
        "record",
        ...text("action"),
        ...(args.action === "start" ? text("path") : []),
        ...flag("--fps", args.fps),
        ...(args.hideTouches === true ? ["--hide-touches"] : []),
      ];
    default:
      return [name];
  }
};

const LOCATOR_ACTIONS = new Set([
  "click",
  "dblclick",
  "hover",
  "fill",
  "pressSequentially",
  "press",
  "check",
  "uncheck",
  "selectOption",
  "setInputFiles",
  "scrollIntoView",
  "scrollUntilVisible",
]);
/** The engine's SURFACE_ACTIONS leaves these out on a device. */
const NOT_ON_DEVICE = new Set(["hover", "selectOption", "setInputFiles"]);

/**
 * The refusal Onicode gives a locator op before it captures the screen, or once it has located
 * the element: an expression the engine cannot evaluate on a device, or an action a device lacks.
 */
const locatorRefusal = (
  op: string,
  expr: StepsExpr,
  args: ReadonlyArray<unknown>,
): { readonly before?: ScriptError; readonly after?: ScriptError } => {
  const invalid = validateExpr(expr, "device");
  if (invalid !== undefined)
    return {
      before: {
        code: "invalid_arguments",
        reason: "bad_locator",
        message: `${describeExpr(expr)}: ${invalid}`,
        tool: op,
      },
    };
  const method = op.slice(op.lastIndexOf(".") + 1);
  if (op.startsWith("device.locator.") && NOT_ON_DEVICE.has(method))
    return {
      before: {
        code: "invalid_arguments",
        reason: "unsupported_action",
        message: `${method} is not available on the device surface.`,
        tool: op,
      },
    };
  const unsupported = (action: string, hint: string): ScriptError => ({
    code: "invalid_arguments",
    reason: "unsupported_action",
    hint,
    message: `${action} is not available on a device.`,
    tool: op,
  });
  if (op === "device.locator.press") {
    const [key] = args;
    if (key !== "Enter" && key !== "Return" && key !== "Escape")
      return {
        after: unsupported(
          `press("${typeof key === "string" ? key : ""}")`,
          "a device presses only Enter, Return and Escape",
        ),
      };
  }
  if (op === "device.locator.screenshot")
    return { after: unsupported("A node screenshot", "use device.screen().screenshot()") };
  return {};
};

/** A locator op's output as the simulator writes it: its value, or the engine's error. */
const locatorOutcome = (op: string, text: string): OpOutcome => {
  const refused = AGENT_DEVICE_ERROR.exec(text);
  if (refused !== null)
    return {
      error: {
        code: refused[1] === "LOCATOR_NOT_FOUND" ? "not_found" : "conflict",
        reason: refused[1]!,
        message: refused[2]!,
        tool: op,
      },
    };
  if (/^(?:Exit code [1-9]|<tool_use_error>)/.test(text))
    return { error: { code: "unavailable", message: text, tool: op } };
  const method = op.slice(op.lastIndexOf(".") + 1);
  if (op.startsWith("device.expect.") || LOCATOR_ACTIONS.has(method)) return { value: null };
  const value = parsed(text.trim()) ?? text.trim();
  if (method !== "all") return { value };
  // The prelude builds `all()`'s locators from the count.
  const count = Array.isArray(value)
    ? value.length
    : isRecord(value)
      ? Number(value.count ?? 0)
      : Number(value) || 0;
  return { value: { count } };
};

/** The `on` a device op names, wherever its handle or arguments carry it. */
const targetOf = (op: string, input: Readonly<Record<string, unknown>>): On => {
  const args = Array.isArray(input.args) ? input.args : [];
  if (isRecord(input.root)) return onOf(input.root);
  if (isRecord(input.expr) && isRecord(input.expr.root)) return onOf(input.expr.root);
  if (op === "device.launch" || op === "device.set") return onOf(args[1]);
  // A command takes `on` last, after its own arguments when it has any.
  if (op.startsWith("device.command.")) return onOf(args.at(-1));
  return {};
};

/** The threads device_open names as also holding the device, as code mode's `holders`. */
const holdersOf = (opened: unknown): Array<string> => {
  if (!isRecord(opened)) return [];
  if (Array.isArray(opened.holders)) return opened.holders.map(String);
  const quickStart = typeof opened.quickStart === "string" ? opened.quickStart : "";
  const named = /^Threads? (.+?) also ha(?:s|ve) this device open/m.exec(quickStart)?.[1];
  return named === undefined ? [] : named.split(", ");
};

export const answerDeviceOp = Effect.fn("evaluateMcpToolUse.answerDeviceOp")(function* (
  host: DeviceOpHost,
  op: string,
  input: unknown,
) {
  const fields = isRecord(input) ? input : {};
  const args = Array.isArray(fields.args) ? fields.args : [];
  const { devices } = host;
  const ran = (tool: string, toolInput: Readonly<Record<string, unknown>>) =>
    host.direct(tool, toolInput).pipe(
      Effect.map((result) => ({
        result,
        call: { tool, input: toolInput, text: result.text, failed: result.isError },
      })),
    );
  /** Onicode's `pick`: the one open device `on` names, or the only one open. */
  const pick = Effect.fn("evaluateMcpToolUse.pickDevice")(function* (tools: DeviceTools, on: On) {
    const listed = parsed((yield* tools.call("device_list", {})).text);
    const open = (isRecord(listed) && Array.isArray(listed.open) ? listed.open : [])
      .filter(isRecord)
      .map((entry) => ({ hostId: String(entry.hostId), deviceId: String(entry.deviceId) }))
      .filter((entry) => on.hostId === undefined || entry.hostId === on.hostId);
    if (on.deviceId !== undefined) {
      const found = open.find((entry) => entry.deviceId === on.deviceId);
      return found === undefined ? notOpen(op, on) : found;
    }
    const [only, ...others] = open;
    if (only === undefined) return notOpen(op, on);
    if (others.length > 0)
      return {
        code: "invalid_arguments",
        reason: "bad_locator",
        hint: "pass deviceId",
        message: `${open.length} devices are open in this thread.`,
        tool: op,
      } satisfies ScriptError;
    return only satisfies OpenDevice;
  });
  const picked = (value: OpenDevice | ScriptError): value is OpenDevice => "deviceId" in value;
  /** Without the world's devices, the device a direct op names is whatever `on` says. */
  const target = Effect.fn("evaluateMcpToolUse.deviceTarget")(function* (on: On) {
    return devices === undefined ? on : yield* pick(devices, on);
  });

  switch (op) {
    case "device.list": {
      const { result, call } = yield* ran("device_list", {});
      return {
        outcome: result.isError
          ? { error: failure(op, result.text) }
          : { value: parsed(result.text) },
        call,
      } satisfies DeviceOpAnswer;
    }
    case "device.open": {
      const options = isRecord(args[0]) ? args[0] : {};
      const { result, call } = yield* ran("device_open", options);
      const opened = parsed(result.text);
      return {
        outcome: result.isError
          ? { error: failure(op, result.text) }
          : {
              value: {
                device: isRecord(opened) ? opened.device : undefined,
                holders: holdersOf(opened),
              },
            },
        call,
      } satisfies DeviceOpAnswer;
    }
    case "device.close": {
      const { shutdown, ...rest } = isRecord(args[0]) ? args[0] : {};
      const on = yield* target(onOf(rest));
      if ("code" in on) return { outcome: { error: on } } satisfies DeviceOpAnswer;
      const { result, call } = yield* ran("device_close", {
        ...on,
        ...(typeof shutdown === "boolean" ? { shutdown } : {}),
      });
      return {
        outcome: result.isError ? { error: failure(op, result.text) } : { value: null },
        call,
      } satisfies DeviceOpAnswer;
    }
    case "device.screen.screenshot": {
      const on = yield* target(targetOf(op, fields));
      if ("code" in on) return { outcome: { error: on } } satisfies DeviceOpAnswer;
      const { result, call } = yield* ran("device_screenshot", { ...on });
      const shot = parsed(result.text);
      const image = isRecord(shot) && isRecord(shot.screenshot) ? shot.screenshot : {};
      const ref = imageRef(
        Number(image.width ?? 0),
        Number(image.height ?? 0),
        typeof image.mimeType === "string" ? image.mimeType : undefined,
      );
      return {
        outcome: result.isError
          ? { error: { code: "conflict", message: result.text, tool: op } }
          : {
              value: ref,
              pixels: () =>
                host
                  .run("device.screen.texts", {
                    ...on,
                    request:
                      "Every text visible on the screen now, top to bottom, one per line, nothing else.",
                  })
                  .pipe(
                    // Without the world's word on the screen, it is drawn with no text.
                    Effect.catchCause(() => Effect.succeed("")),
                    Effect.flatMap((text) =>
                      renderHtmlPng(
                        screenHtml(
                          text
                            .split("\n")
                            .map((line) => line.trim())
                            .filter((line) => line.length > 0)
                            .slice(0, 40),
                        ),
                        { width: ref.width ?? 1206, height: ref.height ?? 2622, scale: 3 },
                      ),
                    ),
                  ),
            },
        call,
      } satisfies DeviceOpAnswer;
    }
  }
  /** The op's own call, as graders read it, with the output the agent's run_code saw. */
  const own = (outcome: OpOutcome, text: string): DeviceOpAnswer => ({
    outcome,
    call: { tool: op, input, text, failed: "error" in outcome },
  });
  // A world without devices says nothing of their state: the simulator answers the op.
  if (devices === undefined) {
    const text = yield* host.run(op, input);
    return own(
      /^(?:Exit code [1-9]|<tool_use_error>)|\bError \([A-Z_]+\):/.test(text)
        ? { error: { code: "unavailable", message: text, tool: op } }
        : { value: parsed(text) ?? text },
      text,
    );
  }
  const on = yield* pick(devices, targetOf(op, fields));
  if (!picked(on)) return { outcome: { error: on } } satisfies DeviceOpAnswer;
  if (op === "device.set") {
    const set = yield* devices.action({
      ...(isRecord(args[0]) ? args[0] : {}),
      hostId: on.hostId,
      deviceId: on.deviceId,
    });
    const outcome: OpOutcome =
      "detail" in set
        ? { value: set.detail }
        : {
            error: set.decode
              ? {
                  code: "invalid_arguments",
                  reason: "decode_failed",
                  message: set.message,
                  tool: op,
                }
              : failure(op, set.message),
          };
    return own(outcome, "detail" in set ? JSON.stringify(set.detail) : set.message);
  }
  /** agent-device's answer to `words` in the thread's session; JSON unless it refuses at once. */
  const agentDevice = Effect.fn("evaluateMcpToolUse.deviceCommand")(function* (
    words: ReadonlyArray<string>,
  ) {
    const line = devices.line(on.deviceId, words);
    if (line === undefined)
      return {
        text: "",
        outcome: { error: failure(op, "The device has no agent-device session.") },
      };
    const command = host.canned(line) === undefined ? `${line} --json` : line;
    const text = yield* host.run("Bash", { command });
    return { text, outcome: launcherOutcome(op, text) };
  });
  if (op === "device.launch") {
    const { text, outcome } = yield* agentDevice(["open", String(args[0])]);
    return own("error" in outcome ? outcome : { value: null }, text);
  }
  if (op.startsWith("device.command.")) {
    const name = op.slice("device.command.".length);
    const options = isRecord(args[0]) ? args[0] : {};
    const { text, outcome } = yield* agentDevice(commandWords(name, options));
    return own(
      name === "apps" && "value" in outcome ? { value: appIds(outcome.value) } : outcome,
      text,
    );
  }
  // Locator and expect ops: the engine checks the expression, then captures the screen.
  const expr = isRecord(fields.expr) && Array.isArray(fields.expr.steps) ? fields.expr : undefined;
  if (expr === undefined) return yield* Effect.die(new Error(`${op} has no locator.`));
  const steps = expr as unknown as StepsExpr;
  const refusal = locatorRefusal(op, steps, args);
  if (refusal.before !== undefined) return { outcome: { error: refusal.before } };
  const snapshot = devices.line(on.deviceId, ["snapshot"]);
  const refused = snapshot === undefined ? undefined : host.canned(snapshot);
  const blocked = refused === undefined ? undefined : launcherOutcome(op, refused);
  if (blocked !== undefined && "error" in blocked) return { outcome: blocked };
  if (refusal.after !== undefined) return { outcome: { error: refusal.after } };
  const call = {
    ...on,
    locator: describeExpr(steps),
    ...(typeof fields.not === "boolean" ? { not: fields.not } : {}),
    args,
  };
  const text = yield* host.run(op, call);
  return own(locatorOutcome(op, text), text);
});
