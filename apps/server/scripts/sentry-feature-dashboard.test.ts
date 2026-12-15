import { describe, expect, it } from "vite-plus/test";

import * as FeatureMetrics from "../src/observability/FeatureMetrics.ts";
import {
  DASHBOARD_GROUPS,
  dashboardBodies,
  MAX_WIDGETS_PER_DASHBOARD,
  metricField,
  WIDGETS,
} from "./sentry-feature-dashboard.ts";

describe("sentry-feature-dashboard", () => {
  it("charts every catalogued feature metric", () => {
    const charted = new Set(WIDGETS.map((widget) => widget.metric.name));
    expect(
      FeatureMetrics.FEATURE_METRICS.map((metric) => metric.name).filter(
        (name) => !charted.has(name),
      ),
    ).toEqual([]);
  });

  it("keeps every dashboard below Sentry's 30-widget limit with unique titles", () => {
    const bodies = dashboardBodies(7);
    expect(bodies).toHaveLength(DASHBOARD_GROUPS.length);
    const titles = bodies.map((body) => body.title);
    expect(new Set(titles).size).toBe(titles.length);
    for (const body of bodies) {
      expect(body.widgets.length).toBeGreaterThan(0);
      expect(body.widgets.length).toBeLessThanOrEqual(MAX_WIDGETS_PER_DASHBOARD);
      expect(body.widgets[0]?.layout).toEqual({ x: 0, y: 0, w: 3, h: 2, minH: 2 });
    }
    expect(bodies.flatMap((body) => body.widgets)).toHaveLength(WIDGETS.length);
  });

  it("queries trace metrics by name, type and unit", () => {
    const allWidgets = dashboardBodies(7).flatMap((body) => body.widgets);
    const [first] = allWidgets;
    expect(first?.widgetType).toBe("tracemetrics");
    expect(first?.queries[0]?.aggregates).toEqual(["sum(value,code_mode.run,counter,none)"]);
    const failures = allWidgets.find((widget) => widget.title === "run_code failure reasons");
    expect(failures?.queries[0]?.conditions).toBe("has:errorCode");
    expect(first?.queries[0]?.conditions).toBe("");
    // Sentry rejects other display types for trace metrics.
    const supported = new Set(["area", "bar", "big_number", "categorical_bar", "heatmap", "line"]);
    expect(
      allWidgets.map((widget) => widget.displayType).filter((type) => !supported.has(type)),
    ).toEqual([]);
    expect(metricField("p95", FeatureMetrics.codeModeRunDuration)).toBe(
      "p95(value,code_mode.run.duration,distribution,millisecond)",
    );
    expect(metricField("sum", FeatureMetrics.storageCleanupBytes)).toBe(
      "sum(value,storage.cleanup_bytes,counter,byte)",
    );
    expect(metricField("sum", FeatureMetrics.storageAgyGcFamilies)).toBe(
      "sum(value,storage.agy_gc_families,counter,none)",
    );
    expect(metricField("sum", FeatureMetrics.storageAgyGcBytes)).toBe(
      "sum(value,storage.agy_gc_bytes,counter,byte)",
    );
    expect(metricField("p95", FeatureMetrics.memoryIndexBytes)).toBe(
      "p95(value,memory.index.bytes,distribution,byte)",
    );
    const pr4bWidgets = allWidgets.filter((widget) =>
      [
        "Memory index size by part",
        "Memory recall hits by thread kind",
        "Memory tidy suggestions",
        "Profile sync repository bindings",
        "Profile sync backfill",
        "Profile sync coverage",
      ].includes(widget.title),
    );
    expect(pr4bWidgets).toHaveLength(6);
    expect(metricField("p95", FeatureMetrics.providerRecoveryDuration)).toBe(
      "p95(value,provider.recovery.duration,distribution,millisecond)",
    );
    const recoveryWidget = allWidgets.find(
      (widget) => widget.title === "Provider recovery auto-continuations",
    );
    expect(recoveryWidget?.queries[0]?.columns).toEqual(["provider", "kind", "outcome"]);
  });
});
