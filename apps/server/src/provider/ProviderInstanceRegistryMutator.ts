/** Reconcile closes removed/replaced scopes before creating replacements: at most one live instance per id. */
import type { ProviderInstanceConfigMap, ProviderInstanceId } from "@onicode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface ProviderInstanceRegistryMutatorShape {
  readonly reconcile: (configMap: ProviderInstanceConfigMap) => Effect.Effect<void>;
  /**
   * Rebuilds the instances `select` names from the host environment, once per change of the host
   * PATH since instances were built on it. Drivers find their CLI on the PATH they were built on.
   * A selection that is not `complete` leaves the PATH for the next call to select again.
   */
  readonly rebuildOnHostPathChange: (
    select: Effect.Effect<{
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly complete: boolean;
    }>,
  ) => Effect.Effect<void>;
}

export class ProviderInstanceRegistryMutator extends Context.Service<
  ProviderInstanceRegistryMutator,
  ProviderInstanceRegistryMutatorShape
>()("onicode/provider/ProviderInstanceRegistryMutator") {}
