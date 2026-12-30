import type { AuthPairingLink } from "@onicode/contracts/auth";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { M } from "gt-react-native";

/** Onicode has no T3 Connect devices to approve. */
export function ConnectDeviceApprovalCoordinator() {
  return null;
}

export function reviewWaitingConnectDevice(
  _input: {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly pairingLinks: ReadonlyArray<AuthPairingLink>;
    readonly pairingLinkId: string;
  },
  _resolve: M,
): void {}
