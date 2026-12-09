import { SecretProviderId, type SecretReference, type ServerSettings } from "@onicode/contracts";
import * as SecretResolverCore from "@onicode/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as Settings from "../serverSettings.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";

type TrackedVaultState = "ready" | "locked" | "signed_out";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const serverConfig = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerConfig.ServerConfig),
    );
    const readProviders = serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.secretProviders),
      Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
    );

    return Layer.effect(
      SecretResolverCore.SecretResolver,
      Effect.gen(function* () {
        const inner = yield* SecretResolverCore.make({
          drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
          secretProviders: readProviders,
          ...(serverConfig === undefined ? {} : { appDataDir: serverConfig.secretsDir }),
        });
        const trackedStates = new Map<string, TrackedVaultState>();

        const providerKindFor = (
          providers: ServerSettings["secretProviders"],
          providerId: string,
        ): FeatureMetrics.VaultProviderKind =>
          FeatureMetrics.vaultProviderKind(
            Object.hasOwn(providers, providerId)
              ? providers[SecretProviderId.make(providerId)]?.kind
              : undefined,
          );

        const read: SecretResolverCore.SecretResolver["Service"]["read"] = Effect.fn(
          "ServerSecretResolver.read",
        )(function* (references, options) {
          const values = yield* inner.read(references, options);
          const failedProviders = new Set<string>();
          for (let index = 0; index < references.length; index += 1) {
            const value = values[index];
            if (value === undefined || value.trim() === "") {
              const reference = references[index];
              if (reference !== undefined) failedProviders.add(reference.provider);
            }
          }
          if (failedProviders.size > 0) {
            const providers = yield* readProviders;
            for (const providerId of failedProviders) {
              if (!Object.hasOwn(providers, providerId)) continue;
              const kind = providerKindFor(providers, providerId);
              const knownState = trackedStates.get(providerId);
              const outcome =
                knownState === "locked"
                  ? "locked"
                  : knownState === "signed_out"
                    ? "signed_out"
                    : kind === "bitwarden" && knownState !== "ready"
                      ? "locked"
                      : "failed";
              yield* FeatureMetrics.count(FeatureMetrics.vaultProviderLockedReads, {
                providerKind: kind,
                outcome,
              });
            }
          }
          return values;
        });

        const innerStatus = inner.status;
        const status =
          innerStatus === undefined
            ? undefined
            : Effect.fn("ServerSecretResolver.status")(function* (
                providerId: SecretReference["provider"],
              ) {
                const result = yield* innerStatus(providerId);
                if (result.state === "ready") trackedStates.set(providerId, "ready");
                else if (result.state === "locked") trackedStates.set(providerId, "locked");
                else if (result.state === "unauthenticated") {
                  trackedStates.set(providerId, "signed_out");
                } else {
                  trackedStates.delete(providerId);
                }
                return result;
              });

        const innerAuthenticate = inner.authenticate;
        const authenticate =
          innerAuthenticate === undefined
            ? undefined
            : Effect.fn("ServerSecretResolver.authenticate")(function* (
                providerId: SecretReference["provider"],
                credentials: Parameters<typeof innerAuthenticate>[1],
              ) {
                yield* innerAuthenticate(providerId, credentials);
                trackedStates.set(providerId, "locked");
              });

        const innerUnlock = inner.unlock;
        const unlock =
          innerUnlock === undefined
            ? undefined
            : Effect.fn("ServerSecretResolver.unlock")(function* (
                providerId: SecretReference["provider"],
                masterPassword: string,
              ) {
                yield* innerUnlock(providerId, masterPassword).pipe(
                  Effect.tapError((error) =>
                    Effect.sync(() => {
                      if (error.reason === "locked") trackedStates.set(providerId, "locked");
                      else if (error.reason === "unauthenticated") {
                        trackedStates.set(providerId, "signed_out");
                      }
                    }),
                  ),
                );
                trackedStates.set(providerId, "ready");
              });

        const innerLock = inner.lock;
        const lock =
          innerLock === undefined
            ? undefined
            : Effect.fn("ServerSecretResolver.lock")(function* (
                providerId: SecretReference["provider"],
              ) {
                yield* innerLock(providerId);
                trackedStates.set(providerId, "locked");
              });

        const innerSearchItems = inner.searchItems;
        const searchItems =
          innerSearchItems === undefined
            ? undefined
            : Effect.fn("ServerSecretResolver.searchItems")(function* (
                providerId: SecretReference["provider"],
                query: string,
              ) {
                return yield* innerSearchItems(providerId, query).pipe(
                  Effect.tapError((error) =>
                    Effect.gen(function* () {
                      if (
                        error.reason !== "locked" &&
                        error.reason !== "unauthenticated" &&
                        error.reason !== "failed"
                      ) {
                        return;
                      }
                      const outcome =
                        error.reason === "unauthenticated" ? "signed_out" : error.reason;
                      if (outcome === "locked" || outcome === "signed_out") {
                        trackedStates.set(providerId, outcome);
                      }
                      const providers = yield* readProviders;
                      yield* FeatureMetrics.count(FeatureMetrics.vaultProviderLockedReads, {
                        providerKind: providerKindFor(providers, providerId),
                        outcome,
                      });
                    }),
                  ),
                );
              });

        return SecretResolverCore.SecretResolver.of({
          read,
          invalidate: inner.invalidate,
          label: inner.label,
          ...(status === undefined ? {} : { status }),
          ...(authenticate === undefined ? {} : { authenticate }),
          ...(unlock === undefined ? {} : { unlock }),
          ...(lock === undefined ? {} : { lock }),
          ...(searchItems === undefined ? {} : { searchItems }),
        });
      }),
    );
  }),
);
