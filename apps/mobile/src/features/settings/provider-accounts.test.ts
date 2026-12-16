import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderInstanceConfigMap,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { canRemoveProviderInstance, managedAcpAgentIdForRemoval } from "./provider-accounts";

describe("mobile provider account removal helpers", () => {
  it("allows removing configured opt-in defaults and custom instances while protecting permanent defaults and managed entries", () => {
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const antigravityId = ProviderInstanceId.make("antigravity");
    const customAntigravityId = ProviderInstanceId.make("antigravity-2");
    const cursorId = ProviderInstanceId.make("cursor");

    const providerInstances: ProviderInstanceConfigMap = {
      [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
      [customAntigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
    };

    // Permanent built-in defaults stay Reset-only.
    expect(
      canRemoveProviderInstance({
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        providerInstances,
        managedPolicy: undefined,
      }),
    ).toBe(false);
    expect(
      canRemoveProviderInstance({
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstances,
        managedPolicy: undefined,
      }),
    ).toBe(false);

    // Added opt-in default slots and custom instances are removable.
    expect(
      canRemoveProviderInstance({
        instanceId: antigravityId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstances,
        managedPolicy: undefined,
      }),
    ).toBe(true);
    expect(
      canRemoveProviderInstance({
        instanceId: customAntigravityId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstances,
        managedPolicy: undefined,
      }),
    ).toBe(true);

    // Unconfigured opt-in placeholders are not removable.
    expect(
      canRemoveProviderInstance({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        providerInstances,
        managedPolicy: undefined,
      }),
    ).toBe(false);

    // Managed policy locks block removal.
    const managedPolicy = {
      lockedSettings: [`providerInstances.${antigravityId}`],
    } as unknown as ManagedPolicySummary;
    expect(
      canRemoveProviderInstance({
        instanceId: antigravityId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstances,
        managedPolicy,
      }),
    ).toBe(false);
  });

  it("returns the managed ACP agentId only for non-local acpRegistry instances", () => {
    expect(
      managedAcpAgentIdForRemoval({
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        config: { source: "registry", agentId: "acme-agent" },
      }),
    ).toBe("acme-agent");

    expect(
      managedAcpAgentIdForRemoval({
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        config: { source: "local", agentId: "acme-agent", commandPath: "/bin/acme" },
      }),
    ).toBeNull();

    expect(
      managedAcpAgentIdForRemoval({
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
      }),
    ).toBeNull();
  });
});
