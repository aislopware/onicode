import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { compareSemverVersions } from "@onicode/shared/semver";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import { sortUsageWindows } from "@onicode/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@onicode/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@onicode/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled === true) continue;
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  readonly authStatus?: Effect.Effect<ServerProvider["auth"]["status"]>;
  /** False for non-default instances so they never read or fall back to the shared OS keyring. */
  readonly allowKeyringFallback?: boolean;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const readKeychainStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const accessGate = yield* Semaphore.make(1);
  const profile = path.join(input.profileDirectory, "antigravity-acp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30 can keep both accounts. Only the session marker selects the unified one.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    return (yield* fs.exists(path.join(profile, legacy))) ? legacy : undefined;
  });
  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });
  // Stale profile token fingerprint rejected before falling back to the OS keyring; its email does not own those limits.
  let staleProfileToken: string | undefined;
  let lastRead:
    | {
        token: string | undefined;
        fingerprint: string | undefined;
        email: string | undefined;
      }
    | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const status = input.authStatus ? yield* input.authStatus : "authenticated";
    yield* removeOldCopy;
    if (status === "unauthenticated") {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const token = yield* activeToken;
    // A missing unified credential must not fall through to a different terminal login.
    if (token === unified && !(yield* fs.exists(path.join(profile, token)))) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // Personal sign-ins only: for Gemini Enterprise, agy reports buckets that ignore the shared quota pool.
    // Non-default instances (`allowKeyringFallback === false`) NEVER read the shared OS keyring.
    const keyringAllowed =
      input.allowKeyringFallback !== false &&
      input.authMethod === "oauth-personal" &&
      (platform !== "linux" || status === "authenticated");
    const keychainStatus =
      platform === "darwin"
        ? readKeychainStatus
        : Effect.succeed("unlocked" as MacOsKeychain.MacOsKeychainStatus);
    if (!token) {
      if (!keyringAllowed) {
        lastRead = undefined;
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
      const currentKeychain = yield* keychainStatus;
      if (currentKeychain !== "unlocked") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: MacOsKeychain.macOsKeychainBlockedMessage(currentKeychain, "Antigravity limits"),
        });
      }
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    const directoryOptions =
      platform !== "win32"
        ? ({ recursive: true, mode: 0o700 } as const)
        : ({ recursive: true } as const);
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-usage-" });
    if (platform !== "win32") {
      yield* fs.chmod(usageHome, 0o700);
    }
    let activeLogFile = path.join(usageHome, "usage.log");
    let copy: string | undefined;
    if (token) {
      const dir = path.join(usageHome, ".gemini", "antigravity-cli");
      yield* fs.makeDirectory(dir, directoryOptions);
      copy = path.join(dir, token);
      yield* fs.copyFile(path.join(profile, token), copy);
      if (platform !== "win32") {
        yield* fs.chmod(copy, 0o600);
      }
      if (token === unified) yield* fs.writeFileString(path.join(dir, marker), "");
    }
    const stored = copy ? yield* tokenIdentity(copy) : undefined;
    const runUsage = Effect.fn("AntigravityUsageProbe.runUsage")(function* (
      home: string | undefined,
      logFile: string,
    ) {
      const env = antigravityUsageEnvironment(input.environment, home, caBundlePath);
      const args = ["--log-file", logFile, "usage", "--json"];
      const resolved = yield* resolveSpawnCommand(executable.executablePath, args, {
        env,
        extendEnv: false,
      }).pipe(Effect.provideService(HostProcess.Platform, platform));
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: usageHome,
          env,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout: stdout.text, stderr: stderr.text, exitCode: Number(exitCode) };
    });

    let result = yield* runUsage(token ? usageHome : undefined, activeLogFile);
    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    if (
      (yield* activeToken) !== token ||
      (token &&
        (yield* tokenIdentity(path.join(profile, token))).fingerprint !== stored?.fingerprint)
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    let fellBackToKeyring = false;
    // Only the default instance (`allowKeyringFallback !== false`) may fall back to the OS keyring
    // when a leftover legacy profile token is stale. Non-default instances and unified logins stay
    // strictly isolated so an expired account never displays another account's quota.
    if (
      token === legacy &&
      result.exitCode !== 0 &&
      /please sign in/i.test(result.stderr) &&
      keyringAllowed &&
      (yield* keychainStatus) === "unlocked"
    ) {
      fellBackToKeyring = true;
      staleProfileToken = stored?.fingerprint;
      activeLogFile = path.join(usageHome, "usage-keyring.log");
      result = yield* runUsage(undefined, activeLogFile);
    }
    if (result.exitCode === 0) {
      const limits = antigravityUsageOutputToLimits(result.stdout, checkedAt);
      if (!limits.windows.length) return limits;

      // The JSON omits identity. Only trust the auth record from this invocation, since
      // a shared Keychain login can change between separate CLI commands.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(activeLogFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const logEmail = log?.text.match(
        /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
      )?.[1];
      const email = fellBackToKeyring ? logEmail : (logEmail ?? stored?.email);
      if (!fellBackToKeyring) staleProfileToken = undefined;
      lastRead = { token, fingerprint: stored?.fingerprint, email };
      return { ...limits, cliEmail: email };
    }
    if (/please sign in/i.test(result.stderr)) {
      lastRead = undefined;
      if (token && !fellBackToKeyring) {
        staleProfileToken = stored?.fingerprint;
      }
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(result.stderr)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: result.exitCode,
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: accessGate
      .withPermit(
        read.pipe(
          Effect.scoped,
          Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
        ),
      )
      .pipe(
        Effect.timeout(PROBE_TIMEOUT_MS),
        Effect.catch(() =>
          Effect.map(DateTime.now, (now) =>
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
          ),
        ),
      ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      const stored = token ? yield* tokenIdentity(path.join(profile, token)) : undefined;
      if (lastRead && lastRead.token === token && lastRead.fingerprint === stored?.fingerprint) {
        return lastRead.email;
      }
      if (staleProfileToken !== undefined && stored?.fingerprint === staleProfileToken) {
        return undefined;
      }
      return stored?.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    // Sign-out removes any legacy copied credential and clears cached identity.
    clear: accessGate
      .withPermit(
        Effect.sync(() => {
          lastRead = undefined;
          staleProfileToken = undefined;
        }).pipe(Effect.andThen(removeOldCopy)),
      )
      .pipe(Effect.ignore),
  };
});
