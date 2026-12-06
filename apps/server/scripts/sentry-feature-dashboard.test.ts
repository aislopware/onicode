import { describe, expect, it } from "vite-plus/test";

import * as FeatureMetrics from "../src/observability/FeatureMetrics.ts";
import { dashboardBody, metricField, WIDGETS } from "./sentry-feature-dashboard.ts";

describe("sentry-feature-dashboard", () => {
  it("charts every catalogued feature metric", () => {
    const charted = new Set(WIDGETS.map((widget) => widget.metric.name));
    expect(
      FeatureMetrics.FEATURE_METRICS.map((metric) => metric.name).filter(
        (name) => !charted.has(name),
      ),
    ).toEqual([]);
  });

  it("queries trace metrics by name, type and unit", () => {
    const [first] = dashboardBody(7).widgets;
    expect(first?.widgetType).toBe("tracemetrics");
    expect(first?.queries[0]?.aggregates).toEqual(["sum(value,code_mode.run,counter,none)"]);
    expect(metricField("p95", FeatureMetrics.codeModeRunDuration)).toBe(
      "p95(value,code_mode.run.duration,distribution,millisecond)",
    );
  });
});
