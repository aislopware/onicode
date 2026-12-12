import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@onicode/provider-core/server/snapshotProbe";
import {
  defineSecretProviderDriver,
  SecretProviderOperationError,
  type DriverInvocationContext,
  type SecretProviderAuthCredentials,
  type SecretProviderDriver,
  type SecretProviderItemSummary,
  type SecretProviderOperation,
  type SecretProviderStatus,
} from "@onicode/secret-provider-core/server/driver";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess } from "effect/process";

import {
  definition,
  parseBitwardenReference,
  type BitwardenFieldSelector,
  type BitwardenSecretProviderConfig,
} from "../shared/definition.ts";

const BITWARDEN_BINARY = "bw";
const COMMAND_TIMEOUT = Duration.seconds(30);
const SYNC_INTERVAL_MS = 60_000;
const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60_000;
const MAX_SEARCH_RESULTS = 200;

export interface BitwardenDriverOptions {
  readonly sessionIdleTtlMs?: number;
}

const BitwardenStatusPayload = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(["unauthenticated", "locked", "unlocked"])),
    userEmail: Schema.optionalKey(Schema.NullOr(Schema.String)),
    serverUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeStatusPayload = Schema.decodeUnknownOption(BitwardenStatusPayload);

const BitwardenCustomField = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  value: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const BitwardenItem = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  notes: Schema.optionalKey(Schema.NullOr(Schema.String)),
  login: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        username: Schema.optionalKey(Schema.NullOr(Schema.String)),
        password: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  fields: Schema.optionalKey(Schema.NullOr(Schema.Array(BitwardenCustomField))),
});
type BitwardenItem = typeof BitwardenItem.Type;

const decodeItem = Schema.decodeUnknownOption(Schema.fromJsonString(BitwardenItem));
const decodeItemList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(BitwardenItem)),
);

export interface BitwardenUnlockTransportContext {
  readonly isLoopback: boolean;
  readonly isTls: boolean;
  readonly isTailscale: boolean;
}

export function isSecureBitwardenUnlockTransport(
  transport: BitwardenUnlockTransportContext,
): boolean {
  return transport.isLoopback || transport.isTls || transport.isTailscale;
}

/** Refuses plaintext LAN master-password/API-key operations; requires loopback, TLS, or Tailscale. */
export function assertSecureBitwardenUnlockTransport(
  input: BitwardenUnlockTransportContext & {
    readonly providerId?: string;
    readonly operation?: "unlock" | "authenticate";
  },
): Effect.Effect<void, SecretProviderOperationError> {
  if (isSecureBitwardenUnlockTransport(input)) return Effect.void;
  const operation = input.operation ?? "unlock";
  return Effect.fail(
    new SecretProviderOperationError({
      providerId: input.providerId ?? "bitwarden",
      operation,
      reason: "insecure_transport",
      detail: `Bitwarden ${operation} is refused over plaintext LAN connections. Connect over localhost, HTTPS/WSS, or Tailscale.`,
    }),
  );
}

const encodeProviderId = (providerId: string) =>
  Buffer.from(providerId, "utf8").toString("base64url");

// Pure path helper sharing the enclosing Bitwarden driver operation's span.
export const bitwardenAppDataDir = Effect.fnUntraced(function* (
  appDataDir: string,
  providerId: string,
) {
  const encoded = encodeProviderId(providerId);
  const pathService = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  if (pathService !== undefined) {
    return pathService.join(appDataDir, "bitwarden", encoded);
  }
  return `${appDataDir.replace(/[\\/]+$/, "")}/bitwarden/${encoded}`;
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const nonEmpty = (value: string | null | undefined) =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

function isSessionExpiredFailure(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("vault is locked") ||
    lower.includes("not logged in") ||
    lower.includes("unauthenticated") ||
    lower.includes("invalid session")
  );
}

function extractField(item: BitwardenItem, selector: BitwardenFieldSelector): string | undefined {
  switch (selector.kind) {
    case "password":
      return nonEmpty(item.login?.password);
    case "username":
      return nonEmpty(item.login?.username);
    case "notes":
      return nonEmpty(item.notes);
    case "field": {
      const match = item.fields?.find((field) => field.name === selector.name);
      return nonEmpty(match?.value);
    }
  }
}

function summarizeItem(item: BitwardenItem): SecretProviderItemSummary {
  const name = item.name?.trim() || item.id;
  const username = item.login?.username?.trim() || undefined;
  const fields: Array<string> = [];
  if (nonEmpty(item.login?.password) !== undefined) fields.push("password");
  if (nonEmpty(item.login?.username) !== undefined) fields.push("username");
  if (nonEmpty(item.notes) !== undefined) fields.push("notes");
  if (item.fields !== undefined && item.fields !== null) {
    const seen = new Set<string>();
    for (const field of item.fields) {
      const fieldName = field.name?.trim();
      if (!fieldName || seen.has(fieldName)) continue;
      seen.add(fieldName);
      fields.push(`field:${fieldName}`);
    }
  }
  return {
    id: item.id,
    name,
    ...(username === undefined ? {} : { username }),
    fields,
  };
}

interface ActiveSession {
  readonly token: string;
  lastUsedAt: number;
}

export function makeBitwardenDriver(options?: BitwardenDriverOptions): SecretProviderDriver {
  const sessionIdleTtlMs = options?.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
  // RAM-only session tokens per providerId; never written to disk or process.env.
  const sessions = new Map<string, ActiveSession>();
  const lastSyncAt = new Map<string, number>();
  // One lock per providerId prevents bw proper-lockfile races and concurrent unlock invalidation.
  const locks = new Map<string, Semaphore.Semaphore>();

  const activeSession = Effect.fnUntraced(function* (
    providerId: string,
    dir: string | undefined,
    touch: boolean,
  ) {
    const entry = sessions.get(providerId);
    if (entry === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    if (now - entry.lastUsedAt >= sessionIdleTtlMs) {
      sessions.delete(providerId);
      lastSyncAt.delete(providerId);
      if (dir !== undefined) {
        yield* runBitwarden(dir, ["lock"]).pipe(
          Effect.timeoutOption(COMMAND_TIMEOUT),
          Effect.ignore,
        );
      }
      return undefined;
    }
    if (touch) entry.lastUsedAt = now;
    return entry.token;
  });

  const lockFor = (providerId: string): Semaphore.Semaphore => {
    const existing = locks.get(providerId);
    if (existing !== undefined) return existing;
    const created = Semaphore.makeUnsafe(1);
    locks.set(providerId, created);
    return created;
  };

  const ensureAppDataDir = Effect.fn("BitwardenDriver.ensureAppDataDir")(function* (
    ctx: DriverInvocationContext,
    operation: SecretProviderOperation,
  ) {
    if (ctx.appDataDir.trim().length === 0) {
      return yield* new SecretProviderOperationError({
        providerId: ctx.providerId,
        operation,
        reason: "invalid_config",
        detail: "Bitwarden isolated data directory is not configured.",
      });
    }
    const dir = yield* bitwardenAppDataDir(ctx.appDataDir, ctx.providerId);
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.chmod(dir, 0o700).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) =>
          new SecretProviderOperationError({
            providerId: ctx.providerId,
            operation,
            reason: "failed",
            detail: "Could not prepare Bitwarden data directory.",
            cause,
          }),
      ),
    );
    // Sweep stale `.unlock-*.pw` temp files left behind by an earlier crash (serialized per providerId).
    const pathService = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
    yield* fs.readDirectory(dir).pipe(
      Effect.andThen((entries) =>
        Effect.forEach(
          entries.filter((name) => name.startsWith(".unlock-") && name.endsWith(".pw")),
          (name) =>
            fs.remove(pathService !== undefined ? pathService.join(dir, name) : `${dir}/${name}`, {
              force: true,
            }),
          { discard: true },
        ),
      ),
      Effect.ignore,
    );
    return dir;
  });

  const runBitwarden = Effect.fn("BitwardenDriver.runBitwarden")(function* (
    appDataDir: string,
    args: ReadonlyArray<string>,
    extraEnv: Record<string, string | Redacted.Redacted<string> | undefined> = {},
  ) {
    const spawnCommand = yield* resolveSpawnCommand(BITWARDEN_BINARY, args);
    // Explicitly unset ambient Bitwarden credentials so only this invocation's values apply.
    const env: Record<string, string | Redacted.Redacted<string> | undefined> = {
      BITWARDENCLI_APPDATA_DIR: appDataDir,
      BW_SESSION: undefined,
      BW_CLIENTID: undefined,
      BW_CLIENTSECRET: undefined,
      BW_PASSWORD: undefined,
      ONICODE_BW_PASSWORD: undefined,
      ...extraEnv,
    };
    return yield* spawnAndCollect(
      BITWARDEN_BINARY,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        extendEnv: true,
        shell: spawnCommand.shell,
      }),
    );
  });

  const syncIfStale = Effect.fn("BitwardenDriver.syncIfStale")(function* (
    providerId: string,
    appDataDir: string,
    session: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const previous = lastSyncAt.get(providerId);
    if (previous !== undefined && now - previous < SYNC_INTERVAL_MS) return false;
    const outcome = yield* runBitwarden(appDataDir, ["sync"], {
      BW_SESSION: Redacted.make(session),
    }).pipe(Effect.timeoutOption(COMMAND_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isSome(outcome) && outcome.value.code === 0) {
      lastSyncAt.set(providerId, now);
      return true;
    }
    yield* Effect.logWarning("Could not sync Bitwarden vault", { providerId });
    return false;
  });

  const mapSpawnError =
    (providerId: string, operation: SecretProviderOperation, detail: string) => (error: unknown) =>
      new SecretProviderOperationError({
        providerId,
        operation,
        reason: isCommandMissingCause(error) ? "cli_missing" : "failed",
        detail: isCommandMissingCause(error) ? "Bitwarden CLI (bw) was not found on PATH." : detail,
        cause: error,
      });

  return defineSecretProviderDriver<BitwardenSecretProviderConfig>({
    kind: definition.kind,
    definition,

    read: Effect.fn("BitwardenDriver.read")(function* (_config, references, ctx) {
      if (ctx === undefined || ctx.appDataDir.trim().length === 0 || references.length === 0) {
        return references.map(() => undefined);
      }
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          const dir = yield* ensureAppDataDir(ctx, "status").pipe(Effect.option);
          if (Option.isNone(dir)) return references.map(() => undefined);
          const session = yield* activeSession(ctx.providerId, dir.value, true);
          if (session === undefined) return references.map(() => undefined);

          const parsed = references.map(parseBitwardenReference);
          const distinctIds = Array.from(
            new Set(parsed.flatMap((entry) => (entry === undefined ? [] : [entry.itemId]))),
          );
          const itemsById = new Map<string, BitwardenItem>();
          let syncedOnMiss = false;
          let sessionInvalidated = false;

          const fetchItem = (itemId: string) =>
            runBitwarden(dir.value, ["get", "item", itemId], {
              BW_SESSION: Redacted.make(session),
            }).pipe(Effect.timeoutOption(COMMAND_TIMEOUT), Effect.orElseSucceed(Option.none));

          for (const itemId of distinctIds) {
            if (sessionInvalidated) break;
            let outcome = yield* fetchItem(itemId);
            if (Option.isSome(outcome) && outcome.value.code !== 0) {
              if (isSessionExpiredFailure(outcome.value.stderr)) {
                sessions.delete(ctx.providerId);
                sessionInvalidated = true;
                break;
              }
              if (!syncedOnMiss) {
                syncedOnMiss = true;
                if (yield* syncIfStale(ctx.providerId, dir.value, session)) {
                  outcome = yield* fetchItem(itemId);
                  if (
                    Option.isSome(outcome) &&
                    outcome.value.code !== 0 &&
                    isSessionExpiredFailure(outcome.value.stderr)
                  ) {
                    sessions.delete(ctx.providerId);
                    sessionInvalidated = true;
                    break;
                  }
                }
              }
            }
            if (Option.isSome(outcome) && outcome.value.code === 0) {
              const decoded = decodeItem(outcome.value.stdout);
              if (Option.isSome(decoded)) itemsById.set(itemId, decoded.value);
            }
          }

          return parsed.map((entry) => {
            if (entry === undefined) return undefined;
            const item = itemsById.get(entry.itemId);
            return item === undefined ? undefined : extractField(item, entry.selector);
          });
        }),
      );
    }),

    status: Effect.fn("BitwardenDriver.status")(function* (config, ctx) {
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          const dir = yield* ensureAppDataDir(ctx, "status");
          const session = yield* activeSession(ctx.providerId, dir, false);
          const outcome = yield* runBitwarden(
            dir,
            ["status"],
            session === undefined ? {} : { BW_SESSION: Redacted.make(session) },
          ).pipe(
            Effect.map((result): { readonly kind: "ran"; readonly result: typeof result } => ({
              kind: "ran",
              result,
            })),
            Effect.catch((error) =>
              Effect.succeed(
                isCommandMissingCause(error)
                  ? ({ kind: "missing" } as const)
                  : ({ kind: "error" } as const),
              ),
            ),
            Effect.timeoutOption(COMMAND_TIMEOUT),
          );
          if (Option.isNone(outcome)) {
            return {
              state: "error",
              message: "Bitwarden CLI did not answer in time.",
            } satisfies SecretProviderStatus;
          }
          if (outcome.value.kind === "missing") {
            return {
              state: "cli_missing",
              message: "Bitwarden CLI (bw) was not found on PATH.",
            } satisfies SecretProviderStatus;
          }
          if (outcome.value.kind === "error" || outcome.value.result.code !== 0) {
            return {
              state: "error",
              message: "Could not read Bitwarden status.",
            } satisfies SecretProviderStatus;
          }
          const payload = Option.getOrUndefined(decodeStatusPayload(outcome.value.result.stdout));
          if (payload?.status === undefined) {
            return {
              state: "error",
              message: "Bitwarden returned an unreadable status response.",
            } satisfies SecretProviderStatus;
          }
          const account = payload.userEmail?.trim() || config.account?.trim() || undefined;
          const serverUrl = payload.serverUrl?.trim() || config.serverUrl?.trim() || undefined;
          if (payload.status === "unlocked" && session !== undefined) {
            return {
              state: "ready",
              ...(account === undefined ? {} : { account }),
              ...(serverUrl === undefined ? {} : { serverUrl }),
            } satisfies SecretProviderStatus;
          }
          if (payload.status === "unauthenticated") {
            sessions.delete(ctx.providerId);
            return {
              state: "unauthenticated",
              ...(serverUrl === undefined ? {} : { serverUrl }),
              message: "Bitwarden CLI is not logged in.",
            } satisfies SecretProviderStatus;
          }
          sessions.delete(ctx.providerId);
          return {
            state: "locked",
            ...(account === undefined ? {} : { account }),
            ...(serverUrl === undefined ? {} : { serverUrl }),
            message: "Bitwarden vault is locked.",
          } satisfies SecretProviderStatus;
        }),
      );
    }),

    authenticate: Effect.fn("BitwardenDriver.authenticate")(function* (
      config,
      credentials: SecretProviderAuthCredentials,
      ctx,
    ) {
      const clientId = credentials.clientId?.trim() ?? "";
      const clientSecret = credentials.clientSecret?.trim() ?? "";
      if (clientId.length === 0 || clientSecret.length === 0) {
        return yield* new SecretProviderOperationError({
          providerId: ctx.providerId,
          operation: "authenticate",
          reason: "invalid_config",
          detail: "Bitwarden API key client ID and client secret are required.",
        });
      }
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          const dir = yield* ensureAppDataDir(ctx, "authenticate");
          sessions.delete(ctx.providerId);
          lastSyncAt.delete(ctx.providerId);

          // `bw config server` and `bw login` fail if this isolated data.json already has a session.
          const fs = yield* FileSystem.FileSystem;
          const pathService = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
          const dataFile =
            pathService !== undefined ? pathService.join(dir, "data.json") : `${dir}/data.json`;
          if (yield* fs.exists(dataFile).pipe(Effect.orElseSucceed(() => false))) {
            yield* runBitwarden(dir, ["logout"]).pipe(
              Effect.timeoutOption(COMMAND_TIMEOUT),
              Effect.ignore,
            );
          }

          const serverUrl = config.serverUrl?.trim();
          if (serverUrl !== undefined && serverUrl.length > 0) {
            const configured = yield* runBitwarden(dir, ["config", "server", serverUrl]).pipe(
              Effect.mapError(
                mapSpawnError(
                  ctx.providerId,
                  "authenticate",
                  "Could not configure Bitwarden server URL.",
                ),
              ),
              Effect.timeoutOption(COMMAND_TIMEOUT),
            );
            if (Option.isNone(configured)) {
              return yield* new SecretProviderOperationError({
                providerId: ctx.providerId,
                operation: "authenticate",
                reason: "timeout",
                detail: "Bitwarden CLI timed out configuring server URL.",
              });
            }
            if (configured.value.code !== 0) {
              return yield* new SecretProviderOperationError({
                providerId: ctx.providerId,
                operation: "authenticate",
                reason: "failed",
                detail: "Could not configure Bitwarden server URL.",
              });
            }
          }

          const loggedIn = yield* runBitwarden(dir, ["login", "--apikey"], {
            BW_CLIENTID: clientId,
            BW_CLIENTSECRET: Redacted.make(clientSecret),
          }).pipe(
            Effect.mapError(
              mapSpawnError(
                ctx.providerId,
                "authenticate",
                "Could not run Bitwarden API key login.",
              ),
            ),
            Effect.timeoutOption(COMMAND_TIMEOUT),
          );
          if (Option.isNone(loggedIn)) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "authenticate",
              reason: "timeout",
              detail: "Bitwarden API key login timed out.",
            });
          }
          if (loggedIn.value.code !== 0) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "authenticate",
              reason: "unauthenticated",
              detail: "Bitwarden API key authentication failed.",
            });
          }
        }),
      );
    }),

    unlock: Effect.fn("BitwardenDriver.unlock")(function* (_config, masterPassword, ctx) {
      if (masterPassword.length === 0) {
        return yield* new SecretProviderOperationError({
          providerId: ctx.providerId,
          operation: "unlock",
          reason: "invalid_config",
          detail: "Master password is required to unlock Bitwarden.",
        });
      }
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          const dir = yield* ensureAppDataDir(ctx, "unlock");
          const fs = yield* FileSystem.FileSystem;
          const pathService = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
          const rand = yield* Random.nextInt;
          const nonce = `${yield* Clock.currentTimeMillis}-${Math.abs(rand).toString(36)}`;
          const pwFile =
            pathService !== undefined
              ? pathService.join(dir, `.unlock-${nonce}.pw`)
              : `${dir}/.unlock-${nonce}.pw`;
          const pwBytes = new TextEncoder().encode(masterPassword);
          yield* fs.writeFile(pwFile, pwBytes, { flag: "wx", mode: 0o600 }).pipe(
            Effect.mapError(
              (cause) =>
                new SecretProviderOperationError({
                  providerId: ctx.providerId,
                  operation: "unlock",
                  reason: "failed",
                  detail: "Could not prepare Bitwarden unlock credential file.",
                  cause,
                }),
            ),
          );
          const cleanupPwFile = Effect.gen(function* () {
            pwBytes.fill(0);
            yield* fs
              .writeFile(pwFile, new Uint8Array(pwBytes.byteLength), { mode: 0o600 })
              .pipe(Effect.ignore);
            yield* fs.remove(pwFile, { force: true }).pipe(Effect.ignore);
          });
          const unlocked = yield* runBitwarden(dir, [
            "unlock",
            "--passwordfile",
            pwFile,
            "--raw",
          ]).pipe(
            Effect.ensuring(cleanupPwFile),
            Effect.mapError(
              mapSpawnError(ctx.providerId, "unlock", "Could not run Bitwarden unlock."),
            ),
            Effect.timeoutOption(COMMAND_TIMEOUT),
          );
          if (Option.isNone(unlocked)) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "unlock",
              reason: "timeout",
              detail: "Bitwarden unlock timed out.",
            });
          }
          if (unlocked.value.code !== 0) {
            const unauth = unlocked.value.stderr.toLowerCase().includes("not logged in");
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "unlock",
              reason: unauth ? "unauthenticated" : "locked",
              detail: unauth
                ? "Log in to Bitwarden with an API key before unlocking."
                : "Could not unlock Bitwarden vault. Check your master password.",
            });
          }
          const session = unlocked.value.stdout.trim();
          if (session.length === 0) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "unlock",
              reason: "failed",
              detail: "Bitwarden unlock returned an empty session key.",
            });
          }
          const now = yield* Clock.currentTimeMillis;
          sessions.set(ctx.providerId, { token: session, lastUsedAt: now });
          yield* syncIfStale(ctx.providerId, dir, session);
        }),
      );
    }),

    lock: Effect.fn("BitwardenDriver.lock")(function* (_config, ctx) {
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          sessions.delete(ctx.providerId);
          lastSyncAt.delete(ctx.providerId);
          if (ctx.appDataDir.trim().length === 0) return;
          const dir = yield* bitwardenAppDataDir(ctx.appDataDir, ctx.providerId);
          const fs = yield* FileSystem.FileSystem;
          if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) return;
          yield* runBitwarden(dir, ["lock"]).pipe(
            Effect.timeoutOption(COMMAND_TIMEOUT),
            Effect.ignore,
          );
        }),
      );
    }),

    searchItems: Effect.fn("BitwardenDriver.searchItems")(function* (_config, query, ctx) {
      return yield* lockFor(ctx.providerId).withPermit(
        Effect.gen(function* () {
          const dir = yield* ensureAppDataDir(ctx, "searchItems");
          const session = yield* activeSession(ctx.providerId, dir, true);
          if (session === undefined) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "searchItems",
              reason: "locked",
              detail: "Unlock Bitwarden before searching items.",
            });
          }
          // Filter in TypeScript rather than forwarding `query` to CLI flags or shell interpolation.
          const listed = yield* runBitwarden(dir, ["list", "items"], {
            BW_SESSION: Redacted.make(session),
          }).pipe(
            Effect.mapError(
              mapSpawnError(ctx.providerId, "searchItems", "Could not list Bitwarden items."),
            ),
            Effect.timeoutOption(COMMAND_TIMEOUT),
          );
          if (Option.isNone(listed)) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "searchItems",
              reason: "timeout",
              detail: "Bitwarden CLI did not answer in time.",
            });
          }
          if (listed.value.code !== 0) {
            if (isSessionExpiredFailure(listed.value.stderr)) {
              sessions.delete(ctx.providerId);
              return yield* new SecretProviderOperationError({
                providerId: ctx.providerId,
                operation: "searchItems",
                reason: "locked",
                detail: "Bitwarden vault is locked.",
              });
            }
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "searchItems",
              reason: "failed",
              detail: "Could not list Bitwarden items.",
            });
          }
          const decoded = decodeItemList(listed.value.stdout);
          if (Option.isNone(decoded)) {
            return yield* new SecretProviderOperationError({
              providerId: ctx.providerId,
              operation: "searchItems",
              reason: "failed",
              detail: "Bitwarden returned an unreadable item list.",
            });
          }
          // Project immediately to metadata-only summaries so secret values are never retained.
          const summaries = decoded.value.map(summarizeItem);
          const needle = query.trim().toLowerCase();
          if (needle.length === 0) return summaries.slice(0, MAX_SEARCH_RESULTS);
          return summaries
            .filter(
              (item) =>
                item.name.toLowerCase().includes(needle) ||
                item.id.toLowerCase().includes(needle) ||
                (item.username?.toLowerCase().includes(needle) ?? false) ||
                item.fields.some((field) => field.toLowerCase().includes(needle)),
            )
            .slice(0, MAX_SEARCH_RESULTS);
        }),
      );
    }),
  });
}

export const driver = makeBitwardenDriver();
