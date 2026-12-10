import { CHECKED_RPC_MIN, supportsCheckedRpc } from "@onicode/devicefarm-contracts/agentDevice";
import type { StatusView } from "@onicode/devicefarm-contracts/views";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as NodeNet from "node:net";

import * as Baselines from "./Baselines.ts";
import {
  type FarmClientShape,
  farmErrorCode,
  farmErrorStatus,
  isUnauthorizedError,
} from "./FarmClient.ts";
import * as LocalDaemon from "./LocalDaemon.ts";
import { runCommandCaptured } from "./Passthrough.ts";
import { nonEmptyTrimmed } from "./url.ts";

export const FSEVENTSD_WARN_KIB = 2 * 1024 * 1024;
export const MIN_DISK_FREE_KIB = 10 * 1024 * 1024;
export const DEFAULT_ISOLATED_ADB_PORT = 5038;

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly fix?: string | undefined;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: Array<DoctorCheck>;
  readonly purged: Array<string>;
}

const SimctlRuntimesPayload = Schema.Struct({
  runtimes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        isAvailable: Schema.optionalKey(Schema.Boolean),
        platform: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const decodeSimctlRuntimes = Schema.decodeUnknownResult(
  Schema.fromJsonString(SimctlRuntimesPayload),
);

export const parseDfAvailKib = (stdout: string): number | undefined => {
  const lines = stdout.split(/\r?\n/);
  const line = lines[1];
  if (line === undefined) return undefined;
  const cols = line.trim().split(/\s+/);
  const avail = cols[3];
  if (avail === undefined || !/^\d+$/.test(avail)) return undefined;
  const num = Number(avail);
  return Number.isSafeInteger(num) ? num : undefined;
};

export const parseFseventsdRssKib = (stdout: string): number | undefined => {
  let max: number | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const rssStr = parts[0];
    const comm = parts[1];
    if (rssStr === undefined || comm === undefined || !/^\d+$/.test(rssStr)) continue;
    const segments = comm.split("/");
    const base = segments[segments.length - 1] ?? comm;
    if (base !== "fseventsd") continue;
    const rss = Number(rssStr);
    if (Number.isSafeInteger(rss) && (max === undefined || rss > max)) {
      max = rss;
    }
  }
  return max;
};

export const summarizeHubAgents = (st: StatusView): DoctorCheck => {
  if (st.agents.length === 0) {
    return {
      name: "hub-agents",
      status: "warn",
      detail: `hub v${st.version} has 0 connected device host agents`,
      fix: "join a host with `farm agent join` or check the agent service",
    };
  }
  const drained: Array<string> = [];
  const oldAd: Array<string> = [];
  for (const agent of st.agents) {
    if (agent.drained) {
      const note = nonEmptyTrimmed(agent.drain_note);
      drained.push(note !== undefined ? `${agent.id} (${note})` : agent.id);
    }
    if (
      agent.agent_device_version !== undefined &&
      !supportsCheckedRpc(agent.agent_device_version)
    ) {
      oldAd.push(`${agent.id} (${agent.agent_device_version})`);
    }
  }
  if (drained.length === 0 && oldAd.length === 0) {
    return {
      name: "hub-agents",
      status: "ok",
      detail: `hub v${st.version}: ${st.agents.length} agent(s) active, queue=${st.queue}`,
    };
  }
  const notes: Array<string> = [];
  const hints: Array<string> = [];
  if (drained.length > 0) {
    notes.push(`drained: ${drained.join(", ")}`);
    hints.push("undrain ready hosts with `farm hub undrain <id>`");
  }
  if (oldAd.length > 0) {
    notes.push(`agent-device < ${CHECKED_RPC_MIN} (no native /rpc/checked): ${oldAd.join(", ")}`);
    hints.push(`upgrade \`agent-device\` to >= ${CHECKED_RPC_MIN} on those hosts`);
  }
  return {
    name: "hub-agents",
    status: "warn",
    detail: `hub v${st.version} (${st.agents.length} agent(s)): ${notes.join("; ")}`,
    fix: hints.join("; "),
  };
};

const isLoopbackPortAvailable = (port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      server.close();
      resume(Effect.succeed(available));
    };
    server.once("error", () => finish(false));
    server.once("listening", () => finish(true));
    server.listen(port, "127.0.0.1");
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        server.close();
      }
    });
  });

const checkPidDrift = Effect.fn("Doctor.checkPidDrift")(function* (
  paths: LocalDaemon.LocalPaths,
  fix: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const running = yield* LocalDaemon.isLocalDaemonRunning(paths);
  const pidExists = yield* fs.exists(paths.pidFile).pipe(Effect.orElseSucceed(() => false));

  if (running) {
    const pid = yield* fs.readFileString(paths.pidFile).pipe(
      Effect.map((s) => s.trim() || "?"),
      Effect.orElseSucceed(() => "?"),
    );
    const url = yield* fs.readFileString(paths.urlFile).pipe(
      Effect.map((s) => s.trim() || "unknown"),
      Effect.orElseSucceed(() => "unknown"),
    );
    return {
      name: "local-daemon",
      status: "ok",
      detail: `running (pid ${pid}, ${url})`,
    } satisfies DoctorCheck;
  }

  if (pidExists) {
    if (fix) {
      yield* fs.remove(paths.pidFile, { force: true }).pipe(Effect.ignore);
      yield* fs.remove(paths.urlFile, { force: true }).pipe(Effect.ignore);
      return {
        name: "local-daemon",
        status: "ok",
        detail: "removed stale daemon.pid / local.url",
      } satisfies DoctorCheck;
    }
    return {
      name: "local-daemon",
      status: "warn",
      detail: `stale pid file ${paths.pidFile} found but daemon is not running`,
      fix: "run `farm doctor --fix` or `farm daemon start`",
    } satisfies DoctorCheck;
  }

  return {
    name: "local-daemon",
    status: "ok",
    detail: "stopped (auto-starts on demand)",
  } satisfies DoctorCheck;
});

const checkAdb = Effect.fn("Doctor.checkAdb")(function* () {
  const out = yield* runCommandCaptured("adb", ["version"], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isNone(out)) {
    return {
      name: "adb",
      status: "warn",
      detail: "adb not found on PATH",
      fix: "install Android platform-tools if using Android devices",
    } satisfies DoctorCheck;
  }
  if (out.value.exitCode !== 0) {
    return {
      name: "adb",
      status: "warn",
      detail: `adb exited ${out.value.exitCode}: ${out.value.stderr.trim()}`,
      fix: "install Android platform-tools and ensure `adb` is on PATH",
    } satisfies DoctorCheck;
  }
  const first = (out.value.stdout.split(/\r?\n/)[0] ?? "adb present").trim();
  const free = yield* isLoopbackPortAvailable(DEFAULT_ISOLATED_ADB_PORT);
  const portNote = free
    ? `isolated port ${DEFAULT_ISOLATED_ADB_PORT} available`
    : `port ${DEFAULT_ISOLATED_ADB_PORT} in use (likely active farm adb server)`;
  return {
    name: "adb",
    status: "ok",
    detail: `${first}; ${portNote}`,
  } satisfies DoctorCheck;
});

const checkAndroidSdk = Effect.fn("Doctor.checkAndroidSdk")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const sdk = nonEmptyTrimmed(env.ANDROID_HOME) ?? nonEmptyTrimmed(env.ANDROID_SDK_ROOT);
  let emuBin = "emulator";
  if (sdk !== undefined) {
    const candidate = path.join(sdk, "emulator", "emulator");
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      emuBin = candidate;
    }
  }
  const out = yield* runCommandCaptured(emuBin, ["-version"], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isSome(out) && out.value.exitCode === 0) {
    const first = (out.value.stdout.split(/\r?\n/)[0] ?? "emulator present").trim();
    return {
      name: "android-emulator",
      status: "ok",
      detail: sdk !== undefined ? `${first} (ANDROID_HOME=${sdk})` : first,
    } satisfies DoctorCheck;
  }
  return {
    name: "android-emulator",
    status: "skip",
    detail:
      sdk !== undefined
        ? `emulator binary not found under ${sdk}`
        : "ANDROID_HOME not set and `emulator` not on PATH",
    fix: "install Android SDK Emulator and set ANDROID_HOME if using emulators",
  } satisfies DoctorCheck;
});

const checkSimctl = Effect.fn("Doctor.checkSimctl")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return { name: "ios-simctl", status: "skip", detail: "macOS only" } satisfies DoctorCheck;
  }
  const out = yield* runCommandCaptured("xcrun", ["simctl", "list", "runtimes", "-j"], {
    timeout: Duration.seconds(10),
  }).pipe(Effect.option);
  if (Option.isNone(out)) {
    return {
      name: "ios-simctl",
      status: "warn",
      detail: "xcrun not available",
      fix: "install Xcode Command Line Tools",
    } satisfies DoctorCheck;
  }
  if (out.value.exitCode !== 0) {
    return {
      name: "ios-simctl",
      status: "warn",
      detail: `xcrun simctl failed (${out.value.exitCode}): ${out.value.stderr.trim()}`,
      fix: "select Xcode with `sudo xcode-select -s /Applications/Xcode.app`",
    } satisfies DoctorCheck;
  }
  const decoded = decodeSimctlRuntimes(out.value.stdout);
  const iosCount = Result.isSuccess(decoded)
    ? (decoded.success.runtimes ?? []).filter(
        (r) => r.isAvailable === true && r.platform?.toLowerCase() === "ios",
      ).length
    : 0;
  if (iosCount > 0) {
    return {
      name: "ios-simctl",
      status: "ok",
      detail: `${iosCount} available iOS simulator runtime(s)`,
    } satisfies DoctorCheck;
  }
  return {
    name: "ios-simctl",
    status: "warn",
    detail: "xcrun simctl works, but 0 iOS runtimes are installed",
    fix: "install an iOS runtime via `xcodebuild -downloadPlatform iOS`",
  } satisfies DoctorCheck;
});

const checkDevicectl = Effect.fn("Doctor.checkDevicectl")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return { name: "ios-devicectl", status: "skip", detail: "macOS only" } satisfies DoctorCheck;
  }
  const out = yield* runCommandCaptured("xcrun", ["devicectl", "--version"], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isSome(out) && out.value.exitCode === 0) {
    return {
      name: "ios-devicectl",
      status: "ok",
      detail: out.value.stdout.trim(),
    } satisfies DoctorCheck;
  }
  return {
    name: "ios-devicectl",
    status: "warn",
    detail: "xcrun devicectl unavailable (Xcode 15+ required for physical iPhones)",
    fix: "install Xcode 15+ for CoreDevice support",
  } satisfies DoctorCheck;
});

const checkAgentDevice = Effect.fn("Doctor.checkAgentDevice")(function* () {
  const out = yield* runCommandCaptured("agent-device", ["--version"], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isSome(out) && out.value.exitCode === 0) {
    return {
      name: "agent-device",
      status: "ok",
      detail: out.value.stdout.trim(),
    } satisfies DoctorCheck;
  }
  return {
    name: "agent-device",
    status: "warn",
    detail: "agent-device CLI not found on PATH",
    fix: "install `agent-device` if using `--agent-device` proxy leases",
  } satisfies DoctorCheck;
});

const checkSimulatorApp = Effect.fn("Doctor.checkSimulatorApp")(function* (fix: boolean) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return {
      name: "simulator-app-clipboard",
      status: "skip",
      detail: "macOS only",
    } satisfies DoctorCheck;
  }
  const out = yield* runCommandCaptured("pgrep", ["-x", "Simulator"], {
    timeout: Duration.seconds(3),
  }).pipe(Effect.option);
  if (Option.isSome(out) && out.value.exitCode === 0) {
    if (fix) {
      yield* runCommandCaptured(
        "defaults",
        ["write", "com.apple.iphonesimulator", "PasteboardAutomaticSync", "-bool", "false"],
        { timeout: Duration.seconds(5) },
      ).pipe(Effect.ignore);
      return {
        name: "simulator-app-clipboard",
        status: "ok",
        detail: "Simulator.app is running; disabled PasteboardAutomaticSync",
      } satisfies DoctorCheck;
    }
    return {
      name: "simulator-app-clipboard",
      status: "warn",
      detail: "Simulator.app is running and may sync host clipboard into parallel simulators",
      fix: "quit Simulator.app or run `farm doctor --fix` to disable PasteboardAutomaticSync",
    } satisfies DoctorCheck;
  }
  return {
    name: "simulator-app-clipboard",
    status: "ok",
    detail: "Simulator.app not running",
  } satisfies DoctorCheck;
});

const checkFseventsd = Effect.fn("Doctor.checkFseventsd")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return { name: "fseventsd-rss", status: "skip", detail: "macOS only" } satisfies DoctorCheck;
  }
  const out = yield* runCommandCaptured("ps", ["-axo", "rss=,comm="], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isNone(out) || out.value.exitCode !== 0) {
    return {
      name: "fseventsd-rss",
      status: "skip",
      detail: "could not inspect process memory",
    } satisfies DoctorCheck;
  }
  const rss = parseFseventsdRssKib(out.value.stdout);
  if (rss === undefined) {
    return {
      name: "fseventsd-rss",
      status: "ok",
      detail: "fseventsd not observed in ps output",
    } satisfies DoctorCheck;
  }
  if (rss >= FSEVENTSD_WARN_KIB) {
    return {
      name: "fseventsd-rss",
      status: "warn",
      detail: `fseventsd RSS is ${Math.floor(rss / 1024)} MiB (>= 2048 MiB)`,
      fix: "macOS fseventsd may be leaking from simulator churn; restart it with `sudo killall fseventsd`",
    } satisfies DoctorCheck;
  }
  return {
    name: "fseventsd-rss",
    status: "ok",
    detail: `fseventsd RSS is ${Math.floor(rss / 1024)} MiB`,
  } satisfies DoctorCheck;
});

const kibToGib = (kib: number): string => (kib / (1024 * 1024)).toFixed(1);

const checkDiskSpace = Effect.fn("Doctor.checkDiskSpace")(function* (
  paths: LocalDaemon.LocalPaths,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootExists = yield* fs.exists(paths.root).pipe(Effect.orElseSucceed(() => false));
  const target = rootExists ? paths.root : path.dirname(paths.root) || "/";
  const out = yield* runCommandCaptured("df", ["-kP", target], {
    timeout: Duration.seconds(5),
  }).pipe(Effect.option);
  if (Option.isNone(out) || out.value.exitCode !== 0) {
    return {
      name: "disk-space",
      status: "skip",
      detail: "df command unavailable",
    } satisfies DoctorCheck;
  }
  const avail = parseDfAvailKib(out.value.stdout);
  if (avail === undefined) {
    return {
      name: "disk-space",
      status: "skip",
      detail: "could not parse df output",
    } satisfies DoctorCheck;
  }
  if (avail < MIN_DISK_FREE_KIB) {
    return {
      name: "disk-space",
      status: "warn",
      detail: `only ${kibToGib(avail)} GiB free under ${target} (< 10 GiB recommended)`,
      fix: "free disk space or run `farm doctor --purge-orphans` / `farm nuke`",
    } satisfies DoctorCheck;
  }
  return {
    name: "disk-space",
    status: "ok",
    detail: `${kibToGib(avail)} GiB free under ${target}`,
  } satisfies DoctorCheck;
});

const checkBaselines = Effect.fn("Doctor.checkBaselines")(function* (
  paths: LocalDaemon.LocalPaths,
) {
  const result = yield* Baselines.listBaselines(paths).pipe(Effect.result);
  if (Result.isFailure(result)) {
    return {
      name: "baselines",
      status: "warn",
      detail: `could not read baselines: ${result.failure.message}`,
    } satisfies DoctorCheck;
  }
  const list = result.success;
  const stale = list.filter((b) => b.stale).map((b) => b.name);
  if (stale.length === 0) {
    return {
      name: "baselines",
      status: "ok",
      detail: `${list.length} baseline(s), none stale`,
    } satisfies DoctorCheck;
  }
  return {
    name: "baselines",
    status: "warn",
    detail: `${stale.length} stale baseline(s): ${stale.join(", ")}`,
    fix: "re-save stale baselines with `farm baseline save` or remove with `farm baseline rm`",
  } satisfies DoctorCheck;
});

const checkOrphans = Effect.fn("Doctor.checkOrphans")(function* (
  paths: LocalDaemon.LocalPaths,
  purgeOrphans: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<string> = [];
  for (const dir of [paths.seedsDir, path.join(paths.root, "tmp")]) {
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    for (const name of entries) {
      const lower = name.toLowerCase();
      if (lower.endsWith(".tmp") || name.startsWith("orphan-") || name.startsWith("tmp-")) {
        found.push(path.join(dir, name));
      }
    }
  }
  if (found.length === 0) {
    return {
      check: {
        name: "orphans",
        status: "ok",
        detail: "no orphaned staging directories",
      } satisfies DoctorCheck,
      purged: [] as Array<string>,
    };
  }
  if (purgeOrphans) {
    const purged: Array<string> = [];
    for (const p of found) {
      const ok = yield* fs.remove(p, { recursive: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) purged.push(p);
    }
    return {
      check: {
        name: "orphans",
        status: "ok",
        detail: `purged ${purged.length} orphaned path(s)`,
      } satisfies DoctorCheck,
      purged,
    };
  }
  return {
    check: {
      name: "orphans",
      status: "warn",
      detail: `${found.length} orphaned staging path(s) found`,
      fix: "run `farm doctor --purge-orphans` to remove them",
    } satisfies DoctorCheck,
    purged: [] as Array<string>,
  };
});

const checkHub = Effect.fn("Doctor.checkHub")(function* (client: FarmClientShape) {
  const base = client.baseUrl;
  const probe = yield* Effect.all([
    client.whoami().pipe(Effect.result),
    client.status().pipe(Effect.result),
  ]).pipe(Effect.timeoutOption(Duration.seconds(5)));

  if (Option.isNone(probe)) {
    return [
      {
        name: "hub-connectivity",
        status: "warn",
        detail: `${base} timed out after 5s`,
        fix: "check network/Tailscale connectivity or switch with `farm use local`",
      } satisfies DoctorCheck,
    ];
  }

  const [whoRes, statusRes] = probe.value;
  const out: Array<DoctorCheck> = [];
  if (Result.isSuccess(whoRes)) {
    const w = whoRes.success;
    out.push({
      name: "hub-connectivity",
      status: "ok",
      detail: `${base} reachable as ${w.principal} (${w.kind}, admin=${w.admin}, max_leases=${w.limits.max_leases})`,
    });
  } else {
    const err = whoRes.failure;
    if (isUnauthorizedError(err) || farmErrorStatus(err) === 403) {
      out.push({
        name: "hub-connectivity",
        status: "fail",
        detail: `${base} rejected credentials (${farmErrorCode(err)}): ${err.message}`,
        fix: "update credentials with `farm join` or pass `--token` / `FARM_TOKEN`",
      });
    } else {
      out.push({
        name: "hub-connectivity",
        status: "warn",
        detail: `${base} unreachable: ${err.message}`,
        fix: "check network/Tailscale connectivity or switch with `farm use local`",
      });
      return out;
    }
  }

  if (Result.isSuccess(statusRes)) {
    out.push(summarizeHubAgents(statusRes.success));
  } else {
    out.push({
      name: "hub-agents",
      status: "warn",
      detail: `could not inspect hub status: ${statusRes.failure.message}`,
    });
  }
  return out;
});

export interface RunDoctorOptions {
  readonly paths?: LocalDaemon.LocalPaths | undefined;
  readonly fix?: boolean | undefined;
  readonly purgeOrphans?: boolean | undefined;
  readonly hubClient?: FarmClientShape | undefined;
}

export const runDoctor = Effect.fn("Doctor.runDoctor")(function* (options?: RunDoctorOptions) {
  const paths = options?.paths ?? (yield* LocalDaemon.resolveLocalPaths());
  const fix = options?.fix === true;
  const purgeOrphans = options?.purgeOrphans === true;

  const checks: Array<DoctorCheck> = [
    yield* checkPidDrift(paths, fix),
    yield* checkAdb(),
    yield* checkAndroidSdk(),
    yield* checkSimctl(),
    yield* checkDevicectl(),
    yield* checkAgentDevice(),
    yield* checkSimulatorApp(fix),
    yield* checkFseventsd(),
    yield* checkDiskSpace(paths),
    yield* checkBaselines(paths),
  ];

  const orphanRes = yield* checkOrphans(paths, purgeOrphans);
  checks.push(orphanRes.check);

  if (options?.hubClient !== undefined) {
    const hubChecks = yield* checkHub(options.hubClient);
    checks.push(...hubChecks);
  }

  const ok = checks.every((c) => c.status !== "fail");
  return {
    ok,
    checks,
    purged: orphanRes.purged,
  } satisfies DoctorReport;
});
