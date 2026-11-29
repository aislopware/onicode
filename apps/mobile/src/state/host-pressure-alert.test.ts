import type { EnvironmentServerConfig } from "@onicode/client-runtime/connection";
import { hideHostPressure } from "@onicode/client-runtime/host-pressure-dismissals";
import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hasTimedHostPressureDismissal, nextHostPressureAlert } from "./host-pressure-alert";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const studioConfig = { environment: { label: "Studio", capabilities: {} } } as unknown as Pick<
  EnvironmentServerConfig,
  "environment"
>;
const configs = new Map([[studio, studioConfig]]);
const pressure: HostPressure = {
  ...CALM_HOST_PRESSURE,
  cpu: "severe",
  disk: "severe",
  severeSince: { cpu: 1_000, disk: 2_000 },
};
const pressures = new Map([[studio, pressure]]);

describe("nextHostPressureAlert", () => {
  it("leaves out hidden kinds and keeps the alert object while nothing it shows changes", () => {
    const shown = nextHostPressureAlert(null, { configs, pressures, dismissals: [], now: 0 });
    expect(shown?.strained.map((entry) => entry.kinds)).toEqual([["disk", "cpu"]]);
    expect(nextHostPressureAlert(shown, { configs, pressures, dismissals: [], now: HOUR })).toBe(
      shown,
    );

    const diskHidden = hideHostPressure(
      [],
      [{ environmentId: studio, pressure, kinds: ["disk"] }],
      "hour",
      0,
    );
    const cpuOnly = nextHostPressureAlert(shown, {
      configs,
      pressures,
      dismissals: diskHidden,
      now: 60_000,
    });
    expect(cpuOnly?.strained.map((entry) => entry.kinds)).toEqual([["cpu"]]);
    expect(
      nextHostPressureAlert(cpuOnly, { configs, pressures, dismissals: diskHidden, now: 120_000 }),
    ).toBe(cpuOnly);
    expect(
      nextHostPressureAlert(cpuOnly, { configs, pressures, dismissals: diskHidden, now: HOUR })
        ?.strained[0]?.kinds,
    ).toEqual(["disk", "cpu"]);

    const allHidden = hideHostPressure(
      [],
      [{ environmentId: studio, pressure, kinds: ["disk", "cpu"] }],
      "untilClear",
      0,
    );
    expect(
      nextHostPressureAlert(shown, { configs, pressures, dismissals: allHidden, now: HOUR }),
    ).toBeNull();
    // A spent hide needs no clock; an "until it clears" one never does.
    expect(hasTimedHostPressureDismissal(diskHidden, 60_000)).toBe(true);
    expect(hasTimedHostPressureDismissal(diskHidden, HOUR)).toBe(false);
    expect(hasTimedHostPressureDismissal(allHidden, 0)).toBe(false);
  });
});
