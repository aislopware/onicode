import * as NodeOS from "node:os";

/**
 * The lower of the 1- and 5-minute load averages, so a minute-long build is not an overload, and
 * the host's logical CPUs: the average counts the whole host, whatever a container's CPU quota.
 * Windows keeps no load average and reports zeros.
 */
export const hostCpuLoad = (
  probes: {
    readonly loadavg: () => ReadonlyArray<number>;
    readonly cpus: () => ReadonlyArray<unknown>;
    readonly availableParallelism: () => number;
  } = NodeOS,
) => {
  const [oneMinute = 0, fiveMinutes = 0] = probes.loadavg();
  return {
    load: Math.min(oneMinute, fiveMinutes),
    cpuCount: Math.max(1, probes.cpus().length || probes.availableParallelism()),
  };
};
