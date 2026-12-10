import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Toml from "smol-toml";

import { deriveHubName, nonEmptyTrimmed, normalizeHubUrl, validateHubName } from "./url.ts";

export const HubProfile = Schema.Struct({
  url: Schema.String,
  token: Schema.optionalKey(Schema.String),
  token_file: Schema.optionalKey(Schema.String),
  token_command: Schema.optionalKey(Schema.Array(Schema.String)),
  label: Schema.optionalKey(Schema.String),
});
export type HubProfile = typeof HubProfile.Type;

export const FarmConfig = Schema.Struct({
  current: Schema.optionalKey(Schema.String),
  hubs: Schema.optionalKey(Schema.Record(Schema.String, HubProfile)),
  hub: Schema.optionalKey(Schema.String),
  token: Schema.optionalKey(Schema.String),
  token_file: Schema.optionalKey(Schema.String),
  theme: Schema.optionalKey(Schema.String),
  refresh_secs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  default_minutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export interface FarmConfigModel {
  readonly current?: string | undefined;
  readonly hubs: Readonly<Record<string, HubProfile>>;
  readonly hub?: string | undefined;
  readonly token?: string | undefined;
  readonly token_file?: string | undefined;
  readonly theme?: string | undefined;
  readonly refresh_secs?: number | undefined;
  readonly default_minutes?: number | undefined;
}

export const EMPTY_FARM_CONFIG: FarmConfigModel = {
  hubs: {},
};

export const CONFIG_SETTING_KEYS = ["theme", "refresh_secs", "default_minutes", "current"] as const;
export type ConfigSettingKey = (typeof CONFIG_SETTING_KEYS)[number];

export class ConfigIoError extends Schema.TaggedError<ConfigIoError>()("ConfigIoError", {
  operation: Schema.Literals(["path", "read", "parse", "serialize", "write"]),
  path: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.path !== undefined
      ? `Config ${this.operation} failed at ${this.path}`
      : `Config ${this.operation} failed`;
  }
}

export class ConfigValidationError extends Schema.TaggedError<ConfigValidationError>()(
  "ConfigValidationError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type ConfigStoreError = ConfigIoError | ConfigValidationError;

const decodeFarmConfigSchema = Schema.decodeUnknownResult(FarmConfig);
const utf8Encoder = new TextEncoder();

let atomicTmpSeq = 0;

export const resolveConfigDir = (
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  path: Path.Path,
): string | undefined => {
  const xdg = nonEmptyTrimmed(env.XDG_CONFIG_HOME);
  if (xdg !== undefined) {
    return path.join(xdg, "farm");
  }
  const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
  if (home !== undefined) {
    return path.join(home, ".config", "farm");
  }
  return undefined;
};

export const resolveConfigPath = (
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  path: Path.Path,
): string | undefined => {
  const dir = resolveConfigDir(env, homeDir, path);
  return dir === undefined ? undefined : path.join(dir, "config.toml");
};

export const expandCredentialPath = (
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  path: Path.Path,
): string => {
  const credDir = env.CREDENTIALS_DIRECTORY ?? "";
  const expanded = raw.replaceAll("${CREDENTIALS_DIRECTORY}", credDir);
  if (expanded.startsWith("~/")) {
    const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
    if (home !== undefined) {
      return path.join(home, expanded.slice(2));
    }
  }
  return expanded;
};

export const parseFarmConfig = (raw: string): Result.Result<FarmConfigModel, string> => {
  let parsed: unknown;
  try {
    parsed = Toml.parse(raw);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
  const decoded = decodeFarmConfigSchema(parsed);
  if (Result.isFailure(decoded)) {
    return Result.fail(decoded.failure.message);
  }
  const cfg = decoded.success;
  return Result.succeed({
    ...(cfg.current !== undefined ? { current: cfg.current } : {}),
    hubs: cfg.hubs ?? {},
    ...(cfg.hub !== undefined ? { hub: cfg.hub } : {}),
    ...(cfg.token !== undefined ? { token: cfg.token } : {}),
    ...(cfg.token_file !== undefined ? { token_file: cfg.token_file } : {}),
    ...(cfg.theme !== undefined ? { theme: cfg.theme } : {}),
    ...(cfg.refresh_secs !== undefined ? { refresh_secs: cfg.refresh_secs } : {}),
    ...(cfg.default_minutes !== undefined ? { default_minutes: cfg.default_minutes } : {}),
  });
};

const stripProfile = (profile: HubProfile): Record<string, unknown> => ({
  url: profile.url,
  ...(profile.token !== undefined ? { token: profile.token } : {}),
  ...(profile.token_file !== undefined ? { token_file: profile.token_file } : {}),
  ...(profile.token_command !== undefined ? { token_command: [...profile.token_command] } : {}),
  ...(profile.label !== undefined ? { label: profile.label } : {}),
});

const sortHubEntries = (
  hubs: Readonly<Record<string, HubProfile>>,
): Record<string, Record<string, unknown>> => {
  const sorted: Record<string, Record<string, unknown>> = {};
  for (const key of Object.keys(hubs).sort()) {
    const profile = hubs[key];
    if (profile !== undefined) {
      sorted[key] = stripProfile(profile);
    }
  }
  return sorted;
};

export const stringifyFarmConfig = (cfg: FarmConfigModel): Result.Result<string, string> => {
  const hubs = sortHubEntries(cfg.hubs);
  const plain: Record<string, unknown> = {
    ...(cfg.current !== undefined ? { current: cfg.current } : {}),
    ...(cfg.hub !== undefined ? { hub: cfg.hub } : {}),
    ...(cfg.token !== undefined ? { token: cfg.token } : {}),
    ...(cfg.token_file !== undefined ? { token_file: cfg.token_file } : {}),
    ...(cfg.theme !== undefined ? { theme: cfg.theme } : {}),
    ...(cfg.refresh_secs !== undefined ? { refresh_secs: cfg.refresh_secs } : {}),
    ...(cfg.default_minutes !== undefined ? { default_minutes: cfg.default_minutes } : {}),
    ...(Object.keys(hubs).length > 0 ? { hubs } : {}),
  };
  try {
    const body = Toml.stringify(plain);
    return Result.succeed(body.length === 0 || body.endsWith("\n") ? body : `${body}\n`);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
};

export const maskConfig = (cfg: FarmConfigModel): FarmConfigModel => {
  const maskedHubs: Record<string, HubProfile> = {};
  for (const key of Object.keys(cfg.hubs).sort()) {
    const prof = cfg.hubs[key];
    if (prof !== undefined) {
      maskedHubs[key] = {
        ...prof,
        ...(prof.token !== undefined ? { token: "***" } : {}),
      };
    }
  }
  return {
    ...cfg,
    ...(cfg.token !== undefined ? { token: "***" } : {}),
    hubs: maskedHubs,
  };
};

export const maskedConfigJson = (cfg: FarmConfigModel): Record<string, unknown> => {
  const masked = maskConfig(cfg);
  const hubs: Record<string, Record<string, unknown>> = {};
  for (const [name, profile] of Object.entries(masked.hubs)) {
    hubs[name] = stripProfile(profile);
  }
  return {
    ...(masked.current !== undefined ? { current: masked.current } : {}),
    ...(Object.keys(hubs).length > 0 ? { hubs } : {}),
    ...(masked.hub !== undefined ? { hub: masked.hub } : {}),
    ...(masked.token !== undefined ? { token: masked.token } : {}),
    ...(masked.token_file !== undefined ? { token_file: masked.token_file } : {}),
    ...(masked.theme !== undefined ? { theme: masked.theme } : {}),
    ...(masked.refresh_secs !== undefined ? { refresh_secs: masked.refresh_secs } : {}),
    ...(masked.default_minutes !== undefined ? { default_minutes: masked.default_minutes } : {}),
  };
};

export const activeProfileName = (cfg: FarmConfigModel): string => {
  const curr = nonEmptyTrimmed(cfg.current);
  if (curr !== undefined) {
    if (curr.toLowerCase() === "local") return "local";
    if (Object.hasOwn(cfg.hubs, curr)) return curr;
  }
  const legacy = nonEmptyTrimmed(cfg.hub);
  if (legacy !== undefined) return deriveHubName(legacy);
  return "local";
};

export interface JoinHubInput {
  readonly url: string;
  readonly name?: string | undefined;
  readonly token?: string | undefined;
  readonly token_file?: string | undefined;
  readonly token_command?: ReadonlyArray<string> | undefined;
  readonly label?: string | undefined;
  readonly noUse?: boolean | undefined;
}

export const applyJoinHub = (
  cfg: FarmConfigModel,
  input: JoinHubInput,
): Result.Result<
  { readonly name: string; readonly config: FarmConfigModel },
  ConfigValidationError
> => {
  const normalizedUrl = normalizeHubUrl(input.url);
  if (Result.isFailure(normalizedUrl)) {
    return Result.fail(new ConfigValidationError({ reason: normalizedUrl.failure }));
  }
  const rawName = nonEmptyTrimmed(input.name) ?? deriveHubName(normalizedUrl.success);
  const validName = validateHubName(rawName);
  if (Result.isFailure(validName)) {
    return Result.fail(new ConfigValidationError({ reason: validName.failure }));
  }
  const token = nonEmptyTrimmed(input.token);
  const tokenFile = nonEmptyTrimmed(input.token_file);
  const tokenCommand =
    input.token_command !== undefined && input.token_command.length > 0
      ? [...input.token_command]
      : undefined;
  const label = nonEmptyTrimmed(input.label);

  const profile: HubProfile = {
    url: normalizedUrl.success,
    ...(token !== undefined ? { token } : {}),
    ...(tokenFile !== undefined ? { token_file: tokenFile } : {}),
    ...(tokenCommand !== undefined ? { token_command: tokenCommand } : {}),
    ...(label !== undefined ? { label } : {}),
  };

  return Result.succeed({
    name: validName.success,
    config: {
      ...cfg,
      hubs: {
        ...cfg.hubs,
        [validName.success]: profile,
      },
      ...(input.noUse === true ? {} : { current: validName.success }),
    },
  });
};

export const applyUseHub = (
  cfg: FarmConfigModel,
  target: string,
): Result.Result<
  { readonly target: string; readonly config: FarmConfigModel },
  ConfigValidationError
> => {
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return Result.fail(new ConfigValidationError({ reason: "hub target cannot be empty" }));
  }
  if (trimmed.toLowerCase() === "local") {
    return Result.succeed({
      target: "local",
      config: { ...cfg, current: "local" },
    });
  }
  if (!Object.hasOwn(cfg.hubs, trimmed)) {
    return Result.fail(
      new ConfigValidationError({
        reason: `unknown hub profile \`${trimmed}\` (run \`farm hub list\` to see configured profiles)`,
      }),
    );
  }
  return Result.succeed({
    target: trimmed,
    config: { ...cfg, current: trimmed },
  });
};

export const applyLeaveHub = (
  cfg: FarmConfigModel,
  options?: { readonly name?: string | undefined; readonly remove?: boolean | undefined },
): Result.Result<
  { readonly removed: string | undefined; readonly config: FarmConfigModel },
  ConfigValidationError
> => {
  if (options?.remove !== true) {
    return Result.succeed({
      removed: undefined,
      config: { ...cfg, current: "local" },
    });
  }
  const target = nonEmptyTrimmed(options.name) ?? nonEmptyTrimmed(cfg.current);
  if (target === undefined || target.toLowerCase() === "local") {
    return Result.fail(
      new ConfigValidationError({
        reason: "no remote hub profile specified or active to remove",
      }),
    );
  }
  if (!Object.hasOwn(cfg.hubs, target)) {
    return Result.fail(
      new ConfigValidationError({
        reason: `unknown hub profile \`${target}\``,
      }),
    );
  }
  const nextHubs: Record<string, HubProfile> = {};
  for (const [key, value] of Object.entries(cfg.hubs)) {
    if (key !== target) nextHubs[key] = value;
  }
  const nextCurrent = cfg.current === target ? "local" : cfg.current;
  return Result.succeed({
    removed: target,
    config: {
      ...cfg,
      hubs: nextHubs,
      ...(nextCurrent !== undefined ? { current: nextCurrent } : {}),
    },
  });
};

export const applySetConfig = (
  cfg: FarmConfigModel,
  key: string,
  value: string,
): Result.Result<FarmConfigModel, ConfigValidationError> => {
  const trimmed = value.trim();
  switch (key) {
    case "theme": {
      if (trimmed.length === 0) {
        return Result.fail(new ConfigValidationError({ reason: "theme cannot be empty" }));
      }
      return Result.succeed({ ...cfg, theme: trimmed });
    }
    case "refresh_secs": {
      if (!/^\d+$/.test(trimmed)) {
        return Result.fail(
          new ConfigValidationError({
            reason: `refresh_secs must be a positive integer, got \`${value}\``,
          }),
        );
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return Result.fail(
          new ConfigValidationError({
            reason: `refresh_secs must be a positive integer, got \`${value}\``,
          }),
        );
      }
      return Result.succeed({ ...cfg, refresh_secs: parsed });
    }
    case "default_minutes": {
      if (!/^\d+$/.test(trimmed)) {
        return Result.fail(
          new ConfigValidationError({
            reason: `default_minutes must be a positive integer, got \`${value}\``,
          }),
        );
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return Result.fail(
          new ConfigValidationError({
            reason: `default_minutes must be a positive integer, got \`${value}\``,
          }),
        );
      }
      return Result.succeed({ ...cfg, default_minutes: parsed });
    }
    case "current": {
      const used = applyUseHub(cfg, trimmed);
      return Result.isSuccess(used)
        ? Result.succeed(used.success.config)
        : Result.fail(used.failure);
    }
    default:
      return Result.fail(
        new ConfigValidationError({
          reason: `unknown config key \`${key}\` (allowed: ${CONFIG_SETTING_KEYS.join(", ")})`,
        }),
      );
  }
};

export const applyUnsetConfig = (
  cfg: FarmConfigModel,
  key: string,
): Result.Result<FarmConfigModel, ConfigValidationError> => {
  switch (key) {
    case "theme": {
      const { theme: _theme, ...rest } = cfg;
      return Result.succeed(rest);
    }
    case "refresh_secs": {
      const { refresh_secs: _refresh, ...rest } = cfg;
      return Result.succeed(rest);
    }
    case "default_minutes": {
      const { default_minutes: _mins, ...rest } = cfg;
      return Result.succeed(rest);
    }
    case "current": {
      const { current: _current, ...rest } = cfg;
      return Result.succeed(rest);
    }
    default:
      return Result.fail(
        new ConfigValidationError({
          reason: `unknown config key \`${key}\` (allowed: ${CONFIG_SETTING_KEYS.join(", ")})`,
        }),
      );
  }
};

/**
 * Atomic file write: create temp with exclusive `wx`, write all bytes, fsync, optional chmod,
 * then atomic rename; cleans up the temp file on any failure.
 */
export const writeFileAtomic = Effect.fn("ConfigStore.writeFileAtomic")(function* (
  targetPath: string,
  content: string,
  options?: { readonly mode?: number | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(targetPath);
  if (parent.length > 0 && parent !== ".") {
    yield* fs
      .makeDirectory(parent, { recursive: true })
      .pipe(
        Effect.mapError((cause) => new ConfigIoError({ operation: "write", path: parent, cause })),
      );
  }
  const now = yield* Clock.currentTimeMillis;
  const seq = ++atomicTmpSeq;
  const fileName = path.basename(targetPath) || "file";
  const tmpPath = path.join(parent, `.${fileName}.tmp.${now}.${seq}`);
  const mode = options?.mode;
  const bytes = utf8Encoder.encode(content);

  const writeAndRename = Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(tmpPath, {
          flag: "wx",
          ...(mode !== undefined ? { mode } : {}),
        });
        yield* handle.writeAll(bytes);
        yield* handle.sync.pipe(Effect.ignore);
      }),
    );
    if (mode !== undefined) {
      yield* fs.chmod(tmpPath, mode);
    }
    yield* fs.rename(tmpPath, targetPath);
  });

  yield* writeAndRename.pipe(
    Effect.tapError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
    Effect.mapError((cause) => new ConfigIoError({ operation: "write", path: targetPath, cause })),
  );
});

export const runTokenCommand = Effect.fn("ConfigStore.runTokenCommand")(function* (
  command: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const program = command[0];
  if (program === undefined || program.trim().length === 0) return undefined;
  const args = command.slice(1);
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
      if (Number(exitCode) !== 0) return undefined;
      return nonEmptyTrimmed(stdout);
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));
});

const readTrimmedFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.map((content) => nonEmptyTrimmed(content)),
    Effect.orElseSucceed(() => undefined),
  );
});

export const resolveProfileToken = Effect.fn("ConfigStore.resolveProfileToken")(function* (
  profile: HubProfile,
) {
  const direct = nonEmptyTrimmed(profile.token);
  if (direct !== undefined) return direct;

  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;

  const tokenFile = nonEmptyTrimmed(profile.token_file);
  if (tokenFile !== undefined) {
    const resolved = expandCredentialPath(tokenFile, env, homeDir, path);
    const fromFile = yield* readTrimmedFile(resolved);
    if (fromFile !== undefined) return fromFile;
  }

  if (profile.token_command !== undefined && profile.token_command.length > 0) {
    const fromCmd = yield* runTokenCommand(profile.token_command);
    if (fromCmd !== undefined) return fromCmd;
  }

  return undefined;
});

export const resolveLegacyToken = Effect.fn("ConfigStore.resolveLegacyToken")(function* (
  cfg: FarmConfigModel,
) {
  const direct = nonEmptyTrimmed(cfg.token);
  if (direct !== undefined) return direct;

  const tokenFile = nonEmptyTrimmed(cfg.token_file);
  if (tokenFile !== undefined) {
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const resolved = expandCredentialPath(tokenFile, env, homeDir, path);
    const fromFile = yield* readTrimmedFile(resolved);
    if (fromFile !== undefined) return fromFile;
  }

  return undefined;
});

export class ConfigStore extends Context.Service<
  ConfigStore,
  {
    readonly configPath: Effect.Effect<string, ConfigIoError>;
    readonly loadFrom: (filePath: string) => Effect.Effect<FarmConfigModel, ConfigIoError>;
    readonly load: Effect.Effect<FarmConfigModel, ConfigIoError>;
    readonly saveTo: (filePath: string, cfg: FarmConfigModel) => Effect.Effect<void, ConfigIoError>;
    readonly save: (cfg: FarmConfigModel) => Effect.Effect<string, ConfigIoError>;
    readonly joinHub: (
      input: JoinHubInput,
    ) => Effect.Effect<
      { readonly name: string; readonly path: string; readonly config: FarmConfigModel },
      ConfigStoreError
    >;
    readonly addHub: (
      input: JoinHubInput,
    ) => Effect.Effect<
      { readonly name: string; readonly path: string; readonly config: FarmConfigModel },
      ConfigStoreError
    >;
    readonly useHub: (
      target: string,
    ) => Effect.Effect<
      { readonly target: string; readonly path: string; readonly config: FarmConfigModel },
      ConfigStoreError
    >;
    readonly leaveHub: (options?: {
      readonly name?: string | undefined;
      readonly remove?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly removed: string | undefined;
        readonly path: string;
        readonly config: FarmConfigModel;
      },
      ConfigStoreError
    >;
    readonly set: (
      key: string,
      value: string,
    ) => Effect.Effect<
      { readonly path: string; readonly config: FarmConfigModel },
      ConfigStoreError
    >;
    readonly unset: (
      key: string,
    ) => Effect.Effect<
      { readonly path: string; readonly config: FarmConfigModel },
      ConfigStoreError
    >;
    readonly resolveProfileToken: (profile: HubProfile) => Effect.Effect<string | undefined>;
    readonly resolveLegacyToken: (cfg: FarmConfigModel) => Effect.Effect<string | undefined>;
  }
>()("@onicode/devicefarm-core/client/ConfigStore") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const getConfigPath = Effect.fn("ConfigStore.configPath")(function* () {
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const resolved = resolveConfigPath(env, homeDir, path);
    if (resolved === undefined) {
      return yield* new ConfigIoError({ operation: "path" });
    }
    return resolved;
  });

  const loadFrom = Effect.fn("ConfigStore.loadFrom")(function* (filePath: string) {
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError((cause) => new ConfigIoError({ operation: "read", path: filePath, cause })),
    );
    if (Option.isNone(raw)) return EMPTY_FARM_CONFIG;
    const parsed = parseFarmConfig(raw.value);
    if (Result.isFailure(parsed)) {
      return yield* new ConfigIoError({
        operation: "parse",
        path: filePath,
        cause: parsed.failure,
      });
    }
    return parsed.success;
  });

  const load = Effect.fn("ConfigStore.load")(function* () {
    const filePath = yield* getConfigPath();
    return yield* loadFrom(filePath);
  });

  const saveTo = Effect.fn("ConfigStore.saveTo")(function* (
    filePath: string,
    cfg: FarmConfigModel,
  ) {
    const rendered = stringifyFarmConfig(cfg);
    if (Result.isFailure(rendered)) {
      return yield* new ConfigIoError({
        operation: "serialize",
        path: filePath,
        cause: rendered.failure,
      });
    }
    yield* writeFileAtomic(filePath, rendered.success, { mode: 0o600 }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  const save = Effect.fn("ConfigStore.save")(function* (cfg: FarmConfigModel) {
    const filePath = yield* getConfigPath();
    yield* saveTo(filePath, cfg);
    return filePath;
  });

  const joinHub = Effect.fn("ConfigStore.joinHub")(function* (input: JoinHubInput) {
    const filePath = yield* getConfigPath();
    const current = yield* loadFrom(filePath);
    const updated = applyJoinHub(current, input);
    if (Result.isFailure(updated)) return yield* updated.failure;
    yield* saveTo(filePath, updated.success.config);
    return { name: updated.success.name, path: filePath, config: updated.success.config };
  });

  const useHub = Effect.fn("ConfigStore.useHub")(function* (target: string) {
    const filePath = yield* getConfigPath();
    const current = yield* loadFrom(filePath);
    const updated = applyUseHub(current, target);
    if (Result.isFailure(updated)) return yield* updated.failure;
    yield* saveTo(filePath, updated.success.config);
    return { target: updated.success.target, path: filePath, config: updated.success.config };
  });

  const leaveHub = Effect.fn("ConfigStore.leaveHub")(function* (options?: {
    readonly name?: string | undefined;
    readonly remove?: boolean | undefined;
  }) {
    const filePath = yield* getConfigPath();
    const current = yield* loadFrom(filePath);
    const updated = applyLeaveHub(current, options);
    if (Result.isFailure(updated)) return yield* updated.failure;
    yield* saveTo(filePath, updated.success.config);
    return { removed: updated.success.removed, path: filePath, config: updated.success.config };
  });

  const set = Effect.fn("ConfigStore.set")(function* (key: string, value: string) {
    const filePath = yield* getConfigPath();
    const current = yield* loadFrom(filePath);
    const updated = applySetConfig(current, key, value);
    if (Result.isFailure(updated)) return yield* updated.failure;
    yield* saveTo(filePath, updated.success);
    return { path: filePath, config: updated.success };
  });

  const unset = Effect.fn("ConfigStore.unset")(function* (key: string) {
    const filePath = yield* getConfigPath();
    const current = yield* loadFrom(filePath);
    const updated = applyUnsetConfig(current, key);
    if (Result.isFailure(updated)) return yield* updated.failure;
    yield* saveTo(filePath, updated.success);
    return { path: filePath, config: updated.success };
  });

  return ConfigStore.of({
    configPath: getConfigPath(),
    loadFrom,
    load: load(),
    saveTo,
    save,
    joinHub,
    addHub: joinHub,
    useHub,
    leaveHub,
    set,
    unset,
    resolveProfileToken: Effect.fn("ConfigStore.resolveProfileToken")((profile: HubProfile) =>
      resolveProfileToken(profile).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
    resolveLegacyToken: Effect.fn("ConfigStore.resolveLegacyToken")((cfg: FarmConfigModel) =>
      resolveLegacyToken(cfg).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    ),
  });
});

export const layer = Layer.effect(ConfigStore, make);
