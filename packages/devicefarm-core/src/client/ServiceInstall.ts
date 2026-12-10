import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ConfigStore from "./ConfigStore.ts";
import * as LocalDaemon from "./LocalDaemon.ts";
import { nonEmptyTrimmed } from "./url.ts";

export const DAEMON_LAUNCHD_LABEL = "io.aislopware.farm.local";
export const DAEMON_SYSTEMD_UNIT_NAME = "farm-local.service";
export const AGENT_LAUNCHD_LABEL = "io.aislopware.farm.agent";
export const AGENT_SYSTEMD_UNIT_NAME = "farm-agent.service";

export class ServiceInstallError extends Schema.TaggedError<ServiceInstallError>()(
  "ServiceInstallError",
  {
    operation: Schema.Literals(["path", "write", "remove", "token", "command"]),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ServiceStatus {
  readonly installed: boolean;
  readonly running: boolean;
  readonly service_path: string | undefined;
  readonly config_path: string | undefined;
  readonly log_file: string | undefined;
  readonly pid: number | undefined;
}

export interface ServiceCommandSpec {
  readonly executable: string;
  readonly prefixArgs?: ReadonlyArray<string> | undefined;
}

export const xmlEscape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const quoteTomlString = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t")}"`;

const quoteTomlStringArray = (items: ReadonlyArray<string>): string =>
  `[${items.map(quoteTomlString).join(", ")}]`;

const formatSystemdExecStart = (args: ReadonlyArray<string>): string =>
  args
    .map((arg, index) => (index === 0 || /[\s"'\\]/.test(arg) ? quoteTomlString(arg) : arg))
    .join(" ");

const formatPlistProgramArguments = (args: ReadonlyArray<string>): string =>
  args.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`).join("\n");

export const renderDaemonLaunchdPlist = (
  command: ServiceCommandSpec,
  paths: LocalDaemon.LocalPaths,
): string => {
  const argv = [
    command.executable,
    ...(command.prefixArgs ?? []),
    "daemon",
    "serve",
    "--data-dir",
    paths.root,
  ];
  const log = xmlEscape(paths.logFile);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    "<dict>\n" +
    "\t<key>Label</key>\n" +
    `\t<string>${DAEMON_LAUNCHD_LABEL}</string>\n` +
    "\t<key>ProgramArguments</key>\n" +
    "\t<array>\n" +
    `${formatPlistProgramArguments(argv)}\n` +
    "\t</array>\n" +
    "\t<key>RunAtLoad</key>\n" +
    "\t<true/>\n" +
    "\t<key>KeepAlive</key>\n" +
    "\t<true/>\n" +
    "\t<key>StandardOutPath</key>\n" +
    `\t<string>${log}</string>\n` +
    "\t<key>StandardErrorPath</key>\n" +
    `\t<string>${log}</string>\n` +
    "</dict>\n" +
    "</plist>\n"
  );
};

export const renderDaemonSystemdUnit = (
  command: ServiceCommandSpec,
  paths: LocalDaemon.LocalPaths,
): string => {
  const argv = [
    command.executable,
    ...(command.prefixArgs ?? []),
    "daemon",
    "serve",
    "--data-dir",
    paths.root,
  ];
  return (
    "[Unit]\n" +
    "Description=farm local embedded device daemon\n" +
    "After=network.target\n" +
    "\n" +
    "[Service]\n" +
    "Type=simple\n" +
    `ExecStart=${formatSystemdExecStart(argv)}\n` +
    "Restart=on-failure\n" +
    "RestartSec=3\n" +
    `StandardOutput=append:${paths.logFile}\n` +
    `StandardError=append:${paths.logFile}\n` +
    "\n" +
    "[Install]\n" +
    "WantedBy=default.target\n"
  );
};

export const renderAgentLaunchdPlist = (
  command: ServiceCommandSpec,
  configPath: string,
  logPath: string,
): string => {
  const argv = [command.executable, ...(command.prefixArgs ?? []), "agent", "--config", configPath];
  const log = xmlEscape(logPath);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    "<dict>\n" +
    "\t<key>Label</key>\n" +
    `\t<string>${AGENT_LAUNCHD_LABEL}</string>\n` +
    "\t<key>ProgramArguments</key>\n" +
    "\t<array>\n" +
    `${formatPlistProgramArguments(argv)}\n` +
    "\t</array>\n" +
    "\t<key>RunAtLoad</key>\n" +
    "\t<true/>\n" +
    "\t<key>KeepAlive</key>\n" +
    "\t<true/>\n" +
    "\t<key>StandardOutPath</key>\n" +
    `\t<string>${log}</string>\n` +
    "\t<key>StandardErrorPath</key>\n" +
    `\t<string>${log}</string>\n` +
    "</dict>\n" +
    "</plist>\n"
  );
};

export const renderAgentSystemdUnit = (command: ServiceCommandSpec, configPath: string): string => {
  const argv = [command.executable, ...(command.prefixArgs ?? []), "agent", "--config", configPath];
  return (
    "[Unit]\n" +
    "Description=farm remote device host agent\n" +
    "After=network-online.target\n" +
    "Wants=network-online.target\n" +
    "\n" +
    "[Service]\n" +
    "Type=simple\n" +
    `ExecStart=${formatSystemdExecStart(argv)}\n` +
    "Restart=always\n" +
    "RestartSec=3\n" +
    "\n" +
    "[Install]\n" +
    "WantedBy=default.target\n"
  );
};

export const parseLaunchctlPid = (stdout: string): number | undefined => {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"PID"')) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 0) continue;
    const digits = trimmed
      .slice(eqIdx + 1)
      .trim()
      .replace(/;$/, "")
      .trim();
    if (/^\d+$/.test(digits)) {
      const pid = Number(digits);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    }
  }
  return undefined;
};

export const normalizeAgentWsBase = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const lower = trimmed.toLowerCase();
  let converted = trimmed;
  if (lower.startsWith("https://")) {
    converted = `wss://${trimmed.slice("https://".length)}`;
  } else if (lower.startsWith("http://")) {
    converted = `ws://${trimmed.slice("http://".length)}`;
  } else if (lower.startsWith("wss://")) {
    converted = `wss://${trimmed.slice("wss://".length)}`;
  } else if (lower.startsWith("ws://")) {
    converted = `ws://${trimmed.slice("ws://".length)}`;
  }
  let base = converted;
  if (base.endsWith("/agent/connect")) {
    base = base.slice(0, -"/agent/connect".length);
  } else if (base.endsWith("/v1/agent/ws")) {
    base = base.slice(0, -"/v1/agent/ws".length);
  }
  return base.replace(/\/+$/, "");
};

export const sanitizeAgentFilename = (agentId: string): string => {
  let out = "";
  let lastDash = false;
  for (const ch of agentId) {
    if (/^[A-Za-z0-9_]$/.test(ch)) {
      out += ch.toLowerCase();
      lastDash = false;
    } else if (!lastDash && out.length > 0) {
      out += "-";
      lastDash = true;
    }
    if (out.length >= 64) break;
  }
  const clean = out.replace(/^-+/, "").replace(/-+$/, "");
  return clean.length === 0 ? "default" : clean;
};

export interface RenderAgentConfigInput {
  readonly hubWsUrl: string;
  readonly agentId: string;
  readonly tokenFile?: string | undefined;
  readonly tokenCommand?: ReadonlyArray<string> | undefined;
  readonly enableAndroid: boolean;
  readonly enableAndroidEmu: boolean;
  readonly enableIos: boolean;
  readonly enableIosSim: boolean;
}

export const renderAgentConfigToml = (input: RenderAgentConfigInput): string => {
  const wsBase = normalizeAgentWsBase(input.hubWsUrl);
  const lines: Array<string> = [
    "# farm host agent configuration",
    `hub = ${quoteTomlString(wsBase)}`,
    `id = ${quoteTomlString(input.agentId.trim())}`,
  ];
  const tokenFile = nonEmptyTrimmed(input.tokenFile);
  if (tokenFile !== undefined) {
    lines.push(`token_file = ${quoteTomlString(tokenFile)}`);
  }
  const hasCmd = input.tokenCommand !== undefined && input.tokenCommand.length > 0;
  if (hasCmd) {
    lines.push(`token_command = ${quoteTomlStringArray(input.tokenCommand)}`);
  }
  if (tokenFile === undefined && !hasCmd) {
    lines.push("# Set either token_file or token_command (never embed plaintext tokens):");
    lines.push('# token_file = "/path/to/agent.token"');
    lines.push('# token_command = ["security", "find-generic-password", "-s", "farm-agent", "-w"]');
  }
  lines.push(
    "",
    "[android]",
    `enabled = ${input.enableAndroid}`,
    "",
    "[android_emu]",
    `enabled = ${input.enableAndroidEmu}`,
    "",
    "[ios]",
    `enabled = ${input.enableIos}`,
    `real = ${input.enableIos}`,
    "vphone = false",
    "",
    "[ios_sim]",
    `enabled = ${input.enableIosSim}`,
  );
  return `${lines.join("\n")}\n`;
};

export interface RenderHubConfigInput {
  readonly listen: string;
  readonly db: string;
  readonly publicUrl?: string | undefined;
  readonly tailnetOnly: boolean;
  readonly adminUser?: string | undefined;
  readonly initialAgentId?: string | undefined;
  readonly initialAgentTokenSha256?: string | undefined;
}

export const renderHubConfigToml = (input: RenderHubConfigInput): string => {
  const lines: Array<string> = [
    "# farm hub configuration (generated by `farm hub init`)",
    `listen = ${quoteTomlString(input.listen.trim())}`,
    `db = ${quoteTomlString(input.db)}`,
    "adb_port_base = 15001",
    `tailnet_only = ${input.tailnetOnly}`,
  ];
  const publicUrl = nonEmptyTrimmed(input.publicUrl);
  if (publicUrl !== undefined) {
    lines.push(`public_url = ${quoteTomlString(publicUrl)}`);
  } else {
    lines.push('# public_url = "https://farm.example.com"');
  }
  lines.push('# proxy_listen = "127.0.0.1:8781"', "", "# Access control & lease defaults");
  const admin = nonEmptyTrimmed(input.adminUser);
  if (admin !== undefined) {
    lines.push(`admins = [${quoteTomlString(admin)}]`);
  } else {
    lines.push('admins = [] # e.g. ["alice@example.com"]');
  }
  lines.push(
    "default_minutes = 60",
    "max_minutes_user = 480",
    "max_minutes_ci = 180",
    "max_leases_user = 2",
    "max_leases_ci = 10",
    "sticky_days = 14",
    "",
    "# Device host agents (hash tokens with `farm hash-token`)",
  );
  const aid = nonEmptyTrimmed(input.initialAgentId);
  const hash = nonEmptyTrimmed(input.initialAgentTokenSha256);
  if (aid !== undefined && hash !== undefined) {
    lines.push(
      "[[agent]]",
      `id = ${quoteTomlString(aid)}`,
      `token_sha256 = ${quoteTomlString(hash)}`,
    );
  } else {
    lines.push(
      "# [[agent]]",
      '# id = "lab-host-1"',
      '# token_sha256 = "<sha256-hex-from-farm-hash-token>"',
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
};

const resolveCurrentCommand = Effect.fnUntraced(function* (
  override?: ServiceCommandSpec,
): Effect.fn.Return<ServiceCommandSpec> {
  if (override !== undefined) return override;
  const executable = yield* HostProcess.ExecutablePath;
  const argv = yield* HostProcess.Arguments;
  const isExe = yield* HostProcess.IsExecutable;
  const prefixArgs = !isExe && argv[1] !== undefined ? [argv[1]] : [];
  return { executable, prefixArgs };
});

export const resolveDaemonServicePath = Effect.fn("ServiceInstall.resolveDaemonServicePath")(
  function* () {
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
    if (home === undefined) {
      return yield* new ServiceInstallError({ operation: "path", reason: "HOME is not set" });
    }
    if (platform === "darwin") {
      return path.join(home, "Library", "LaunchAgents", `${DAEMON_LAUNCHD_LABEL}.plist`);
    }
    const xdg = nonEmptyTrimmed(env.XDG_CONFIG_HOME);
    const base = xdg ?? path.join(home, ".config");
    return path.join(base, "systemd", "user", DAEMON_SYSTEMD_UNIT_NAME);
  },
);

export const resolveAgentServicePath = Effect.fn("ServiceInstall.resolveAgentServicePath")(
  function* () {
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
    if (platform === "darwin") {
      if (home === undefined) {
        return yield* new ServiceInstallError({ operation: "path", reason: "HOME is not set" });
      }
      return path.join(home, "Library", "LaunchAgents", `${AGENT_LAUNCHD_LABEL}.plist`);
    }
    const xdg = nonEmptyTrimmed(env.XDG_CONFIG_HOME);
    const base = xdg ?? (home !== undefined ? path.join(home, ".config") : undefined);
    if (base === undefined) {
      return yield* new ServiceInstallError({
        operation: "path",
        reason: "HOME/XDG_CONFIG_HOME is not set",
      });
    }
    return path.join(base, "systemd", "user", AGENT_SYSTEMD_UNIT_NAME);
  },
);

export const resolveAgentConfigPath = Effect.fn("ServiceInstall.resolveAgentConfigPath")(
  function* () {
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const dir = ConfigStore.resolveConfigDir(env, homeDir, path);
    if (dir === undefined) {
      return yield* new ServiceInstallError({
        operation: "path",
        reason: "cannot determine agent config path (HOME/XDG_CONFIG_HOME not set)",
      });
    }
    return path.join(dir, "agent.toml");
  },
);

export const writeAgentTokenFile = Effect.fn("ServiceInstall.writeAgentTokenFile")(function* (
  agentId: string,
  tokenRaw: string,
) {
  const token = tokenRaw.trim();
  if (token.length === 0) {
    return yield* new ServiceInstallError({
      operation: "token",
      reason: "agent token cannot be empty",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const cfgDir = ConfigStore.resolveConfigDir(env, homeDir, path);
  if (cfgDir === undefined) {
    return yield* new ServiceInstallError({
      operation: "path",
      reason: "cannot determine token directory (HOME/XDG_CONFIG_HOME not set)",
    });
  }
  const tokenDir = path.join(cfgDir, "tokens");
  yield* fs.makeDirectory(tokenDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ServiceInstallError({
          operation: "write",
          reason: `failed to create ${tokenDir}`,
          cause,
        }),
    ),
  );
  yield* fs.chmod(tokenDir, 0o700).pipe(Effect.ignore);
  const filePath = path.join(tokenDir, `agent-${sanitizeAgentFilename(agentId)}.token`);
  yield* ConfigStore.writeFileAtomic(filePath, `${token}\n`, { mode: 0o600 }).pipe(
    Effect.mapError(
      (cause) =>
        new ServiceInstallError({
          operation: "write",
          reason: `failed to write agent token file ${filePath}`,
          cause,
        }),
    ),
  );
  return filePath;
});

const runServiceCtl = Effect.fnUntraced(function* (program: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(program, args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout };
    }),
  ).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "" })));
});

const queryServiceState = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  installed: boolean,
  launchdLabel: string,
  systemdUnit: string,
) {
  if (!installed) {
    return { running: false, pid: undefined as number | undefined };
  }
  if (platform === "darwin") {
    const out = yield* runServiceCtl("launchctl", ["list", launchdLabel]);
    if (out.exitCode !== 0) {
      return { running: false, pid: undefined as number | undefined };
    }
    const pid = parseLaunchctlPid(out.stdout);
    return { running: pid !== undefined, pid };
  }
  const active = yield* runServiceCtl("systemctl", ["--user", "is-active", systemdUnit]);
  if (active.exitCode !== 0) {
    return { running: false, pid: undefined as number | undefined };
  }
  const mainPid = yield* runServiceCtl("systemctl", [
    "--user",
    "show",
    "-p",
    "MainPID",
    "--value",
    systemdUnit,
  ]);
  const raw = mainPid.stdout.trim();
  const pid = /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : undefined;
  return { running: true, pid };
});

export const installDaemonService = Effect.fn("ServiceInstall.installDaemonService")(function* (
  paths: LocalDaemon.LocalPaths,
  options?: { readonly command?: ServiceCommandSpec | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const target = yield* resolveDaemonServicePath();
  const cmd = yield* resolveCurrentCommand(options?.command);

  const parent = path.dirname(target);
  yield* fs
    .makeDirectory(parent, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ServiceInstallError({ operation: "write", reason: `create ${parent}`, cause }),
      ),
    );
  yield* fs
    .makeDirectory(paths.root, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ServiceInstallError({ operation: "write", reason: `create ${paths.root}`, cause }),
      ),
    );

  const body =
    platform === "darwin"
      ? renderDaemonLaunchdPlist(cmd, paths)
      : renderDaemonSystemdUnit(cmd, paths);

  yield* fs
    .writeFileString(target, body)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ServiceInstallError({ operation: "write", reason: `write ${target}`, cause }),
      ),
    );

  if (platform === "darwin") {
    yield* runServiceCtl("launchctl", ["unload", target]);
    yield* runServiceCtl("launchctl", ["load", "-w", target]);
  } else {
    yield* runServiceCtl("systemctl", ["--user", "daemon-reload"]);
    yield* runServiceCtl("systemctl", ["--user", "enable", "--now", DAEMON_SYSTEMD_UNIT_NAME]);
  }
  return target;
});

export const uninstallDaemonService = Effect.fn("ServiceInstall.uninstallDaemonService")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const target = yield* resolveDaemonServicePath();
    const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return false;

    if (platform === "darwin") {
      yield* runServiceCtl("launchctl", ["unload", "-w", target]);
    } else {
      yield* runServiceCtl("systemctl", ["--user", "disable", "--now", DAEMON_SYSTEMD_UNIT_NAME]);
    }
    yield* fs
      .remove(target)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ServiceInstallError({ operation: "remove", reason: `remove ${target}`, cause }),
        ),
      );
    if (platform !== "darwin") {
      yield* runServiceCtl("systemctl", ["--user", "daemon-reload"]);
    }
    return true;
  },
);

export const getDaemonServiceStatus = Effect.fn("ServiceInstall.getDaemonServiceStatus")(function* (
  paths?: LocalDaemon.LocalPaths,
) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const localPaths = paths ?? (yield* LocalDaemon.resolveLocalPaths());
  const servicePath = yield* resolveDaemonServicePath().pipe(Effect.orElseSucceed(() => undefined));
  const installed =
    servicePath !== undefined
      ? yield* fs.exists(servicePath).pipe(Effect.orElseSucceed(() => false))
      : false;
  const state = yield* queryServiceState(
    platform,
    installed,
    DAEMON_LAUNCHD_LABEL,
    DAEMON_SYSTEMD_UNIT_NAME,
  );
  return {
    installed,
    running: state.running,
    service_path: servicePath,
    config_path: undefined,
    log_file: localPaths.logFile,
    pid: state.pid,
  } satisfies ServiceStatus;
});

export const installAgentService = Effect.fn("ServiceInstall.installAgentService")(function* (
  configPath: string,
  options?: {
    readonly command?: ServiceCommandSpec | undefined;
    readonly logFile?: string | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const target = yield* resolveAgentServicePath();
  const cmd = yield* resolveCurrentCommand(options?.command);

  const parent = path.dirname(target);
  yield* fs
    .makeDirectory(parent, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ServiceInstallError({ operation: "write", reason: `create ${parent}`, cause }),
      ),
    );

  let body: string;
  if (platform === "darwin") {
    const localPaths = yield* LocalDaemon.resolveLocalPaths();
    const logPath = options?.logFile ?? path.join(localPaths.root, "agent.log");
    const logParent = path.dirname(logPath);
    yield* fs
      .makeDirectory(logParent, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ServiceInstallError({ operation: "write", reason: `create ${logParent}`, cause }),
        ),
      );
    body = renderAgentLaunchdPlist(cmd, configPath, logPath);
  } else {
    body = renderAgentSystemdUnit(cmd, configPath);
  }

  yield* fs
    .writeFileString(target, body)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ServiceInstallError({ operation: "write", reason: `write ${target}`, cause }),
      ),
    );

  if (platform === "darwin") {
    yield* runServiceCtl("launchctl", ["unload", target]);
    yield* runServiceCtl("launchctl", ["load", "-w", target]);
  } else {
    yield* runServiceCtl("systemctl", ["--user", "daemon-reload"]);
    yield* runServiceCtl("systemctl", ["--user", "enable", "--now", AGENT_SYSTEMD_UNIT_NAME]);
  }
  return target;
});

export const uninstallAgentService = Effect.fn("ServiceInstall.uninstallAgentService")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const target = yield* resolveAgentServicePath();
    const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return false;

    if (platform === "darwin") {
      yield* runServiceCtl("launchctl", ["unload", "-w", target]);
    } else {
      yield* runServiceCtl("systemctl", ["--user", "disable", "--now", AGENT_SYSTEMD_UNIT_NAME]);
    }
    yield* fs
      .remove(target)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ServiceInstallError({ operation: "remove", reason: `remove ${target}`, cause }),
        ),
      );
    if (platform !== "darwin") {
      yield* runServiceCtl("systemctl", ["--user", "daemon-reload"]);
    }
    return true;
  },
);

export const getAgentServiceStatus = Effect.fn("ServiceInstall.getAgentServiceStatus")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const servicePath = yield* resolveAgentServicePath().pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const installed =
      servicePath !== undefined
        ? yield* fs.exists(servicePath).pipe(Effect.orElseSucceed(() => false))
        : false;
    const cfgCandidate = yield* resolveAgentConfigPath().pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const configPath =
      cfgCandidate !== undefined &&
      (yield* fs.exists(cfgCandidate).pipe(Effect.orElseSucceed(() => false)))
        ? cfgCandidate
        : undefined;
    const localPaths = yield* LocalDaemon.resolveLocalPaths();
    const logFile = platform === "darwin" ? path.join(localPaths.root, "agent.log") : undefined;
    const state = yield* queryServiceState(
      platform,
      installed,
      AGENT_LAUNCHD_LABEL,
      AGENT_SYSTEMD_UNIT_NAME,
    );

    return {
      installed,
      running: state.running,
      service_path: servicePath,
      config_path: configPath,
      log_file: logFile,
      pid: state.pid,
    } satisfies ServiceStatus;
  },
);
