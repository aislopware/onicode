import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { ReactNode } from "react";

import type { EnvironmentPresentation } from "../../state/environments";

/** Onicode ships without T3 Connect, so no account lists environments to connect. */
export function CloudEnvironmentConnectRows({
  empty = null,
}: {
  readonly only?: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly refreshWhileEmpty?: boolean;
  readonly empty?: ReactNode;
  readonly selection?: {
    readonly selectedIds: ReadonlySet<EnvironmentId>;
    readonly onChange: (environmentId: EnvironmentId, selected: boolean) => void;
  };
}) {
  return empty;
}
