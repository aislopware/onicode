import { VcsProcessSpawnError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as YAML from "yaml";

import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import * as SourceControlHost from "@onicode/source-control-core/server/SourceControlHost";

const SESSION_ADDRESS_PREFIX = "DBUS_SESSION_BUS_ADDRESS=";
const DOTCOM_TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;
const ENTERPRISE_TOKEN_VARS = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

function stripTrailingSlashes(value: string): string {
  return value.replace(/[\\/]+$/, "");
}

function readEffectiveEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  name: string,
): string | undefined {
  const value =
    overrides !== undefined && Object.hasOwn(overrides, name) ? overrides[name] : baseEnv[name];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function readFlagValue(
  args: ReadonlyArray<string>,
  longFlag: string,
  shortFlag?: string,
): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === longFlag || (shortFlag !== undefined && arg === shortFlag)) {
      return args[index + 1]?.trim() || undefined;
    }
    if (arg.startsWith(`${longFlag}=`)) {
      return arg.slice(longFlag.length + 1).trim() || undefined;
    }
  }
  return undefined;
}

function isGitHubDotCom(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "github.com" || lower.endsWith(".ghe.com");
}

function hasEffectiveTokenForHost(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  host: string | undefined,
): boolean {
  if (host === undefined) return false;
  const vars = isGitHubDotCom(host) ? DOTCOM_TOKEN_VARS : ENTERPRISE_TOKEN_VARS;
  return vars.some((name) => readEffectiveEnv(baseEnv, overrides, name) !== undefined);
}

function ghHostsConfigPath(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  homeDirectory: string,
): string {
  const ghConfigDir = readEffectiveEnv(baseEnv, overrides, "GH_CONFIG_DIR");
  if (ghConfigDir) return `${stripTrailingSlashes(ghConfigDir)}/hosts.yml`;
  const xdgConfigHome = readEffectiveEnv(baseEnv, overrides, "XDG_CONFIG_HOME");
  if (xdgConfigHome) return `${stripTrailingSlashes(xdgConfigHome)}/gh/hosts.yml`;
  return `${stripTrailingSlashes(homeDirectory)}/.config/gh/hosts.yml`;
}

function ghCommandNeedsKeyring(args: ReadonlyArray<string>): boolean {
  const first = args[0];
  return first !== "--version" && first !== "config";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyToken(entry: unknown): boolean {
  return (
    isRecord(entry) && typeof entry.oauth_token === "string" && entry.oauth_token.trim() !== ""
  );
}

function hostEntryNeedsKeyring(entry: unknown, user: string | undefined): boolean {
  if (!isRecord(entry)) return false;
  const users = isRecord(entry.users) ? entry.users : undefined;
  if (user !== undefined) {
    if (users !== undefined) {
      const matchedUser = Object.entries(users).find(
        ([name]) => name.toLowerCase() === user.toLowerCase(),
      );
      if (matchedUser !== undefined) {
        return !hasNonEmptyToken(matchedUser[1]);
      }
    }
    if (typeof entry.user === "string" && entry.user.toLowerCase() === user.toLowerCase()) {
      return !hasNonEmptyToken(entry);
    }
    return false;
  }
  if (hasNonEmptyToken(entry)) {
    if (users === undefined) return false;
    return Object.values(users).some((account) => !hasNonEmptyToken(account));
  }
  if (users !== undefined) {
    const accounts = Object.values(users);
    if (accounts.length > 0) return accounts.some((account) => !hasNonEmptyToken(account));
  }
  return true;
}

function hostsConfigNeedsKeyring(
  hostsContent: string,
  host: string | undefined,
  user: string | undefined,
): boolean {
  let parsed: unknown;
  try {
    parsed = YAML.parse(hostsContent);
  } catch {
    return true;
  }
  if (parsed === null || parsed === undefined) return false;
  if (!isRecord(parsed)) return true;
  if (host !== undefined) {
    const match = Object.entries(parsed).find(
      ([configuredHost]) => configuredHost.toLowerCase() === host.toLowerCase(),
    );
    return match !== undefined && hostEntryNeedsKeyring(match[1], user);
  }
  return Object.values(parsed).some((entry) => hostEntryNeedsKeyring(entry, undefined));
}

/**
 * Disables D-Bus autolaunch on headless Linux (prevents leaked dbus-launch daemons) and fails fast
 * on macOS when the login keychain is locked unless an env or plaintext hosts.yml token applies.
 */
export const makeGhProcess = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  const readKeychainStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;

  const noBusToDiscover = Effect.gen(function* () {
    if (platform === "darwin" || userId === undefined) return false;
    const runtimeDir = `/run/user/${userId}`;
    // godbus takes the bus socket if stat finds anything there, but uses `dbus-session` only
    // when it reads as `DBUS_SESSION_BUS_ADDRESS=<address>`; otherwise it still autolaunches.
    if (yield* fileSystem.exists(`${runtimeDir}/bus`).pipe(Effect.orElseSucceed(() => true))) {
      return false;
    }
    const session = yield* fileSystem
      .readFileString(`${runtimeDir}/dbus-session`)
      .pipe(Effect.orElseSucceed(() => ""));
    if (!session.startsWith(SESSION_ADDRESS_PREFIX)) return true;
    // Trailing line breaks are not an address; a loop keeps this linear on a malformed file.
    let end = session.length;
    while (
      end > SESSION_ADDRESS_PREFIX.length &&
      (session[end - 1] === "\n" || session[end - 1] === "\r")
    ) {
      end--;
    }
    return end === SESSION_ADDRESS_PREFIX.length;
  });

  const macOsKeychainBlockStatus = Effect.fn("gitHubCliProcess.macOsKeychainBlockStatus")(
    function* (args: ReadonlyArray<string>, overrides: NodeJS.ProcessEnv | undefined) {
      if (platform !== "darwin") return null;
      if (!ghCommandNeedsKeyring(args)) return null;
      const isAuthStatus = args[0] === "auth" && args[1] === "status";
      const explicitHost = readFlagValue(args, "--hostname", "-h");
      const targetHost =
        explicitHost ??
        (isAuthStatus
          ? undefined
          : (readEffectiveEnv(environment, overrides, "GH_HOST") ?? "github.com"));
      const targetUser = readFlagValue(args, "--user", "-u");
      // `gh auth status` without `--hostname` inspects every configured host even with GH_TOKEN set.
      if (!isAuthStatus || explicitHost !== undefined) {
        if (hasEffectiveTokenForHost(environment, overrides, targetHost)) return null;
      }
      const status = yield* readKeychainStatus;
      if (status === "unlocked") return null;
      const hostsPath = ghHostsConfigPath(environment, overrides, homeDirectory);
      const hostsContent = yield* fileSystem.readFileString(hostsPath).pipe(
        Effect.map((text): string | null => text),
        Effect.catch((error) =>
          PlatformError.isPlatformError(error) && error.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.succeed("unreadable: ["),
        ),
      );
      if (hostsContent === null) return null;
      return hostsConfigNeedsKeyring(hostsContent, targetHost, targetUser) ? status : null;
    },
  );

  return {
    run: (input) =>
      macOsKeychainBlockStatus(input.args, input.env).pipe(
        Effect.flatMap((blockedStatus) => {
          if (blockedStatus !== null) {
            return Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: new MacOsKeychain.MacOsKeychainBlockedError({
                  status: blockedStatus,
                  subject: "GitHub CLI credentials",
                }),
              }),
            );
          }
          // The spawn's own env extends the host's, so its address is the one gh will see.
          const address =
            input.env !== undefined && "DBUS_SESSION_BUS_ADDRESS" in input.env
              ? input.env.DBUS_SESSION_BUS_ADDRESS
              : environment.DBUS_SESSION_BUS_ADDRESS;
          if (address && address !== "autolaunch:") return process.run(input);
          return noBusToDiscover.pipe(
            Effect.flatMap((missing) =>
              process.run(
                missing
                  ? { ...input, env: { ...input.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" } }
                  : input,
              ),
            ),
          );
        }),
      ),
  } satisfies SourceControlHost.SourceControlHost["Service"]["process"];
});
