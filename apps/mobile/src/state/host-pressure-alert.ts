import type { EnvironmentServerConfig } from "@onicode/client-runtime/connection";
import {
  type HostPressureDismissals,
  shownHostPressureKinds,
} from "@onicode/client-runtime/host-pressure-dismissals";
import type { EnvironmentId, HostPressure, HostPressureKind } from "@onicode/contracts";

export interface StrainedHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Severe kinds this device has not hidden, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly canForceStop: boolean;
}

export interface HostPressureAlert {
  readonly strained: ReadonlyArray<StrainedHost>;
  /** Whether the user has other machines, so a lone strained one is named. */
  readonly named: boolean;
}

const sameStrainedHost = (left: StrainedHost, right: StrainedHost) =>
  left.environmentId === right.environmentId &&
  left.label === right.label &&
  left.pressure === right.pressure &&
  left.canForceStop === right.canForceStop &&
  left.kinds.length === right.kinds.length &&
  left.kinds.every((kind, index) => kind === right.kinds[index]);

/** Whether a hide still ends at a later time, so the alert needs a clock to bring it back. */
export const hasTimedHostPressureDismissal = (dismissals: HostPressureDismissals, now: number) =>
  dismissals.some((dismissal) => dismissal.until !== null && dismissal.until > now);

/**
 * Connected machines with severe pressure this device has not hidden. An unchanged warning keeps
 * the previous object, since every header reads it from context.
 */
export function nextHostPressureAlert(
  previous: HostPressureAlert | null,
  input: {
    readonly configs: ReadonlyMap<EnvironmentId, Pick<EnvironmentServerConfig, "environment">>;
    readonly pressures: ReadonlyMap<EnvironmentId, HostPressure>;
    readonly dismissals: HostPressureDismissals;
    readonly now: number;
  },
): HostPressureAlert | null {
  const strained = [...input.configs].flatMap(
    ([environmentId, config]): ReadonlyArray<StrainedHost> => {
      const pressure = input.pressures.get(environmentId);
      if (pressure === undefined) return [];
      const target = { environmentId, pressure };
      const kinds = shownHostPressureKinds(input.dismissals, target, input.now);
      return kinds.length > 0
        ? [
            {
              environmentId,
              label: config.environment.label,
              pressure,
              kinds,
              canForceStop: config.environment.capabilities.threadForceStop === true,
            },
          ]
        : [];
    },
  );
  if (strained.length === 0) return null;
  const named = input.configs.size > 1;
  return previous !== null &&
    previous.named === named &&
    previous.strained.length === strained.length &&
    previous.strained.every((entry, index) => sameStrainedHost(entry, strained[index]!))
    ? previous
    : { strained, named };
}
