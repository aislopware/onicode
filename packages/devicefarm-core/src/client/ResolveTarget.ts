import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ConfigStore from "./ConfigStore.ts";
import {
  canonicalUrlForMatch,
  deriveHubName,
  isLoopbackUrl,
  nonEmptyTrimmed,
  normalizeHubUrl,
} from "./url.ts";

export type HubSource = "flag" | "env" | "profile" | "legacy" | "local";

export interface ResolvedHub {
  readonly name: string;
  readonly url: string | undefined;
  readonly token: string | undefined;
  readonly source: HubSource;
  readonly useLocal: boolean;
}

export class TargetResolutionError extends Schema.TaggedError<TargetResolutionError>()(
  "TargetResolutionError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ResolveTargetInput {
  readonly config: ConfigStore.FarmConfigModel;
  readonly hubFlag?: string | undefined;
  readonly profileFlag?: string | undefined;
  readonly tokenFlag?: string | undefined;
  readonly localFlag?: boolean | undefined;
  readonly envHub?: string | undefined;
  readonly envProfile?: string | undefined;
  readonly envToken?: string | undefined;
  readonly localUrl?: string | undefined;
  readonly localToken?: string | undefined;
  readonly resolveProfileToken?: (
    profile: ConfigStore.HubProfile,
    name: string,
  ) => string | undefined;
  readonly resolveLegacyToken?: (config: ConfigStore.FarmConfigModel) => string | undefined;
}

const findMatchingProfile = (
  cfg: ConfigStore.FarmConfigModel,
  targetUrl: string,
): readonly [string, ConfigStore.HubProfile] | undefined => {
  const want = canonicalUrlForMatch(targetUrl);
  const curr = nonEmptyTrimmed(cfg.current);
  if (curr !== undefined) {
    const currProfile = cfg.hubs[curr];
    if (currProfile !== undefined && canonicalUrlForMatch(currProfile.url) === want) {
      return [curr, currProfile];
    }
  }
  for (const key of Object.keys(cfg.hubs).sort()) {
    const profile = cfg.hubs[key];
    if (profile !== undefined && canonicalUrlForMatch(profile.url) === want) {
      return [key, profile];
    }
  }
  return undefined;
};

const makeLocalTarget = (
  localUrl: string | undefined,
  localToken: string | undefined,
  explicitToken: string | undefined,
): ResolvedHub => {
  const trimmedUrl = nonEmptyTrimmed(localUrl);
  return {
    name: "local",
    url: trimmedUrl === undefined ? undefined : trimmedUrl.replace(/\/+$/, ""),
    token: explicitToken ?? nonEmptyTrimmed(localToken),
    source: "local",
    useLocal: true,
  };
};

/**
 * Pure 6-step target hub resolution: `--local` > `--hub`/`FARM_HUB` > `--profile`/`FARM_PROFILE`
 * > `config.current` > legacy `config.hub` > local daemon fallback.
 */
export const resolveTargetPure = (
  input: ResolveTargetInput,
): Result.Result<ResolvedHub, TargetResolutionError> => {
  const cfg = input.config;
  const explicitToken = nonEmptyTrimmed(input.tokenFlag) ?? nonEmptyTrimmed(input.envToken);
  const localToken = nonEmptyTrimmed(input.localToken);
  const getProfileToken =
    input.resolveProfileToken ??
    ((profile: ConfigStore.HubProfile) => nonEmptyTrimmed(profile.token));
  const getLegacyToken =
    input.resolveLegacyToken ??
    ((config: ConfigStore.FarmConfigModel) => nonEmptyTrimmed(config.token));

  if (input.localFlag === true) {
    return Result.succeed(makeLocalTarget(input.localUrl, localToken, explicitToken));
  }

  const flagHub = nonEmptyTrimmed(input.hubFlag);
  const envHub = nonEmptyTrimmed(input.envHub);
  if (flagHub !== undefined || envHub !== undefined) {
    const rawUrl = flagHub ?? envHub!;
    const source: HubSource = flagHub !== undefined ? "flag" : "env";
    const normalized = normalizeHubUrl(rawUrl);
    if (Result.isFailure(normalized)) {
      return Result.fail(new TargetResolutionError({ reason: normalized.failure }));
    }
    const url = normalized.success;
    const matched = findMatchingProfile(cfg, url);
    const name = matched !== undefined ? matched[0] : deriveHubName(url);
    const legacyMatches =
      cfg.hub !== undefined && canonicalUrlForMatch(cfg.hub) === url
        ? getLegacyToken(cfg)
        : undefined;
    const token =
      explicitToken ??
      (matched !== undefined ? getProfileToken(matched[1], matched[0]) : undefined) ??
      legacyMatches ??
      (isLoopbackUrl(url) ? localToken : undefined);
    return Result.succeed({
      name,
      url,
      token,
      source,
      useLocal: false,
    });
  }

  const profName = nonEmptyTrimmed(input.profileFlag) ?? nonEmptyTrimmed(input.envProfile);
  if (profName !== undefined) {
    if (profName.toLowerCase() === "local") {
      return Result.succeed(makeLocalTarget(input.localUrl, localToken, explicitToken));
    }
    const prof = cfg.hubs[profName];
    if (prof === undefined) {
      return Result.fail(
        new TargetResolutionError({
          reason: `unknown hub profile \`${profName}\` (run \`farm hub list\` to see configured profiles)`,
        }),
      );
    }
    const normalized = normalizeHubUrl(prof.url);
    if (Result.isFailure(normalized)) {
      return Result.fail(new TargetResolutionError({ reason: normalized.failure }));
    }
    const url = normalized.success;
    const token =
      explicitToken ??
      getProfileToken(prof, profName) ??
      (isLoopbackUrl(url) ? localToken : undefined);
    return Result.succeed({
      name: profName,
      url,
      token,
      source: "profile",
      useLocal: false,
    });
  }

  const curr = nonEmptyTrimmed(cfg.current);
  if (curr !== undefined) {
    if (curr.toLowerCase() === "local") {
      return Result.succeed(makeLocalTarget(input.localUrl, localToken, explicitToken));
    }
    const prof = cfg.hubs[curr];
    if (prof !== undefined) {
      const normalized = normalizeHubUrl(prof.url);
      if (Result.isFailure(normalized)) {
        return Result.fail(new TargetResolutionError({ reason: normalized.failure }));
      }
      const url = normalized.success;
      const token =
        explicitToken ??
        getProfileToken(prof, curr) ??
        (isLoopbackUrl(url) ? localToken : undefined);
      return Result.succeed({
        name: curr,
        url,
        token,
        source: "profile",
        useLocal: false,
      });
    }
  }

  const legacyUrl = nonEmptyTrimmed(cfg.hub);
  if (legacyUrl !== undefined) {
    const normalized = normalizeHubUrl(legacyUrl);
    if (Result.isFailure(normalized)) {
      return Result.fail(new TargetResolutionError({ reason: normalized.failure }));
    }
    const url = normalized.success;
    const token =
      explicitToken ?? getLegacyToken(cfg) ?? (isLoopbackUrl(url) ? localToken : undefined);
    return Result.succeed({
      name: deriveHubName(url),
      url,
      token,
      source: "legacy",
      useLocal: false,
    });
  }

  return Result.succeed(makeLocalTarget(input.localUrl, localToken, explicitToken));
};

const readOptionalTrimmed = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.map((content) => nonEmptyTrimmed(content)),
    Effect.orElseSucceed(() => undefined),
  );
});

const resolveLocalDirFromEnv = (
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  path: Path.Path,
): string | undefined => {
  const farmHome = nonEmptyTrimmed(env.FARM_HOME);
  if (farmHome !== undefined) return farmHome;
  const stateDir = nonEmptyTrimmed(env.FARM_STATE_DIR);
  if (stateDir !== undefined) return stateDir;
  const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
  return home !== undefined ? path.join(home, ".farm") : undefined;
};

export interface ResolveTargetOptions {
  readonly hubFlag?: string | undefined;
  readonly profileFlag?: string | undefined;
  readonly tokenFlag?: string | undefined;
  readonly localFlag?: boolean | undefined;
  readonly configPath?: string | undefined;
  readonly localDir?: string | undefined;
}

export const resolveTarget = Effect.fn("ResolveTarget.resolveTarget")(function* (
  options?: ResolveTargetOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;

  const cfgPath = options?.configPath ?? ConfigStore.resolveConfigPath(env, homeDir, path);
  const config =
    cfgPath === undefined
      ? ConfigStore.EMPTY_FARM_CONFIG
      : yield* fs.readFileString(cfgPath).pipe(
          Effect.map((raw) => {
            const parsed = ConfigStore.parseFarmConfig(raw);
            return Result.isSuccess(parsed) ? parsed.success : ConfigStore.EMPTY_FARM_CONFIG;
          }),
          Effect.orElseSucceed(() => ConfigStore.EMPTY_FARM_CONFIG),
        );

  const localDir = options?.localDir ?? resolveLocalDirFromEnv(env, homeDir, path);
  const localUrl =
    localDir === undefined
      ? undefined
      : yield* readOptionalTrimmed(path.join(localDir, "local.url"));
  const localToken =
    localDir === undefined
      ? undefined
      : yield* readOptionalTrimmed(path.join(localDir, "local.token"));

  const explicitToken = nonEmptyTrimmed(options?.tokenFlag) ?? nonEmptyTrimmed(env.FARM_TOKEN);
  const resolvedProfileTokens = new Map<string, string | undefined>();
  let legacyToken: string | undefined;

  if (options?.localFlag !== true && explicitToken === undefined) {
    const rawHub = nonEmptyTrimmed(options?.hubFlag) ?? nonEmptyTrimmed(env.FARM_HUB);
    const profName =
      rawHub === undefined
        ? (nonEmptyTrimmed(options?.profileFlag) ??
          nonEmptyTrimmed(env.FARM_PROFILE) ??
          nonEmptyTrimmed(config.current))
        : undefined;

    let candidateProfile: readonly [string, ConfigStore.HubProfile] | undefined;
    if (rawHub !== undefined) {
      const normalized = normalizeHubUrl(rawHub);
      if (Result.isSuccess(normalized)) {
        candidateProfile = findMatchingProfile(config, normalized.success);
      }
    } else if (profName !== undefined && profName.toLowerCase() !== "local") {
      const prof = config.hubs[profName];
      if (prof !== undefined) {
        candidateProfile = [profName, prof];
      }
    }

    if (candidateProfile !== undefined) {
      const token = yield* ConfigStore.resolveProfileToken(candidateProfile[1]).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      resolvedProfileTokens.set(candidateProfile[0], token);
    }

    if (config.hub !== undefined) {
      legacyToken = yield* ConfigStore.resolveLegacyToken(config).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }
  }

  const resolved = resolveTargetPure({
    config,
    hubFlag: options?.hubFlag,
    profileFlag: options?.profileFlag,
    tokenFlag: options?.tokenFlag,
    localFlag: options?.localFlag,
    envHub: env.FARM_HUB,
    envProfile: env.FARM_PROFILE,
    envToken: env.FARM_TOKEN,
    localUrl,
    localToken,
    resolveProfileToken: (profile, name) =>
      resolvedProfileTokens.has(name)
        ? resolvedProfileTokens.get(name)
        : nonEmptyTrimmed(profile.token),
    resolveLegacyToken: () => legacyToken ?? nonEmptyTrimmed(config.token),
  });

  if (Result.isFailure(resolved)) {
    return yield* resolved.failure;
  }
  return resolved.success;
});

export { deriveHubName, isLoopbackUrl, normalizeHubUrl, validateHubName } from "./url.ts";
