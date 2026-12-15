import type { EnvironmentId } from "@onicode/contracts";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentSessionState } from "../../state/session";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SyncedProfileStatusBar } from "./SyncedProfileStatusBar";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { ZeroExposureBrokerSection } from "./ZeroExposureBrokerSection";

export function SecretsSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environment, connectedEnvironments } = useSettingsScope();
  const [runtimeEnvId, setRuntimeEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (runtimeEnvId !== null
      ? connectedEnvironments.find((candidate) => candidate.environmentId === runtimeEnvId)
      : undefined) ?? environment;
  const brokerSupported =
    activeEnvironment?.serverConfig?.environment.capabilities.secretBroker === true;
  return (
    <SettingsPageContainer>
      {activeEnvironment ? (
        <SyncedProfileStatusBar
          selectedEnvironmentId={activeEnvironment.environmentId}
          onSelectEnvironmentId={setRuntimeEnvId}
          runtimeSelectorLabel={gt`Broker host:`}
        />
      ) : null}
      {activeEnvironment && brokerSupported ? (
        <EnvironmentSecretBroker
          key={activeEnvironment.environmentId}
          environment={activeEnvironment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
        />
      ) : activeEnvironment ? (
        <SettingsSection {...setting("secret-broker")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Bitwarden Zero-Exposure Secret Broker is not available on{" "}
              <Var>{activeEnvironment.label}</Var>. It is supported on macOS and Linux (glibc)
              hosts.
            </T>
          </p>
        </SettingsSection>
      ) : (
        <SettingsSection {...setting("secret-broker")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to manage Bitwarden secrets and zero-exposure leases.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentSecretBroker({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  return (
    <div {...setting("secret-broker")}>
      <ZeroExposureBrokerSection environmentId={environmentId} readOnly={readOnly} />
    </div>
  );
}
