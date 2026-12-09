import { WS_METHODS } from "@onicode/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

/** Whether an environment supports secret provider lifecycle controls (authenticate, unlock, lock, search). */
export const offersSecretProviderLifecycle = (
  config:
    | {
        readonly environment: {
          readonly capabilities: { readonly secretProviderLifecycle?: boolean };
        };
      }
    | null
    | undefined,
): boolean => config?.environment.capabilities.secretProviderLifecycle === true;

/**
 * Secret provider lifecycle RPC commands (Bitwarden, 1Password, etc.) per environment.
 * All operations require `providers:manage` via `CLIENT_GUARDED_RPC_SCOPES`.
 */
export function createSecretProvidersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const perProvider = {
    mode: "singleFlight" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: string;
      readonly input: { readonly providerId: string };
    }) => JSON.stringify([environmentId, input.providerId]),
  };

  return {
    status: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:secret-providers:status",
      tag: WS_METHODS.secretProvidersStatus,
    }),
    authenticate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:secret-providers:authenticate",
      tag: WS_METHODS.secretProvidersAuthenticate,
      concurrency: perProvider,
    }),
    unlock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:secret-providers:unlock",
      tag: WS_METHODS.secretProvidersUnlock,
      concurrency: perProvider,
    }),
    lock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:secret-providers:lock",
      tag: WS_METHODS.secretProvidersLock,
      concurrency: perProvider,
    }),
    searchItems: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:secret-providers:search-items",
      tag: WS_METHODS.secretProvidersSearchItems,
    }),
  };
}
