// @effect-diagnostics globalJsonInEffect:off
/**
 * `device.*` ops of a run_code script. Onicode runs `device.list`, `open`, `close` and
 * `screen().screenshot()` with the handlers its device tools use, so here they go through the
 * sample's device tools and are recorded as those tools' calls. Every other device op needs a
 * device this thread has open, as Onicode's `pick` does, and then falls back to the simulator.
 */
import * as Effect from "effect/Effect";

import type { OpOutcome, ScriptError } from "./browserScript.ts";
import { imageRef } from "./browserScript.ts";
import type { DeviceTools } from "./devices.ts";

/** A `device.*` op's outcome, and the device tool call it was, as graders read calls. */
export interface DeviceOpAnswer {
  readonly outcome: OpOutcome;
  readonly call?: {
    readonly tool: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly text: string;
    readonly failed: boolean;
  };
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

export const answerDeviceOp = Effect.fn("evaluateMcpToolUse.answerDeviceOp")(function* (
  devices: DeviceTools,
  op: string,
  input: unknown,
) {
  const fields = isRecord(input) ? input : {};
  const args = Array.isArray(fields.args) ? fields.args : [];
  const ran = (tool: string, toolInput: Readonly<Record<string, unknown>>) =>
    devices.call(tool, toolInput).pipe(
      Effect.map((result) => ({
        result,
        call: { tool, input: toolInput, text: result.text, failed: result.isError },
      })),
    );
  /** Onicode's `pick`: the one open device `on` names, or the only one open. */
  const pick = Effect.fn("evaluateMcpToolUse.pickDevice")(function* (on: On) {
    const listed = parsed((yield* devices.call("device_list", {})).text);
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
                holders: isRecord(opened) && Array.isArray(opened.holders) ? opened.holders : [],
              },
            },
        call,
      } satisfies DeviceOpAnswer;
    }
    case "device.close": {
      const { shutdown, ...rest } = isRecord(args[0]) ? args[0] : {};
      const target = yield* pick(onOf(rest));
      if (!picked(target)) return { outcome: { error: target } } satisfies DeviceOpAnswer;
      const { result, call } = yield* ran("device_close", {
        hostId: target.hostId,
        deviceId: target.deviceId,
        ...(typeof shutdown === "boolean" ? { shutdown } : {}),
      });
      return {
        outcome: result.isError ? { error: failure(op, result.text) } : { value: null },
        call,
      } satisfies DeviceOpAnswer;
    }
    case "device.screen.screenshot": {
      const target = yield* pick(targetOf(op, fields));
      if (!picked(target)) return { outcome: { error: target } } satisfies DeviceOpAnswer;
      const { result, call } = yield* ran("device_screenshot", { ...target });
      const shot = parsed(result.text);
      const image = isRecord(shot) && isRecord(shot.screenshot) ? shot.screenshot : {};
      return {
        outcome: result.isError
          ? { error: { code: "conflict", message: result.text, tool: op } }
          : {
              value: imageRef(
                Number(image.width ?? 0),
                Number(image.height ?? 0),
                typeof image.mimeType === "string" ? image.mimeType : undefined,
              ),
            },
        call,
      } satisfies DeviceOpAnswer;
    }
  }
  const target = yield* pick(targetOf(op, fields));
  if (!picked(target)) return { outcome: { error: target } } satisfies DeviceOpAnswer;
  return undefined;
});
