import { mSource, msg, plural, part } from "gt-react-native";

import { type MessageResolver } from "../../i18n/messages";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import type { WorkspaceState } from "../../state/workspaceModel";

export interface WorkspaceConnectionStatusPresentation {
  readonly label: string;
  readonly showsProgress: boolean;
  /** Listed rows are checking in: a static accent status with a sync symbol, not a spinner. */
  readonly syncing: boolean;
}

function shouldShowWorkspaceConnectionStatus(state: WorkspaceState): boolean {
  if (state.networkStatus === "offline") return true;
  if (state.hasReadyEnvironment) return state.hasSyncingConnectedEnvironment;
  return (
    state.connectionError !== null ||
    state.hasConnectingEnvironment ||
    state.hasPendingShellSnapshot ||
    (state.hasLoadedShellSnapshot && !state.hasReadyEnvironment)
  );
}

function workspaceConnectionStatusLabel(state: WorkspaceState, resolve: MessageResolver): string {
  if (state.networkStatus === "offline") return resolve(msg("You are offline"));
  if (state.hasReadyEnvironment && state.hasSyncingConnectedEnvironment) {
    return state.hasLoadedShellSnapshot
      ? resolve(msg("Syncing threads…"))
      : resolve(msg("Loading threads…"));
  }
  if (state.connectingEnvironments.length === 1) {
    return resolve(
      msg`Reconnecting to ${{ environment: state.connectingEnvironments[0]!.environmentLabel }}`,
    );
  }
  if (state.connectingEnvironments.length > 1) {
    return resolve(
      msg`${plural(
        { count: state.connectingEnvironments.length },
        {
          one: part`Reconnecting ${{ count: state.connectingEnvironments.length }} environment`,
          other: part`Reconnecting ${{ count: state.connectingEnvironments.length }} environments`,
        },
      )}`,
    );
  }
  const connectionError = runtimeConnectionErrorText(state, resolve);
  if (connectionError !== null) return connectionError;
  if (state.hasPendingShellSnapshot) {
    return state.hasLoadedShellSnapshot
      ? resolve(msg("Syncing threads…"))
      : resolve(msg("Loading threads…"));
  }
  return resolve(msg("Not connected"));
}

export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
  resolve: MessageResolver = mSource,
  syncingRows = false,
): WorkspaceConnectionStatusPresentation | null {
  const shown = shouldShowWorkspaceConnectionStatus(state);
  if (
    syncingRows &&
    state.networkStatus !== "offline" &&
    (!shown || (state.hasReadyEnvironment && state.hasLoadedShellSnapshot))
  ) {
    return { label: resolve(msg("Syncing threads…")), showsProgress: false, syncing: true };
  }
  if (!shown) return null;
  return {
    label: workspaceConnectionStatusLabel(state, resolve),
    showsProgress:
      state.networkStatus !== "offline" &&
      (state.hasReadyEnvironment || state.connectionError === null) &&
      (state.connectingEnvironments.length > 0 || state.hasPendingShellSnapshot),
    syncing: false,
  };
}
