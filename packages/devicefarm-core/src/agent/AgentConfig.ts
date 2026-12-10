import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import { LeaseMode } from "@onicode/devicefarm-contracts/domain";

import * as CommandRunner from "./CommandRunner.ts";

const withDefault = <S extends Schema.Constraint>(schema: S, value: S["Encoded"]) =>
  Schema.withDecodingDefault<S>(Effect.succeed(value))(schema);

const Strings = Schema.Array(Schema.String);
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff }));

export const AndroidConfig = Schema.Struct({
  enabled: withDefault(Schema.Boolean, true),
  /** Serial globs left out of the farm. */
  exclude: withDefault(Strings, []),
  /** Exact package names force-stopped when a lease ends. */
  stop_on_release: withDefault(Strings, []),
  /** Uninstall packages installed during the lease. */
  clean_apps_on_release: withDefault(Schema.Boolean, false),
  /** Include `ip:port` network transports, not only USB. */
  network_devices: withDefault(Schema.Boolean, false),
  /** An `adb` binary to run instead of speaking the adb host protocol directly. */
  adb_bin: Schema.optionalKey(Schema.String),
});
export type AndroidConfig = typeof AndroidConfig.Type;

export const AndroidEmuConfig = Schema.Struct({
  enabled: withDefault(Schema.Boolean, true),
  adb_bin: Schema.optionalKey(Schema.String),
  emulator_bin: Schema.optionalKey(Schema.String),
  /** The private adb server for emulators; 5037 belongs to the host and is refused. */
  adb_server_port: withDefault(Port, 5038),
  avd_home: Schema.optionalKey(Schema.String),
  crash_db_dir: Schema.optionalKey(Schema.String),
  headless: withDefault(Schema.Boolean, true),
  gpu: withDefault(Schema.String, "auto"),
  audio: withDefault(Schema.Boolean, false),
  boot_animation: withDefault(Schema.Boolean, false),
  cores: Schema.optionalKey(Schema.Int),
  boot_timeout_secs: withDefault(Schema.Int, 300),
  /** Also list AVDs and emulators already on the shared adb server. */
  adopt_existing: withDefault(Schema.Boolean, true),
  exclude: withDefault(Strings, []),
});
export type AndroidEmuConfig = typeof AndroidEmuConfig.Type;

export const IosConfig = Schema.Struct({
  enabled: withDefault(Schema.Boolean, true),
  real: withDefault(Schema.Boolean, true),
  vphone: withDefault(Schema.Boolean, true),
  /** Holds `bin/` and `state/`; defaults to `~/vphone`. */
  vphone_home: Schema.optionalKey(Schema.String),
  /** Defaults to `~/.vphone/machines`. */
  vphone_machines: Schema.optionalKey(Schema.String),
  exclude: withDefault(Strings, []),
  /** Command prefix for `vphone-up`/`vphone-down`; the script call is passed as one argument. */
  vphone_wrapper: withDefault(Strings, []),
  clean_apps_on_release: withDefault(Schema.Boolean, false),
});
export type IosConfig = typeof IosConfig.Type;

export const IosSimConfig = Schema.Struct({
  enabled: withDefault(Schema.Boolean, true),
  /** A CoreSimulator device set (`--set`); Xcode's default set when absent. */
  device_set: Schema.optionalKey(Schema.String),
  default_mode: withDefault(LeaseMode, "full"),
  /** Slim categories to disable; all 16 when empty. */
  slim_categories: withDefault(Strings, []),
  slim_include: withDefault(Strings, []),
  slim_exclude: withDefault(Strings, []),
  mute_audio: withDefault(Schema.Boolean, true),
  disable_pasteboard_sync: withDefault(Schema.Boolean, true),
  headless: withDefault(Schema.Boolean, true),
  ephemeral_default: withDefault(Schema.Boolean, false),
  overrides_root: Schema.optionalKey(Schema.String),
  baselines_dir: Schema.optionalKey(Schema.String),
  /** The farm-owned set that holds ephemeral clones; defaults to `~/.farm/ios/ephemeral`. */
  clone_set: Schema.optionalKey(Schema.String),
  exclude: withDefault(Strings, []),
  boot_timeout_secs: withDefault(Schema.Int, 300),
});
export type IosSimConfig = typeof IosSimConfig.Type;

export const AgentDeviceConfig = Schema.Struct({
  bin: Schema.String,
  /** Where the proxy's node_modules live. */
  cwd: Schema.optionalKey(Schema.String),
  /** PATH for the proxy, node first. */
  path: Schema.String,
  /** Prepended to PATH for virtual iOS devices (vphone xcodebuild/xcrun shims). */
  virtual_path_prefix: Schema.optionalKey(Schema.String),
  state_root: Schema.String,
  log_dir: Schema.String,
  port_base: withDefault(Port, 4800),
  env: withDefault(Schema.Record(Schema.String, Schema.String), {}),
  /** Environment overrides applied only for virtual iOS (`vphone`) devices. */
  virtual_env: withDefault(Schema.Record(Schema.String, Schema.String), {}),
});
export type AgentDeviceConfig = typeof AgentDeviceConfig.Type;

export const AgentConfig = Schema.Struct({
  /** `ws://hub:8780` or `wss://…`. */
  hub: Schema.String,
  id: Schema.String,
  token: Schema.optionalKey(Schema.String),
  /** May use `${CREDENTIALS_DIRECTORY}` (systemd `LoadCredentialEncrypted`). */
  token_file: Schema.optionalKey(Schema.String),
  /** A command that prints the token. */
  token_command: Schema.optionalKey(Strings),
  android: Schema.optionalKey(AndroidConfig),
  android_emu: Schema.optionalKey(AndroidEmuConfig),
  ios: Schema.optionalKey(IosConfig),
  ios_sim: Schema.optionalKey(IosSimConfig),
  agent_device: Schema.optionalKey(AgentDeviceConfig),
  /** Appended to every device this agent reports. */
  tags: withDefault(Strings, []),
  /** Paths sampled for disk telemetry; `/` when empty. */
  health_disk_paths: withDefault(Strings, []),
});
export type AgentConfig = typeof AgentConfig.Type;

export class AgentConfigError extends Schema.TaggedError<AgentConfigError>()("AgentConfigError", {
  reason: Schema.Literals(["toml", "schema"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.reason === "toml" ? "Agent config is not valid TOML." : "Agent config is invalid.";
  }
}

export class AgentTokenError extends Schema.TaggedError<AgentTokenError>()("AgentTokenError", {
  source: Schema.Literals(["missing", "token", "token_file", "token_command"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.source) {
      case "missing":
        return "Agent config needs token, token_file or token_command.";
      case "token":
        return "Agent token is empty.";
      case "token_file":
        return "Could not read the agent token file.";
      case "token_command":
        return "The agent token_command failed.";
    }
  }
}

const decodeConfig = Schema.decodeUnknownEffect(AgentConfig);

export const decodeToml = Effect.fn("AgentConfig.decodeToml")(function* (text: string) {
  const raw = yield* Effect.try({
    try: () => parseToml(text),
    catch: (cause) => new AgentConfigError({ reason: "toml", cause }),
  });
  return yield* decodeConfig(raw).pipe(
    Effect.mapError((cause) => new AgentConfigError({ reason: "schema", cause })),
  );
});

/** `${CREDENTIALS_DIRECTORY}` is systemd's `LoadCredential` directory. */
export const credentialPath = (path: string, env: NodeJS.ProcessEnv = globalThis.process.env) =>
  path.replaceAll("${CREDENTIALS_DIRECTORY}", env.CREDENTIALS_DIRECTORY ?? "");

export const homeDir = (env: NodeJS.ProcessEnv = globalThis.process.env): string => env.HOME ?? "/";

export const resolveToken = Effect.fn("AgentConfig.resolveToken")(function* (config: AgentConfig) {
  const env = yield* HostProcess.Environment;
  const nonEmpty = (token: string, source: AgentTokenError["source"]) =>
    token.trim() === ""
      ? Effect.fail(new AgentTokenError({ source }))
      : Effect.succeed(token.trim());
  if (config.token !== undefined) return yield* nonEmpty(config.token, "token");
  if (config.token_file !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs
      .readFileString(credentialPath(config.token_file, env))
      .pipe(Effect.mapError((cause) => new AgentTokenError({ source: "token_file", cause })));
    return yield* nonEmpty(text, "token_file");
  }
  const [program, ...args] = config.token_command ?? [];
  if (program === undefined) return yield* new AgentTokenError({ source: "missing" });
  const runner = yield* CommandRunner.CommandRunner;
  const output = yield* runner
    .run({ program, args, timeout: "30 seconds" })
    .pipe(Effect.mapError((cause) => new AgentTokenError({ source: "token_command", cause })));
  if (!CommandRunner.succeeded(output)) {
    return yield* new AgentTokenError({
      source: "token_command",
      cause: CommandRunner.stderrText(output).trim(),
    });
  }
  return yield* nonEmpty(CommandRunner.stdoutText(output), "token_command");
});
