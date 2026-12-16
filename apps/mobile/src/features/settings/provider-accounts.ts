import {
  defaultInstanceIdForDriver,
  isManagedSettingPath,
  isUnconfiguredDefaultInstanceEnabled,
  ProviderDriverKind,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
} from "@onicode/contracts";

function configString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function canRemoveProviderInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerInstances: ProviderInstanceConfigMap;
  readonly managedPolicy: ManagedPolicySummary | undefined;
}): boolean {
  const isPermanentDefault =
    input.instanceId === defaultInstanceIdForDriver(input.driver) &&
    isUnconfiguredDefaultInstanceEnabled(input.instanceId);
  if (isPermanentDefault) return false;
  if (!Object.hasOwn(input.providerInstances, input.instanceId)) return false;
  return !isManagedSettingPath(input.managedPolicy, `providerInstances.${input.instanceId}`);
}

export function managedAcpAgentIdForRemoval(
  instance: ProviderInstanceConfig | undefined,
): string | null {
  if (instance === undefined || instance.driver !== ProviderDriverKind.make("acpRegistry")) {
    return null;
  }
  if (configString(instance.config, "source") === "local") return null;
  return configString(instance.config, "agentId");
}
