// Reads secrets that settings point at through a configured secret provider. Each read, including
// a failed one, is held for the server's life so rebuilds never re-prompt an unlock; `invalidate`
// (the Settings refresh) and a `fresh` read are the only ways to read again.
import type { SecretReference, ServerSettings } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  SecretProviderOperationError,
  type DriverInvocationContext,
  type SecretProviderAuthCredentials,
  type SecretProviderDriver,
  type SecretProviderDriverServices,
  type SecretProviderItemSummary,
  type SecretProviderOperation,
  type SecretProviderStatus,
} from "./driver.ts";

export type SecretResolverInvalidateTarget =
  | ReadonlyArray<SecretReference>
  | { readonly providerId?: string | undefined };

const isReferenceList = (
  target: SecretResolverInvalidateTarget,
): target is ReadonlyArray<SecretReference> => Array.isArray(target);

export class SecretResolver extends Context.Service<
  SecretResolver,
  {
    /**
     * Values in input order; `undefined` marks a reference that could not be read. `fresh` asks the
     * provider again and returns what it answered, but an unreadable or empty answer does not
     * replace a value that is already held.
     */
    readonly read: (
      references: ReadonlyArray<SecretReference>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ReadonlyArray<string | undefined>>;
    /** Forgets the named references, one provider's entries, or every cached reference. */
    readonly invalidate: (target?: SecretResolverInvalidateTarget) => Effect.Effect<void>;
    /** The name the user gave a secret provider, or its id when it has none or is gone. */
    readonly label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
    readonly status?: (
      providerId: SecretReference["provider"],
    ) => Effect.Effect<SecretProviderStatus, SecretProviderOperationError>;
    readonly authenticate?: (
      providerId: SecretReference["provider"],
      credentials: SecretProviderAuthCredentials,
    ) => Effect.Effect<void, SecretProviderOperationError>;
    readonly unlock?: (
      providerId: SecretReference["provider"],
      masterPassword: string,
    ) => Effect.Effect<void, SecretProviderOperationError>;
    readonly lock?: (
      providerId: SecretReference["provider"],
    ) => Effect.Effect<void, SecretProviderOperationError>;
    readonly searchItems?: (
      providerId: SecretReference["provider"],
      query: string,
    ) => Effect.Effect<ReadonlyArray<SecretProviderItemSummary>, SecretProviderOperationError>;
  }
>()("@onicode/secret-provider-core/server/SecretResolver") {}

const cacheKey = (reference: SecretReference) =>
  `${reference.provider}\u0000${reference.reference}`;

interface CachedSecret {
  // A provider whose config changed, such as another account, reads again.
  readonly config: string;
  readonly value: string | undefined;
}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

interface ReadablePlan {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly configKey: string;
}

interface UnlockedProviderEntry {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly ctx: DriverInvocationContext;
}

const unsupportedError = (providerId: string, operation: SecretProviderOperation) =>
  new SecretProviderOperationError({
    providerId,
    operation,
    reason: "unsupported",
    detail: `This secret provider does not support ${operation}.`,
  });

export const make = Effect.fn("SecretResolver.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"]>;
  readonly appDataDir?: string;
}) {
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const scope = yield* Effect.scope;
  const appDataDir = options.appDataDir ?? "";
  const driversByKind = new Map(
    options.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  const cache = new Map<string, CachedSecret>();
  const unlockedProviders = new Map<string, UnlockedProviderEntry>();
  const semaphore = yield* Semaphore.make(1);

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...unlockedProviders.entries()],
      ([providerId, entry]) => {
        unlockedProviders.delete(providerId);
        return entry.driver.lock === undefined
          ? Effect.void
          : entry.driver
              .lock(entry.config, entry.ctx)
              .pipe(Effect.ignoreCause({ log: true }), Effect.provideContext(context));
      },
      { discard: true },
    ),
  );

  // Only a provider this build can read is cached; anything else fails fast and is checked again
  // on the next read.
  const planFor = (
    providers: ServerSettings["secretProviders"],
    reference: SecretReference,
  ): ReadablePlan | undefined => {
    const provider = providers[reference.provider];
    const entry = provider === undefined ? undefined : driversByKind.get(provider.kind);
    if (provider === undefined || entry === undefined) return undefined;
    const { driver, decodeConfig } = entry;
    if (!driver.definition.isReference(reference.reference)) return undefined;
    const config = decodeConfig(provider.config);
    return Option.isNone(config)
      ? undefined
      : { driver, config: config.value, configKey: JSON.stringify(config.value) };
  };

  // Shares the enclosing lifecycle operation's span.
  const resolveProvider = Effect.fnUntraced(function* (
    providerId: SecretReference["provider"],
    operation: SecretProviderOperation,
  ) {
    const providers = yield* options.secretProviders;
    const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
    if (provider === undefined) {
      return yield* new SecretProviderOperationError({
        providerId,
        operation,
        reason: "not_found",
        detail: `Secret provider "${providerId}" is not configured.`,
      });
    }
    const entry = driversByKind.get(provider.kind);
    if (entry === undefined) {
      return yield* unsupportedError(providerId, operation);
    }
    const config = entry.decodeConfig(provider.config);
    if (Option.isNone(config)) {
      return yield* new SecretProviderOperationError({
        providerId,
        operation,
        reason: "invalid_config",
        detail: `Invalid ${entry.driver.definition.label} configuration.`,
      });
    }
    const ctx: DriverInvocationContext = { providerId, appDataDir, scope };
    return { driver: entry.driver, config: config.value, ctx };
  });

  const isCached = (reference: SecretReference, plan: ReadablePlan) =>
    cache.get(cacheKey(reference))?.config === plan.configKey;

  const answer = (
    references: ReadonlyArray<SecretReference>,
    plans: ReadonlyArray<ReadablePlan | undefined>,
  ) =>
    references.map((reference, index) => {
      const plan = plans[index];
      return plan !== undefined && isCached(reference, plan)
        ? cache.get(cacheKey(reference))?.value
        : undefined;
    });

  // Cache hits answer without the lock, so a read waiting on an unlock never stalls a cached one.
  const read: SecretResolver["Service"]["read"] = Effect.fn("SecretResolver.read")(function* (
    references,
    readOptions,
  ) {
    const fresh = readOptions?.fresh === true;
    const providers = yield* options.secretProviders;
    const plans = references.map((reference) => planFor(providers, reference));
    const isMissing = (reference: SecretReference, index: number) => {
      const plan = plans[index];
      return plan !== undefined && (fresh || !isCached(reference, plan));
    };
    if (!references.some(isMissing)) return answer(references, plans);

    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const wanted = new Map<
          string,
          {
            readonly plan: ReadablePlan;
            readonly byReference: Map<string, Array<SecretReference>>;
          }
        >();
        references.forEach((reference, index) => {
          const plan = plans[index];
          if (plan === undefined || !isMissing(reference, index)) return;
          const group = wanted.get(reference.provider) ?? { plan, byReference: new Map() };
          group.byReference.set(reference.reference, [
            ...(group.byReference.get(reference.reference) ?? []),
            reference,
          ]);
          wanted.set(reference.provider, group);
        });
        const answered = new Map<string, string | undefined>();
        for (const [providerId, { plan, byReference }] of wanted.entries()) {
          const values = yield* plan.driver.read(plan.config, [...byReference.keys()], {
            providerId,
            appDataDir,
            scope,
          });
          [...byReference.values()].forEach((sameReference, index) => {
            const value = values[index];
            const readable = value !== undefined && value.trim() !== "";
            for (const reference of sameReference) {
              answered.set(cacheKey(reference), value);
              if (!fresh || readable || !isCached(reference, plan)) {
                cache.set(cacheKey(reference), { config: plan.configKey, value });
              }
            }
          });
        }
        return fresh
          ? references.map((reference) => answered.get(cacheKey(reference)))
          : answer(references, plans);
      }),
    );
  }, Effect.provideContext(context));

  const invalidate: SecretResolver["Service"]["invalidate"] = (target) =>
    semaphore.withPermits(1)(
      Effect.sync(() => {
        if (target === undefined) {
          cache.clear();
          return;
        }
        if (isReferenceList(target)) {
          for (const reference of target) cache.delete(cacheKey(reference));
          return;
        }
        if (target.providerId === undefined) {
          cache.clear();
          return;
        }
        const prefix = `${target.providerId}\u0000`;
        for (const key of cache.keys()) {
          if (key.startsWith(prefix)) cache.delete(key);
        }
      }),
    );

  const label: SecretResolver["Service"]["label"] = (provider) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers) =>
          (Object.hasOwn(providers, provider) ? providers[provider]?.label.trim() : undefined) ||
          provider,
      ),
    );

  const status = Effect.fn("SecretResolver.status")(function* (
    providerId: SecretReference["provider"],
  ) {
    const { driver, config, ctx } = yield* resolveProvider(providerId, "status");
    if (driver.status === undefined) return yield* unsupportedError(providerId, "status");
    return yield* driver.status(config, ctx).pipe(Effect.provideContext(context));
  });

  const authenticate = Effect.fn("SecretResolver.authenticate")(function* (
    providerId: SecretReference["provider"],
    credentials: SecretProviderAuthCredentials,
  ) {
    const { driver, config, ctx } = yield* resolveProvider(providerId, "authenticate");
    if (driver.authenticate === undefined) {
      return yield* unsupportedError(providerId, "authenticate");
    }
    unlockedProviders.delete(providerId);
    yield* driver.authenticate(config, credentials, ctx).pipe(Effect.provideContext(context));
    yield* invalidate({ providerId });
  });

  const unlock = Effect.fn("SecretResolver.unlock")(function* (
    providerId: SecretReference["provider"],
    masterPassword: string,
  ) {
    const { driver, config, ctx } = yield* resolveProvider(providerId, "unlock");
    if (driver.unlock === undefined) return yield* unsupportedError(providerId, "unlock");
    yield* driver.unlock(config, masterPassword, ctx).pipe(Effect.provideContext(context));
    unlockedProviders.set(providerId, { driver, config, ctx });
    yield* invalidate({ providerId });
  });

  const lock = Effect.fn("SecretResolver.lock")(function* (
    providerId: SecretReference["provider"],
  ) {
    const { driver, config, ctx } = yield* resolveProvider(providerId, "lock");
    if (driver.lock === undefined) return yield* unsupportedError(providerId, "lock");
    unlockedProviders.delete(providerId);
    yield* driver.lock(config, ctx).pipe(Effect.provideContext(context));
    yield* invalidate({ providerId });
  });

  const searchItems = Effect.fn("SecretResolver.searchItems")(function* (
    providerId: SecretReference["provider"],
    query: string,
  ) {
    const { driver, config, ctx } = yield* resolveProvider(providerId, "searchItems");
    if (driver.searchItems === undefined) {
      return yield* unsupportedError(providerId, "searchItems");
    }
    return yield* driver.searchItems(config, query, ctx).pipe(Effect.provideContext(context));
  });

  return SecretResolver.of({
    read,
    invalidate,
    label,
    status,
    authenticate,
    unlock,
    lock,
    searchItems,
  });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretResolver, make(options));
