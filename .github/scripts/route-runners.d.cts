type RunsOn = string | ReadonlyArray<string>;

export const OFFICE: ReadonlyArray<string>;
export const HOSTED: string;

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
