import type { SecretProviderKind } from "@onicode/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { ChildProcessSpawner } from "effect/process";

import type { SecretProviderDefinition } from "../shared/definition.ts";

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SecretProviderDriverServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom;

export interface DriverInvocationContext {
  readonly providerId: string;
  readonly appDataDir: string;
  readonly scope?: Scope.Scope | undefined;
}

export type SecretProviderStatusState =
  | "ready"
  | "locked"
  | "unauthenticated"
  | "cli_missing"
  | "error";

export interface SecretProviderStatus {
  readonly state: SecretProviderStatusState;
  readonly account?: string;
  readonly serverUrl?: string;
  readonly message?: string;
}

export interface SecretProviderAuthCredentials {
  readonly clientId?: string;
  readonly clientSecret?: string;
}

export interface SecretProviderItemSummary {
  readonly id: string;
  readonly name: string;
  readonly username?: string;
  readonly fields: ReadonlyArray<string>;
}

export type SecretProviderOperation = "status" | "authenticate" | "unlock" | "lock" | "searchItems";

export class SecretProviderOperationError extends Schema.TaggedError<SecretProviderOperationError>()(
  "SecretProviderOperationError",
  {
    providerId: Schema.String,
    operation: Schema.Literals(["status", "authenticate", "unlock", "lock", "searchItems"]),
    reason: Schema.Literals([
      "not_found",
      "unsupported",
      "invalid_config",
      "cli_missing",
      "unauthenticated",
      "locked",
      "insecure_transport",
      "timeout",
      "failed",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isSecretProviderOperationError = Schema.is(SecretProviderOperationError);

export interface SecretProviderDriver {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition;
  /**
   * Values in input order; `undefined` marks a reference that could not be read. `config` has
   * decoded with the definition's `configSchema` and every reference passed its `isReference`.
   */
  readonly read: (
    config: unknown,
    references: ReadonlyArray<string>,
    ctx?: DriverInvocationContext,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly status?: (
    config: unknown,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<
    SecretProviderStatus,
    SecretProviderOperationError,
    SecretProviderDriverServices
  >;
  readonly authenticate?: (
    config: unknown,
    credentials: SecretProviderAuthCredentials,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly unlock?: (
    config: unknown,
    masterPassword: string,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly lock?: (
    config: unknown,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly searchItems?: (
    config: unknown,
    query: string,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<
    ReadonlyArray<SecretProviderItemSummary>,
    SecretProviderOperationError,
    SecretProviderDriverServices
  >;
}

const invalidConfigError = (
  label: string,
  providerId: string,
  operation: SecretProviderOperation,
) =>
  new SecretProviderOperationError({
    providerId,
    operation,
    reason: "invalid_config",
    detail: `Invalid ${label} configuration.`,
  });

export const defineSecretProviderDriver = <Config>(driver: {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition<Config>;
  readonly read: (
    config: Config,
    references: ReadonlyArray<string>,
    ctx?: DriverInvocationContext,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly status?: (
    config: Config,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<
    SecretProviderStatus,
    SecretProviderOperationError,
    SecretProviderDriverServices
  >;
  readonly authenticate?: (
    config: Config,
    credentials: SecretProviderAuthCredentials,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly unlock?: (
    config: Config,
    masterPassword: string,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly lock?: (
    config: Config,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<void, SecretProviderOperationError, SecretProviderDriverServices>;
  readonly searchItems?: (
    config: Config,
    query: string,
    ctx: DriverInvocationContext,
  ) => Effect.Effect<
    ReadonlyArray<SecretProviderItemSummary>,
    SecretProviderOperationError,
    SecretProviderDriverServices
  >;
}): SecretProviderDriver => {
  const isConfig = Schema.is(driver.definition.configSchema);
  const { status, authenticate, unlock, lock, searchItems } = driver;
  return {
    kind: driver.kind,
    definition: driver.definition,
    read: (config, references, ctx) =>
      isConfig(config)
        ? driver.read(config, references, ctx)
        : Effect.succeed(references.map(() => undefined)),
    ...(status === undefined
      ? {}
      : {
          status: (config, ctx) =>
            isConfig(config)
              ? status(config, ctx)
              : Effect.fail(invalidConfigError(driver.definition.label, ctx.providerId, "status")),
        }),
    ...(authenticate === undefined
      ? {}
      : {
          authenticate: (config, credentials, ctx) =>
            isConfig(config)
              ? authenticate(config, credentials, ctx)
              : Effect.fail(
                  invalidConfigError(driver.definition.label, ctx.providerId, "authenticate"),
                ),
        }),
    ...(unlock === undefined
      ? {}
      : {
          unlock: (config, masterPassword, ctx) =>
            isConfig(config)
              ? unlock(config, masterPassword, ctx)
              : Effect.fail(invalidConfigError(driver.definition.label, ctx.providerId, "unlock")),
        }),
    ...(lock === undefined
      ? {}
      : {
          lock: (config, ctx) =>
            isConfig(config)
              ? lock(config, ctx)
              : Effect.fail(invalidConfigError(driver.definition.label, ctx.providerId, "lock")),
        }),
    ...(searchItems === undefined
      ? {}
      : {
          searchItems: (config, query, ctx) =>
            isConfig(config)
              ? searchItems(config, query, ctx)
              : Effect.fail(
                  invalidConfigError(driver.definition.label, ctx.providerId, "searchItems"),
                ),
        }),
  };
};
