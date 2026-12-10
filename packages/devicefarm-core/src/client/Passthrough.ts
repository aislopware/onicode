import {
  AD_BLOCKED_FLAGS,
  AD_BLOCKED_SHORT_FLAGS,
  AD_BLOCKED_SUBCOMMANDS,
  isBlockedAgentDeviceFlag,
  TARGETING_FLAGS,
} from "@onicode/devicefarm-contracts/agentDevice";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { isBridgeAdbTarget, nonEmptyTrimmed } from "./url.ts";

export {
  AD_BLOCKED_FLAGS,
  AD_BLOCKED_SHORT_FLAGS,
  AD_BLOCKED_SUBCOMMANDS,
  isBlockedAgentDeviceFlag,
  isBridgeAdbTarget,
  TARGETING_FLAGS,
};

export type PassthroughErrorCode =
  | "PASSTHROUGH_BLOCKED"
  | "INVALID_REQUEST"
  | "PASSTHROUGH_EXEC_FAILED";

export class PassthroughError extends Schema.TaggedError<PassthroughError>()("PassthroughError", {
  code: Schema.Literals(["PASSTHROUGH_BLOCKED", "INVALID_REQUEST", "PASSTHROUGH_EXEC_FAILED"]),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.code}: ${this.reason}`;
  }
}

const blocked = (reason: string): PassthroughError =>
  new PassthroughError({ code: "PASSTHROUGH_BLOCKED", reason });

const invalid = (reason: string): PassthroughError =>
  new PassthroughError({ code: "INVALID_REQUEST", reason });

const execFailed = (reason: string, cause?: unknown): PassthroughError =>
  new PassthroughError({
    code: "PASSTHROUGH_EXEC_FAILED",
    reason,
    ...(cause !== undefined ? { cause } : {}),
  });

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

export const looksLikeUdid = (value: string): boolean =>
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value);

export const SIMCTL_BLOCKED_SUBCOMMANDS = [
  "create",
  "clone",
  "delete",
  "erase",
  "pair",
  "unpair",
  "pair_activate",
  "runtime",
  "upgrade",
  "list",
] as const;

const SIMCTL_BLOCKED_SET = new Set<string>(SIMCTL_BLOCKED_SUBCOMMANDS);

const simctlOptionPrefixes = (subcmd: string): ReadonlyArray<string> => {
  switch (subcmd) {
    case "launch":
      return [
        "--console",
        "--console-pty",
        "--terminate-running-process",
        "--wait-for-debugger",
        "--stdout",
        "--stderr",
      ];
    case "spawn":
      return ["--standalone"];
    case "bootstatus":
      return ["-b", "-d"];
    default:
      return [];
  }
};

export const buildSimctlArgs = (
  udidRaw: string,
  deviceSet: string | undefined,
  userArgs: ReadonlyArray<string>,
): Result.Result<Array<string>, PassthroughError> => {
  const udid = udidRaw.trim();
  if (udid.length === 0) {
    return Result.fail(invalid("simulator UDID is empty"));
  }
  const first = userArgs[0];
  if (first === undefined) {
    return Result.fail(invalid("expected a simctl subcommand after `--`"));
  }

  if (
    first === "--set" ||
    first.startsWith("--set=") ||
    first === "--profiles" ||
    first.startsWith("--profiles=")
  ) {
    return Result.fail(
      blocked(
        "`--set` and `--profiles` overrides are blocked; farm manages the simulator device set",
      ),
    );
  }
  if (first.startsWith("-")) {
    return Result.fail(blocked(`global simctl flag \`${first}\` before subcommand is not allowed`));
  }

  const subcmd = asciiLower(first);
  if (SIMCTL_BLOCKED_SET.has(subcmd)) {
    return Result.fail(
      blocked(`simctl subcommand \`${first}\` is blocked to protect shared simulators`),
    );
  }

  const rest = userArgs.slice(1);
  const udidLower = asciiLower(udid);
  for (const arg of rest) {
    if (arg === "--set" || arg.startsWith("--set=")) {
      return Result.fail(blocked("`--set` override is not allowed in simctl arguments"));
    }
    if (looksLikeUdid(arg) && asciiLower(arg) !== udidLower) {
      return Result.fail(
        blocked(`targeting simulator UDID \`${arg}\` is blocked (lease owns \`${udid}\`)`),
      );
    }
  }

  if (subcmd === "shutdown" || subcmd === "boot") {
    for (const arg of rest) {
      const low = asciiLower(arg);
      if (low === "all" || low === "booted") {
        return Result.fail(
          blocked(`\`simctl ${first} ${arg}\` is blocked; target only the leased device`),
        );
      }
    }
  }

  const allowedOpts = simctlOptionPrefixes(subcmd);
  let insertIdx = 0;
  while (insertIdx < rest.length) {
    const tok = rest[insertIdx]!;
    if (tok === "--") {
      return Result.fail(blocked("`--` before device selector is not allowed"));
    }
    const matchesOpt = allowedOpts.some((opt) => tok === opt || tok.startsWith(`${opt}=`));
    if (matchesOpt) {
      insertIdx += 1;
      if ((tok === "--stdout" || tok === "--stderr") && insertIdx < rest.length) {
        insertIdx += 1;
      }
    } else {
      break;
    }
  }

  let skipExistingUdid = false;
  const devTok = rest[insertIdx];
  if (devTok !== undefined) {
    const low = asciiLower(devTok);
    if (low === "all" || low === "booted") {
      return Result.fail(
        blocked(`device selector \`${devTok}\` is blocked; farm automatically targets \`${udid}\``),
      );
    }
    if (low === udidLower) {
      skipExistingUdid = true;
    }
  }

  const out: Array<string> = [];
  const cleanSet = nonEmptyTrimmed(deviceSet);
  if (cleanSet !== undefined) {
    out.push("--set", cleanSet);
  }
  out.push(first);
  out.push(...rest.slice(0, insertIdx));
  out.push(udid);
  const tailStart = skipExistingUdid ? insertIdx + 1 : insertIdx;
  out.push(...rest.slice(tailStart));
  return Result.succeed(out);
};

export const ADB_BLOCKED_GLOBAL_PREFIXES = [
  "-s",
  "-t",
  "-d",
  "-e",
  "-H",
  "-P",
  "-L",
  "--serial",
  "--transport",
  "--usb",
  "--emulator",
  "--host",
  "--port",
] as const;

export const ADB_BLOCKED_SUBCOMMANDS = [
  "kill-server",
  "start-server",
  "disconnect",
  "connect",
  "reconnect",
  "usb",
  "tcpip",
  "root",
  "unroot",
  "devices",
  "track-devices",
  "mdns",
  "pair",
  "keygen",
  "sideload",
] as const;

export const EMU_SNAPSHOT_WRITE_VERBS = ["save", "delete", "del", "pull", "push"] as const;

const ADB_BLOCKED_SET = new Set<string>(ADB_BLOCKED_SUBCOMMANDS);
const EMU_SNAPSHOT_WRITE_SET = new Set<string>(EMU_SNAPSHOT_WRITE_VERBS);
const AD_BLOCKED_SUBCOMMAND_SET = new Set<string>(AD_BLOCKED_SUBCOMMANDS);

const isBlockedAdbGlobal = (arg: string): boolean =>
  ADB_BLOCKED_GLOBAL_PREFIXES.some((pref) => {
    if (pref.startsWith("--")) {
      return arg === pref || arg.startsWith(`${pref}=`);
    }
    return arg === pref || (arg.startsWith(pref) && arg.length > pref.length);
  });

export const buildAdbArgs = (
  serialRaw: string,
  adbPort: number | undefined,
  userArgs: ReadonlyArray<string>,
): Result.Result<Array<string>, PassthroughError> => {
  const serial = serialRaw.trim();
  if (serial.length === 0) {
    return Result.fail(invalid("adb serial is empty"));
  }
  const first = userArgs[0];
  if (first === undefined) {
    return Result.fail(invalid("expected an adb subcommand after `--`"));
  }

  if (isBlockedAdbGlobal(first)) {
    return Result.fail(
      blocked(`adb targeting/server flag \`${first}\` is blocked; farm selects the leased device`),
    );
  }
  if (first.startsWith("-")) {
    return Result.fail(blocked(`global adb flag \`${first}\` before subcommand is not allowed`));
  }

  const subcmd = asciiLower(first);
  if (ADB_BLOCKED_SET.has(subcmd)) {
    return Result.fail(
      blocked(
        `adb subcommand \`${first}\` is blocked to protect shared devices and the ADB server`,
      ),
    );
  }

  if (subcmd === "emu") {
    const emuSub = userArgs[1] !== undefined ? asciiLower(userArgs[1]) : undefined;
    if (emuSub === "kill") {
      return Result.fail(
        blocked("`adb emu kill` is blocked; release the lease with `farm release` instead"),
      );
    }
    const arg2 = userArgs[2];
    const arg3 = userArgs[3];
    if (
      emuSub === "avd" &&
      arg2 !== undefined &&
      asciiLower(arg2) === "snapshot" &&
      arg3 !== undefined &&
      EMU_SNAPSHOT_WRITE_SET.has(asciiLower(arg3))
    ) {
      return Result.fail(
        blocked(`\`adb emu avd snapshot ${arg3}\` is blocked; use \`farm baseline\` instead`),
      );
    }
  }

  const out: Array<string> = [];
  if (adbPort !== undefined) {
    out.push("-P", String(adbPort));
  }
  out.push("-s", serial, ...userArgs);
  return Result.succeed(out);
};

export const buildAdArgs = (
  leaseIdRaw: string,
  stateDirRaw: string,
  userArgs: ReadonlyArray<string>,
): Result.Result<Array<string>, PassthroughError> => {
  const leaseId = leaseIdRaw.trim();
  if (leaseId.length === 0) {
    return Result.fail(invalid("lease id is empty"));
  }
  const stateDir = stateDirRaw.trim();
  if (stateDir.length === 0) {
    return Result.fail(invalid("agent-device state directory is empty"));
  }
  const first = userArgs[0];
  if (first === undefined) {
    return Result.fail(invalid("expected an agent-device subcommand after `--`"));
  }

  if (isBlockedAgentDeviceFlag(first)) {
    return Result.fail(
      blocked(
        `agent-device flag \`${first}\` is blocked; farm manages session, state dir, device targeting, and auth`,
      ),
    );
  }
  if (first === "--") {
    return Result.fail(blocked("`--` before agent-device subcommand is not allowed"));
  }
  if (first.startsWith("-")) {
    return Result.fail(
      blocked(`global agent-device flag \`${first}\` before subcommand is not allowed`),
    );
  }

  const subcmd = asciiLower(first);
  if (AD_BLOCKED_SUBCOMMAND_SET.has(subcmd)) {
    return Result.fail(
      blocked(
        `agent-device subcommand \`${first}\` is blocked to protect shared hosts and proxy sessions`,
      ),
    );
  }

  for (const arg of userArgs.slice(1)) {
    if (arg === "--") break;
    if (isBlockedAgentDeviceFlag(arg)) {
      return Result.fail(
        blocked(
          `agent-device flag \`${arg}\` is blocked; farm manages session, state dir, device targeting, and auth`,
        ),
      );
    }
  }

  return Result.succeed(["--session", `farm-${leaseId}`, "--state-dir", stateDir, ...userArgs]);
};

export interface CapturedCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunCommandOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeout?: Duration.Input | undefined;
}

export const runCommandCaptured = Effect.fn("Passthrough.runCommandCaptured")(function* (
  program: string,
  args: ReadonlyArray<string>,
  options?: RunCommandOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(program, args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(options?.env !== undefined ? { env: { ...options.env }, extendEnv: true } : {}),
  });

  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: Number(exitCode),
        stdout,
        stderr,
      } satisfies CapturedCommandOutput;
    }),
  ).pipe(Effect.mapError((cause) => execFailed(`spawn ${program}`, cause)));

  if (options?.timeout !== undefined) {
    return yield* run.pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => Effect.fail(execFailed(`${program} timed out`)),
      }),
    );
  }
  return yield* run;
});

const runCommandInherited = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string | undefined>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(program, args, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    ...(env !== undefined ? { env: { ...env }, extendEnv: true } : {}),
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const code = yield* handle.exitCode;
      return Number(code);
    }),
  ).pipe(Effect.mapError((cause) => execFailed(`spawn ${program}`, cause)));
});

export const execSimctl = Effect.fn("Passthrough.execSimctl")(function* (
  udid: string,
  deviceSet: string | undefined,
  userArgs: ReadonlyArray<string>,
) {
  const built = buildSimctlArgs(udid, deviceSet, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  return yield* runCommandInherited("xcrun", ["simctl", ...built.success]);
});

export const execAdb = Effect.fn("Passthrough.execAdb")(function* (
  serial: string,
  adbPort: number | undefined,
  userArgs: ReadonlyArray<string>,
) {
  const built = buildAdbArgs(serial, adbPort, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  return yield* runCommandInherited("adb", built.success);
});

export const execAd = Effect.fn("Passthrough.execAd")(function* (
  leaseId: string,
  stateDir: string,
  baseUrlRaw: string,
  authTokenRaw: string,
  userArgs: ReadonlyArray<string>,
) {
  const baseUrl = baseUrlRaw.trim();
  if (baseUrl.length === 0) return yield* invalid("agent-device base URL is empty");
  const authToken = authTokenRaw.trim();
  if (authToken.length === 0) return yield* invalid("agent-device auth token is empty");
  const built = buildAdArgs(leaseId, stateDir, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(Effect.ignore);
  return yield* runCommandInherited("agent-device", built.success, {
    AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: authToken,
  });
});

export const runSimctlCaptured = Effect.fn("Passthrough.runSimctlCaptured")(function* (
  udid: string,
  deviceSet: string | undefined,
  userArgs: ReadonlyArray<string>,
  options?: { readonly timeout?: Duration.Input | undefined },
) {
  const built = buildSimctlArgs(udid, deviceSet, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  return yield* runCommandCaptured("xcrun", ["simctl", ...built.success], {
    timeout: options?.timeout ?? Duration.seconds(180),
  });
});

export const runAdbCaptured = Effect.fn("Passthrough.runAdbCaptured")(function* (
  serial: string,
  adbPort: number | undefined,
  userArgs: ReadonlyArray<string>,
  options?: { readonly timeout?: Duration.Input | undefined },
) {
  const built = buildAdbArgs(serial, adbPort, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  return yield* runCommandCaptured("adb", built.success, {
    timeout: options?.timeout ?? Duration.seconds(180),
  });
});

export const runAdCaptured = Effect.fn("Passthrough.runAdCaptured")(function* (
  leaseId: string,
  stateDir: string,
  baseUrlRaw: string,
  authTokenRaw: string,
  userArgs: ReadonlyArray<string>,
  options?: { readonly timeout?: Duration.Input | undefined },
) {
  const baseUrl = baseUrlRaw.trim();
  if (baseUrl.length === 0) return yield* invalid("agent-device base URL is empty");
  const authToken = authTokenRaw.trim();
  if (authToken.length === 0) return yield* invalid("agent-device auth token is empty");
  const built = buildAdArgs(leaseId, stateDir, userArgs);
  if (Result.isFailure(built)) return yield* built.failure;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(Effect.ignore);
  return yield* runCommandCaptured("agent-device", built.success, {
    env: {
      AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: authToken,
    },
    timeout: options?.timeout ?? Duration.seconds(180),
  });
});

export const ensureAdbConnected = Effect.fn("Passthrough.ensureAdbConnected")(function* (
  addrRaw: string,
) {
  const addr = addrRaw.trim();
  if (addr.length === 0) {
    return yield* invalid("adb bridge target address is empty");
  }
  const out = yield* runCommandCaptured("adb", ["connect", addr], {
    timeout: Duration.seconds(15),
  });
  const combined = asciiLower(`${out.stdout}\n${out.stderr}`);
  const failedOutput =
    combined.includes("cannot connect") ||
    combined.includes("unable to connect") ||
    combined.includes("failed to connect") ||
    combined.includes("failed to authenticate");
  if (out.exitCode !== 0 || failedOutput) {
    const detail = [out.stdout.trim(), out.stderr.trim()].filter((s) => s.length > 0).join("; ");
    return yield* execFailed(
      detail.length > 0
        ? `adb connect ${addr} failed: ${detail}`
        : `adb connect ${addr} failed (exit ${out.exitCode})`,
    );
  }
});

export const disconnectAdb = Effect.fn("Passthrough.disconnectAdb")(function* (addrRaw: string) {
  const addr = addrRaw.trim();
  if (addr.length === 0 || !isBridgeAdbTarget(addr)) return;
  yield* runCommandCaptured("adb", ["disconnect", addr], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.ignore);
});
