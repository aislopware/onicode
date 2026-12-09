/// <reference types="vite-plus/client" />

import type { DesktopBridge, ThreadId } from "@onicode/contracts";

export interface DesktopClientSyncShadowEntry {
  readonly hlcWall: number;
  readonly hlcCnt: number;
  readonly valueHash: string;
}

export interface DesktopClientSyncShadow {
  readonly version: 1;
  readonly profileId: string | null;
  readonly keys: Readonly<Record<string, DesktopClientSyncShadowEntry>>;
}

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
    getClientSyncShadow?: () => Promise<DesktopClientSyncShadow | null>;
    setClientSyncShadow?: (shadow: DesktopClientSyncShadow) => Promise<void>;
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

interface ImportMetaEnv {
  readonly VITE_HTTP_URL: string;
  readonly VITE_WS_URL: string;
  readonly VITE_RELEASE_CHANNEL: string;
  readonly ONICODE_DESKTOP_UPDATE_REPOSITORY: string;
  readonly APP_VERSION: string;
  readonly ONICODE_SENTRY_BUILD: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
    /** Dev builds only, from DevReplayHost. Agents call these from the browser console. */
    onidev?: {
      readonly replayScenarios: () => ReadonlyArray<string>;
      readonly replay: (scenario?: string) => Promise<ThreadId>;
    };
  }
}
