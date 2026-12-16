export interface DesktopSyncPolicyState {
  readonly enabled: boolean;
  readonly allowRelay: boolean;
  readonly allowSkillAutoAccept: boolean;
  readonly organization?: string;
  readonly reason?: string;
}

export interface DesktopProfilePipeEndpoint {
  readonly environmentId: string;
  readonly memberId: string;
  readonly wsUrl: string;
}

export interface DesktopProfilePipeConnectInput {
  readonly profileId: string;
  readonly endpointA: DesktopProfilePipeEndpoint;
  readonly endpointB: DesktopProfilePipeEndpoint;
}

export interface DesktopProfilePipeStatus {
  readonly pipeId: string;
  readonly profileId: string;
  readonly environmentIdA: string;
  readonly environmentIdB: string;
  readonly connectedAt: string;
  readonly framesForwarded: number;
  readonly bytesForwarded: number;
}

declare module "@onicode/contracts" {
  interface DesktopBridge {
    getSyncPolicy?: () => Promise<DesktopSyncPolicyState>;
    profilePipe?: {
      readonly connect: (
        input: DesktopProfilePipeConnectInput,
      ) => Promise<DesktopProfilePipeStatus>;
      readonly disconnect: (pipeId: string) => Promise<void>;
      readonly list: () => Promise<ReadonlyArray<DesktopProfilePipeStatus>>;
    };
  }
}
