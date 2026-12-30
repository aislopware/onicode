import type { EnvironmentId } from "@onicode/contracts/baseSchemas";

/** Onicode has no T3 Connect environments to remove. */
export function RemoveT3ConnectEnvironmentDialog(_props: {
  readonly environmentLabel: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return null;
}
