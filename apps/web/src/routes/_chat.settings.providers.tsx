import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@onicode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SyncedProfileStatusBar } from "../components/settings/SyncedProfileStatusBar";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, connectedEnvironments, scope } = useSettingsScope();
  const [runtimeEnvId, setRuntimeEnvId] = useState<EnvironmentId | null>(null);
  const gt = useGT();
  const activeEnvironment =
    (runtimeEnvId !== null
      ? connectedEnvironments.find((candidate) => candidate.environmentId === runtimeEnvId)
      : undefined) ?? environment;
  if (!activeEnvironment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  return (
    <ProviderSettingsPanel
      environmentId={activeEnvironment.environmentId}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === activeEnvironment.environmentId)
              .map((member) => member.id)
          : []
      }
      headerBanner={
        <SyncedProfileStatusBar
          selectedEnvironmentId={activeEnvironment.environmentId}
          onSelectEnvironmentId={setRuntimeEnvId}
          approvalNamespaces={["provider-exec"]}
          showCredentialsSynced
          runtimeSelectorLabel={gt`CLI & auth status:`}
        />
      }
      scoped
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
