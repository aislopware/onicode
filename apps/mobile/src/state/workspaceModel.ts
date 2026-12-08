import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellSummary,
} from "@onicode/client-runtime/state/shell";
import type { MarkedText } from "@onicode/client-runtime/errors";
import type { EnvironmentId, ServerConfig } from "@onicode/contracts";

import {
  type EnvironmentConnectionPhase,
  type NetworkStatus,
} from "@onicode/client-runtime/connection";

import type { EnvironmentConnectionSummary as WorkspaceEnvironment } from "@onicode/client-runtime/state/presentation";

export type { EnvironmentConnectionSummary as WorkspaceEnvironment } from "@onicode/client-runtime/state/presentation";

export interface WorkspaceConnectionState {
  readonly isLoadingConnections: boolean;
  readonly hasConnections: boolean;
  readonly hasReadyEnvironment: boolean;
  readonly hasConnectingEnvironment: boolean;
  readonly connectingEnvironments: ReadonlyArray<WorkspaceEnvironment>;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly networkStatus: NetworkStatus;
}

export interface WorkspaceState extends WorkspaceConnectionState {
  readonly hasLoadedShellSnapshot: boolean;
  readonly hasPendingShellSnapshot: boolean;
  readonly hasSyncingConnectedEnvironment: boolean;
  readonly shellSnapshotError: string | null;
}

function overallConnectionState(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  networkStatus: NetworkStatus,
): EnvironmentConnectionPhase {
  if (environments.length === 0) {
    return "available";
  }
  if (networkStatus === "offline") {
    return "offline";
  }
  if (environments.some((environment) => environment.connectionState === "connected")) {
    return "connected";
  }
  if (environments.some((environment) => environment.connectionState === "reconnecting")) {
    return "reconnecting";
  }
  if (environments.some((environment) => environment.connectionState === "connecting")) {
    return "connecting";
  }
  if (environments.some((environment) => environment.connectionState === "unsupported")) {
    return "unsupported";
  }
  if (environments.some((environment) => environment.connectionState === "error")) {
    return "error";
  }
  if (environments.some((environment) => environment.connectionState === "offline")) {
    return "offline";
  }
  return "available";
}

/**
 * The enabled machines a workspace does not wait for or report: those that are often offline
 * and do not answer, while another machine is connected or can connect. Next to blocked
 * machines alone, such a machine is still the user's workspace.
 */
export function leftOutEnvironmentIds(
  environments: ReadonlyArray<WorkspaceEnvironment>,
): ReadonlySet<EnvironmentId> {
  const active = environments.filter((environment) => environment.isEnabled);
  const hasAlternative = active.some(
    (environment) =>
      !environment.isExpectedOffline &&
      (environment.connectionState === "connected" ||
        environment.connectionState === "connecting" ||
        environment.connectionState === "reconnecting"),
  );
  return new Set(
    hasAlternative
      ? active
          .filter((environment) => environment.isExpectedOffline)
          .map((environment) => environment.environmentId)
      : [],
  );
}

export function projectWorkspaceConnectionState(input: {
  readonly isReady: boolean;
  readonly networkStatus: NetworkStatus;
  readonly environments: ReadonlyArray<WorkspaceEnvironment>;
}): WorkspaceConnectionState {
  const activeEnvironments = input.environments.filter((environment) => environment.isEnabled);
  const leftOut = leftOutEnvironmentIds(input.environments);
  const reportedEnvironments = activeEnvironments.filter(
    (environment) => !leftOut.has(environment.environmentId),
  );
  const failedEnvironment = reportedEnvironments.find(
    (environment) => environment.connectionError !== null,
  );
  const connectingEnvironments = reportedEnvironments.filter(
    (environment) =>
      environment.connectionState === "connecting" ||
      environment.connectionState === "reconnecting",
  );

  return {
    isLoadingConnections: !input.isReady,
    hasConnections: input.environments.length > 0,
    hasReadyEnvironment:
      input.networkStatus !== "offline" &&
      activeEnvironments.some((environment) => environment.connectionState === "connected"),
    hasConnectingEnvironment: connectingEnvironments.length > 0,
    connectingEnvironments,
    connectionState: overallConnectionState(reportedEnvironments, input.networkStatus),
    connectionError: failedEnvironment?.connectionError ?? null,
    ...(failedEnvironment?.i18nConnectionError !== undefined
      ? { i18nConnectionError: failedEnvironment.i18nConnectionError }
      : {}),
    networkStatus: input.networkStatus,
  };
}

export function projectWorkspaceState(input: {
  readonly isReady: boolean;
  readonly networkStatus: NetworkStatus;
  readonly environments: ReadonlyArray<WorkspaceEnvironment>;
  readonly shellSummary: EnvironmentShellSummary;
  readonly hasSyncingConnectedEnvironment: boolean;
}): WorkspaceState {
  return {
    ...projectWorkspaceConnectionState(input),
    hasLoadedShellSnapshot: input.shellSummary.hasSnapshot,
    hasPendingShellSnapshot: input.shellSummary.hasSynchronizingShell,
    hasSyncingConnectedEnvironment: input.hasSyncingConnectedEnvironment,
    shellSnapshotError: input.shellSummary.firstError,
  };
}

// The atom starts at EMPTY_SHELL_STATE itself; any state after the cache read is a new object.
export function isEnvironmentShellPending(state: EnvironmentShellState): boolean {
  return state === EMPTY_SHELL_STATE || state.status === "synchronizing";
}

// Reconnecting environments keep their last failure, so an error alone does not end the wait.
export function isWorkspaceCatalogPending(state: WorkspaceState): boolean {
  return (
    state.networkStatus !== "offline" &&
    (state.hasConnectingEnvironment || state.hasSyncingConnectedEnvironment)
  );
}

export type ServerConfigByEnvironmentId = ReadonlyMap<EnvironmentId, ServerConfig>;
