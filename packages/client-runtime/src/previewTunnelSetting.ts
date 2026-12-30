import { allowsPreviewTunnel, isManagedSettingPath } from "@onicode/contracts/managedPolicy";
import { msg } from "gt-i18n";

import type { AccessEnvironment } from "./accessMatrix.ts";
import type { EnvironmentPresentation } from "./connection/index.ts";
import { managedCapabilityDenial } from "./contractLabels.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";

/** Each connected environment's preview tunnel, or nothing for a server without the setting. */
export function previewTunnelTargets(
  environments: ReadonlyArray<AccessEnvironment>,
  configOf: (environment: AccessEnvironment) => EnvironmentPresentation["serverConfig"] | undefined,
): ReadonlyArray<SwitchTarget<AccessEnvironment>> {
  return environments.flatMap((environment) => {
    const config = configOf(environment);
    if (
      !environment.online ||
      config == null ||
      config.environment.capabilities.previewTunnelSetting !== true
    ) {
      return [];
    }
    const policy = config.managedPolicy;
    const blocked =
      policy !== undefined &&
      (managedCapabilityDenial(policy, "previewTunnel") !== undefined ||
        isManagedSettingPath(policy, "enablePreviewTunnel"))
        ? msg`Managed by ${{ organization: policy.organization }}.`
        : environment.canWrite
          ? null
          : msg("You don't have permission");
    return [
      {
        environment,
        on: allowsPreviewTunnel(config),
        blocked: { on: blocked, off: blocked },
      },
    ];
  });
}
