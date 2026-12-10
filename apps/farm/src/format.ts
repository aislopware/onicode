import type { DeviceView, LeaseView } from "@onicode/devicefarm-contracts/views";
import { AgentConfig } from "@onicode/devicefarm-core/agent";
import {
  Baselines,
  ConfigStore,
  FarmClient,
  LocalDaemon,
  Passthrough,
  ResolveTarget,
  ServiceInstall,
} from "@onicode/devicefarm-core/client";
import { HubConfig, HubServer } from "@onicode/devicefarm-core/hub";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as CliError from "effect/cli/CliError";

export class FarmCliError extends Schema.TaggedError<FarmCliError>()("FarmCliError", {
  code: Schema.String,
  reason: Schema.String,
  exitCode: Schema.Int,
  hint: Schema.optional(Schema.String),
  silent: Schema.optional(Schema.Boolean),
}) {
  override get message(): string {
    return this.reason;
  }
}

interface NormalizedCliError {
  readonly error: string;
  readonly code: string;
  readonly exitCode: number;
  readonly hint?: string | undefined;
  readonly silent?: boolean | undefined;
}

const isFarmCliError = Schema.is(FarmCliError);
const isTargetResolutionError = Schema.is(ResolveTarget.TargetResolutionError);
const isConfigValidationError = Schema.is(ConfigStore.ConfigValidationError);
const isConfigIoError = Schema.is(ConfigStore.ConfigIoError);
const isLocalDaemonError = Schema.is(LocalDaemon.LocalDaemonError);
const isServiceInstallError = Schema.is(ServiceInstall.ServiceInstallError);
const isPassthroughError = Schema.is(Passthrough.PassthroughError);
const isBaselineError = Schema.is(Baselines.BaselineError);
const isHubConfigError = Schema.is(HubConfig.HubConfigError);
const isHubListenError = Schema.is(HubServer.HubListenError);
const isAgentConfigError = Schema.is(AgentConfig.AgentConfigError);
const isAgentTokenError = Schema.is(AgentConfig.AgentTokenError);

const isFarmClientError = (err: unknown): err is FarmClient.FarmClientError => {
  if (FarmClient.isFarmHttpError(err)) return true;
  if (typeof err !== "object" || err === null || !("_tag" in err)) return false;
  return (
    err._tag === "FarmHttpResponseError" ||
    err._tag === "FarmTransportError" ||
    err._tag === "FarmConfigError" ||
    err._tag === "FarmAgentDeviceRpcError"
  );
};

export const normalizeCliError = (err: unknown): NormalizedCliError => {
  if (isFarmCliError(err)) {
    return {
      error: err.reason,
      code: err.code,
      exitCode: err.exitCode,
      ...(err.hint !== undefined ? { hint: err.hint } : {}),
      ...(err.silent === true ? { silent: true } : {}),
    };
  }
  if (isFarmClientError(err)) {
    const hint = FarmClient.farmErrorHint(err);
    const error = FarmClient.isFarmHttpError(err)
      ? err.error
      : err._tag === "FarmHttpResponseError" || err._tag === "FarmAgentDeviceRpcError"
        ? err.error
        : err._tag === "FarmConfigError"
          ? err.reason
          : err.message;
    return {
      error,
      code: FarmClient.farmErrorCode(err),
      exitCode: FarmClient.farmErrorExitCode(err),
      ...(hint !== undefined ? { hint } : {}),
    };
  }
  if (isTargetResolutionError(err)) {
    return { error: err.reason, code: "CONFIG_ERROR", exitCode: 2 };
  }
  if (isConfigValidationError(err)) {
    return { error: err.reason, code: "INVALID_REQUEST", exitCode: 2 };
  }
  if (isConfigIoError(err)) {
    return { error: err.message, code: "CONFIG_IO_ERROR", exitCode: 1 };
  }
  if (isLocalDaemonError(err)) {
    return { error: err.reason, code: "LOCAL_DAEMON_ERROR", exitCode: 16 };
  }
  if (isServiceInstallError(err)) {
    return { error: err.reason, code: "SERVICE_INSTALL_ERROR", exitCode: 1 };
  }
  if (isPassthroughError(err)) {
    const exitCode =
      err.code === "PASSTHROUGH_BLOCKED" ? 13 : err.code === "INVALID_REQUEST" ? 2 : 1;
    return { error: err.reason, code: err.code, exitCode };
  }
  if (isBaselineError(err)) {
    return {
      error: err.reason,
      code: "BASELINE_ERROR",
      exitCode: err.operation === "validate" ? 2 : 1,
    };
  }
  if (isHubConfigError(err)) {
    return { error: err.message, code: "CONFIG_ERROR", exitCode: 2 };
  }
  if (isHubListenError(err)) {
    return { error: err.message, code: "HUB_LISTEN_ERROR", exitCode: 1 };
  }
  if (isAgentConfigError(err) || isAgentTokenError(err)) {
    return { error: err.message, code: "CONFIG_ERROR", exitCode: 2 };
  }
  if (CliError.isCliError(err)) {
    if (err._tag === "ShowHelp") {
      if (err.errors.length > 0) {
        return {
          error: err.errors.map((e) => e.message).join("; "),
          code: "INVALID_ARGUMENTS",
          exitCode: 2,
        };
      }
      return {
        error: `missing subcommand or arguments for '${err.commandPath.join(" ")}'`,
        code: "USAGE_ERROR",
        exitCode: 2,
      };
    }
    return { error: err.message, code: "INVALID_ARGUMENTS", exitCode: 2 };
  }
  if (err instanceof Error) {
    return { error: err.message || err.name, code: "INTERNAL_ERROR", exitCode: 1 };
  }
  return { error: String(err), code: "INTERNAL_ERROR", exitCode: 1 };
};

const formatJsonPretty = (value: unknown): string => JSON.stringify(value, null, 2);

const formatJsonCompact = (value: unknown): string => JSON.stringify(value);

export const formatErrorJson = (normalized: NormalizedCliError): string =>
  formatJsonCompact({
    error: normalized.error,
    code: normalized.code,
    ...(normalized.hint !== undefined ? { hint: normalized.hint } : {}),
  });

export const formatErrorText = (normalized: NormalizedCliError): string =>
  normalized.hint !== undefined
    ? `error: ${normalized.error}\nhint: ${normalized.hint}`
    : `error: ${normalized.error}`;

const pad2 = (n: number): string => String(n).padStart(2, "0");
const pad4 = (n: number): string => String(n).padStart(4, "0");

/**
 * Pure UTC timestamp formatter (`YYYY-MM-DD HH:MM:SS`) via Howard Hinnant's civil-from-days
 * algorithm so formatting never allocates `Date`.
 */
export const formatUtcTimestamp = (unixSecs: number): string => {
  const secs = Math.trunc(unixSecs);
  const days = Math.floor(secs / 86_400);
  const rem = secs - days * 86_400;
  const hour = Math.floor(rem / 3_600);
  const minute = Math.floor((rem % 3_600) / 60);
  const second = rem % 60;

  const z = days + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;

  return `${pad4(y)}-${pad2(m)}-${pad2(d)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
};

export const formatDurationSeconds = (secsInput: number): string => {
  const total = Math.max(0, Math.trunc(secsInput));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const mins = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  if (mins > 0) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  return `${secs}s`;
};

export const formatRelative = (targetSecs: number, nowSecs: number): string => {
  const diff = Math.trunc(targetSecs - nowSecs);
  if (Math.abs(diff) < 2) return "now";
  if (diff > 0) return `in ${formatDurationSeconds(diff)}`;
  return `${formatDurationSeconds(-diff)} ago`;
};

export const renderTable = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string => {
  const widths = headers.map((h) => h.length);
  for (const row of rows) {
    for (let i = 0; i < headers.length; i++) {
      const cell = row[i] ?? "";
      if (cell.length > widths[i]!) {
        widths[i] = cell.length;
      }
    }
  }
  const formatRow = (cells: ReadonlyArray<string>): string =>
    headers
      .map((_, i) => {
        const cell = cells[i] ?? "";
        return i === headers.length - 1 ? cell : cell.padEnd(widths[i]!);
      })
      .join("  ")
      .trimEnd();

  return [formatRow(headers), ...rows.map(formatRow)].join("\n");
};

export const deviceStateLabel = (device: DeviceView, nowSecs: number): string => {
  if (device.disabled) return "disabled";
  if (!device.online) return "offline";
  if (device.leased_by !== null) {
    const remaining =
      device.lease_expires_at !== null
        ? `, ${formatRelative(device.lease_expires_at, nowSecs)}`
        : "";
    return `leased (${device.leased_by}${remaining})`;
  }
  if (device.state === "stopped") return "free (stopped)";
  if (device.state === "unavailable") return "free (unavailable)";
  return "free";
};

export const formatLeaseSummary = (lease: LeaseView, nowSecs: number): string => {
  const lines: Array<string> = [
    `lease:    ${lease.id}`,
    `device:   ${lease.device_id} (${lease.device_name}, ${lease.platform})`,
    `holder:   ${lease.principal}`,
    `created:  ${formatUtcTimestamp(lease.created_at)} (${formatRelative(lease.created_at, nowSecs)})`,
    `expires:  ${formatUtcTimestamp(lease.expires_at)} (${formatRelative(lease.expires_at, nowSecs)})`,
  ];
  if (lease.ended_at !== null) {
    lines.push(`ended:    ${formatUtcTimestamp(lease.ended_at)} (${lease.end_reason ?? "ended"})`);
  }
  if (lease.purpose !== null) lines.push(`purpose:  ${lease.purpose}`);
  if (lease.run_id !== undefined) lines.push(`run_id:   ${lease.run_id}`);
  if (lease.label !== undefined) lines.push(`label:    ${lease.label}`);
  if (lease.sticky_hit) lines.push("sticky:   hit");
  if (lease.access !== null) {
    if (lease.access.adb !== null) lines.push(`adb:      ${lease.access.adb}`);
    if (lease.access.device_selector !== null) {
      lines.push(`selector: ${lease.access.device_selector}`);
    }
    if (lease.access.agent_device_url !== null) {
      lines.push(`ad_url:   ${lease.access.agent_device_url}`);
    }
    if (lease.access.stream_url !== undefined) {
      lines.push(`stream:   ${lease.access.stream_url}`);
    }
    if (lease.access.mjpeg_url !== undefined) {
      lines.push(`mjpeg:    ${lease.access.mjpeg_url}`);
    }
    if (lease.access.screenshot_url !== undefined) {
      lines.push(`screen:   ${lease.access.screenshot_url}`);
    }
  }
  return lines.join("\n");
};

export const formatHubEventLine = (msg: FarmClient.FarmSseMessage, nowSecs: number): string => {
  const ts = formatUtcTimestamp(nowSecs);
  if (msg._tag === "Lagged") {
    return `${ts}  lagged  skipped=${msg.skipped}`;
  }
  const ev = msg.event;
  const idPrefix = msg.id !== undefined ? `#${msg.id} ` : "";
  switch (ev.type) {
    case "device_changed":
      return `${ts}  ${idPrefix}device_changed  device=${ev.device_id}`;
    case "lease_changed":
      return `${ts}  ${idPrefix}lease_changed  lease=${ev.lease_id} device=${ev.device_id} action=${ev.action}`;
    case "agent_changed":
      return `${ts}  ${idPrefix}agent_changed  agent=${ev.agent_id} online=${ev.online}`;
    case "queue_changed":
      return `${ts}  ${idPrefix}queue_changed  waiting=${ev.waiting}`;
    case "audit_added":
      return `${ts}  ${idPrefix}audit_added  id=${ev.id} action=${ev.action}`;
  }
};

export const csvEscape = (value: string): string =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

export const printStdout = (line: string): Effect.Effect<void> => Console.log(line);

export const printStderr = (line: string): Effect.Effect<void> => Console.error(line);

export const printJson = (value: unknown): Effect.Effect<void> =>
  Console.log(formatJsonPretty(value));

export const printJsonLine = (value: unknown): Effect.Effect<void> =>
  Console.log(formatJsonCompact(value));

export const writeStdoutBytes = Effect.fn("Format.writeStdoutBytes")(function* (bytes: Uint8Array) {
  const stdio = yield* Stdio.Stdio;
  const sink = stdio.stdout({ endOnDone: false });
  yield* Stream.make(bytes).pipe(Stream.run(sink));
});
