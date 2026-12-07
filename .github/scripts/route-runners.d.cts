type RunsOn = string | ReadonlyArray<string>;

export const OFFICE: ReadonlyArray<string>;
export const HOSTED: string;
export const MAC: ReadonlyArray<string>;
export const MAC_HOSTED: string;

export function plan(options: {
  jobs: ReadonlyArray<string>;
  idle: number;
  override: "office" | "hosted" | undefined;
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
}): "office" | "hosted" | undefined;

export function macRunsOn(options: {
  repository: string | undefined;
  ref: string | undefined;
  eventName: string | undefined;
  heartbeat: string | undefined;
  now: number;
}): RunsOn;
