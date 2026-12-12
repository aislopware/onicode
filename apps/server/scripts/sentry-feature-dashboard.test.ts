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
    const failures = dashboardBody(7).widgets.find(
      (widget) => widget.title === "run_code failure reasons",
    );
    expect(failures?.queries[0]?.conditions).toBe("has:errorCode");
    expect(first?.queries[0]?.conditions).toBe("");
    // Sentry rejects other display types for trace metrics.
    const supported = new Set(["area", "bar", "big_number", "categorical_bar", "heatmap", "line"]);
    expect(
      dashboardBody(7)
        .widgets.map((widget) => widget.displayType)
        .filter((type) => !supported.has(type)),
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
    const pr4bWidgets = dashboardBody(7).widgets.filter((widget) =>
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
    const recoveryWidget = dashboardBody(7).widgets.find(
      (widget) => widget.title === "Provider recovery auto-continuations",
    );
    expect(recoveryWidget?.queries[0]?.columns).toEqual(["provider", "kind", "outcome"]);
  });
});
