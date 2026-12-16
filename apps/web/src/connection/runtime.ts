import * as ClientState from "@onicode/client-runtime/state/client-state";
import { Connection, type ConnectionTarget } from "@onicode/client-runtime/connection";
import { ClientCapabilities, ClientDiagnostics } from "@onicode/client-runtime/platform";
import type { ServerConfigSubscriptionOptions } from "@onicode/client-runtime/state/server";
import { ShellSnapshotLoader } from "@onicode/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@onicode/client-runtime/state/threads";
import { PullRequestDiffLoader } from "@onicode/client-runtime/state/pull-requests";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import { isLocalEnvironmentDisabled } from "../localEnvironment";
import * as Runtime from "../lib/runtime";
import * as BackgroundActivityReporter from "../lib/backgroundActivityReporter";
import { reportDiagnostic } from "../observability/crashReportingStartup";
import * as ConnectionPlatform from "./platform";

/** Only the local machine's environment feeds theme palettes; skip remote theme streams unless local is off and host lookup runs asynchronously. */
export function shouldSubscribeEnvironmentThemes(target: ConnectionTarget): boolean {
  return target._tag === "PrimaryConnectionTarget" || isLocalEnvironmentDisabled();
}

export const WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  keybindingsOverridesOnly: true,
  sparseSettings: true,
  environmentThemes: shouldSubscribeEnvironmentThemes,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  editorUpdates: true,
  modelCapabilityProfiles: true,
} satisfies ServerConfigSubscriptionOptions;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerDiagnostics = Layer.succeed(ClientDiagnostics, { report: reportDiagnostic });

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
  Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true),
);

const layerClientState = ClientState.layer();

type ConnectionLayerSource =
  | typeof layerClientState
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivityReporter.layerObserver
  | typeof layerDiagnostics
  | typeof BackgroundActivityReporter.layer;

const layerProvidedClientConnection = layerClientState.pipe(
  Layer.provideMerge(layerSnapshotLoader),
  Layer.provideMerge(
    Connection.layerWithOptions({
      ...WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
      pingInterval: "10 seconds",
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      BackgroundActivityReporter.layerObserver,
      layerDiagnostics,
    ),
  ),
);

const layerConnection = BackgroundActivityReporter.layer.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = Atom.runtime(layerConnection);
