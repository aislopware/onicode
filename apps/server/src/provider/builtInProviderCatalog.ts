import type { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";
import type * as Stream from "effect/Stream";
import type { ManagedServerProvider } from "@onicode/provider-core/server/snapshot";

export type ProviderSnapshotSource = {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly getSnapshot: ManagedServerProvider["getSnapshot"];
  readonly refresh: ManagedServerProvider["refresh"];
  readonly streamChanges: Stream.Stream<ServerProvider>;
};
