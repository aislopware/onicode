type RunsOn = string | ReadonlyArray<string>;

export const GCE: ReadonlyArray<string>;
export const HOSTED: string;
export const MAC: ReadonlyArray<string>;
export const MAC_HOSTED: string;
export const IOS_HOSTED: string;

export function plan(options: {
  jobs: ReadonlyArray<string>;
  idle: number;
  idleShards?: ReadonlyArray<number>;
  override: "gce" | "hosted" | undefined;
}): Record<string, RunsOn>;

export function overrideFor(options: {
  repository: string;
  eventName: string;
  event: {
    pull_request?: {
      head?: { repo?: { full_name?: string } | null };
      labels?: ReadonlyArray<{ name: string }>;
    };
  };
  paused?: boolean;
}): "gce" | "hosted" | undefined;

export function macRunsOn(options: {
  repository: string | undefined;
  ref: string | undefined;
  eventName: string | undefined;
  heartbeat: string | undefined;
  now: number;
  hosted?: string;
}): RunsOn;

export function parseJobArgs(args: ReadonlyArray<string>): {
  jobs: ReadonlyArray<string>;
  macJobs: ReadonlyArray<string>;
  iosJobs: ReadonlyArray<string>;
};

export function parseRunnerVms(
  raw: string | undefined,
): ReadonlyArray<{ project: string; zone: string; instance: string }>;

export function idleGceRunners(
  token: string | undefined,
  fetchImpl?: typeof fetch,
): Promise<{ total: number; idleShards: ReadonlyArray<number> } | null>;

export function syncAndWakeGceVms(
  options: {
    vms: ReadonlyArray<{ project: string; zone: string; instance: string }>;
    neededJobs: number;
    githubIdle: number;
    githubIdleShards?: ReadonlyArray<number>;
    wifProvider: string | undefined;
    wifSa: string | undefined;
    oidcUrl: string | undefined;
    oidcToken: string | undefined;
    nowMs?: number;
  },
  fetchImpl?: typeof fetch,
): Promise<{
  checked: boolean;
  readyVms: number;
  started: number;
  staging: number;
  effectiveIdle: number;
  effectiveShards: ReadonlyArray<number>;
  allowedShards: Set<number>;
}>;

export function waitForGceRunners(options: {
  token: string | undefined;
  initialIdle: number;
  initialShards?: ReadonlyArray<number>;
  targetIdle: number;
  minWaitMs?: number;
  waitMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ total: number; idleShards: ReadonlyArray<number> }>;
