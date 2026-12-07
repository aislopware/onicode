import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import { describe } from "vite-plus/test";

import * as FeatureMetrics from "./FeatureMetrics.ts";

const fakeSentry = () => {
  const sent: Array<{
    readonly type: "count" | "distribution";
    readonly name: string;
    readonly value: number;
    readonly unit?: string;
    readonly attributes: Record<string, string | boolean>;
  }> = [];
  const api: FeatureMetrics.SentryMetricsApi = {
    count: (name, value, { attributes }) => sent.push({ type: "count", name, value, attributes }),
    distribution: (name, value, { unit, attributes }) =>
      sent.push({ type: "distribution", name, value, unit, attributes }),
  };
  return { api, sent };
};

describe("FeatureMetrics", () => {
  it("lists every metric it defines, so none is dropped as unknown", () => {
    const defined = Object.values<unknown>(FeatureMetrics).filter(
      (value): value is FeatureMetrics.AnyFeatureMetric =>
        typeof value === "object" && value !== null && "name" in value && "attributes" in value,
    );
    assert.sameMembers(
      defined.map((metric) => metric.name),
      FeatureMetrics.FEATURE_METRICS.map((metric) => metric.name),
    );
  });

  it.effect("records a counter in the Effect registry and as a Sentry metric", () =>
    Effect.gen(function* () {
      const { api, sent } = fakeSentry();
      const registry = new Map();
      yield* FeatureMetrics.count(FeatureMetrics.codeModeRuns, {
        provider: "claudeAgent",
        outcome: "timeout",
        errorCode: "unavailable",
      }).pipe(
        Effect.provideService(FeatureMetrics.FeatureMetricSink, api),
        Effect.provideService(Metric.MetricRegistry, registry),
      );
      assert.deepStrictEqual(sent, [
        {
          type: "count",
          name: "code_mode.run",
          value: 1,
          attributes: { provider: "claudeAgent", outcome: "timeout", errorCode: "unavailable" },
        },
      ]);
      const snapshots = yield* Metric.snapshot.pipe(
        Effect.provideService(Metric.MetricRegistry, registry),
      );
      const recorded = snapshots.find((entry) => entry.id === "oni_feature_code_mode_run_total");
      assert.ok(recorded !== undefined && "count" in recorded.state);
      assert.strictEqual(recorded.state.count, 1);
      assert.deepStrictEqual(recorded?.attributes, {
        provider: "claudeAgent",
        outcome: "timeout",
        errorCode: "unavailable",
      });
    }),
  );

  it.effect("sends a Sentry metric inside the span that recorded it", () =>
    Effect.gen(function* () {
      const { api, sent } = fakeSentry();
      const spans: Array<string> = [];
      const sink: FeatureMetrics.SentryMetricsApi = {
        ...api,
        inSpan: (spanId, record) => {
          spans.push(spanId);
          record();
        },
      };
      const callerSpanId = yield* Effect.gen(function* () {
        yield* FeatureMetrics.count(FeatureMetrics.codeModeRuns, {
          provider: "claudeAgent",
          outcome: "timeout",
          errorCode: "unavailable",
        });
        return (yield* Effect.currentSpan).spanId;
      }).pipe(
        Effect.withSpan("caller"),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
      assert.deepStrictEqual(spans, [callerSpanId]);
      assert.lengthOf(sent, 1);
    }),
  );

  it.effect("sends distributions with their unit and drops values outside their domains", () =>
    Effect.gen(function* () {
      const { api, sent } = fakeSentry();
      const leaky = {
        provider: "codex",
        part: "instructions",
        // Values the types refuse still reach the seam from untyped callers.
        serverName: "acme-internal",
        cwd: "/Users/someone/project",
      } as FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.contextBytes.attributes>;
      yield* Effect.all([
        FeatureMetrics.sample(FeatureMetrics.contextBytes, 2048, leaky),
        FeatureMetrics.sample(FeatureMetrics.contextBytes, 10, {
          provider: "my-acp-agent" as FeatureMetrics.ProviderKind,
        }),
        FeatureMetrics.sample(FeatureMetrics.contextBytes, Number.NaN, { provider: "codex" }),
        FeatureMetrics.count(FeatureMetrics.skillActions, {
          action: "install",
          outcome: "failed",
          errorTag: "SkillFetchError",
        }),
        FeatureMetrics.count(FeatureMetrics.skillActions, {
          action: "install",
          errorTag: "failed: /tmp/x",
        }),
      ]).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, api));
      assert.deepStrictEqual(sent, [
        {
          type: "distribution",
          name: "context.bytes",
          value: 2048,
          unit: "byte",
          attributes: { provider: "codex", part: "instructions" },
        },
        { type: "distribution", name: "context.bytes", value: 10, unit: "byte", attributes: {} },
        {
          type: "count",
          name: "skills.action",
          value: 1,
          attributes: { action: "install", outcome: "failed", errorTag: "SkillFetchError" },
        },
        { type: "count", name: "skills.action", value: 1, attributes: { action: "install" } },
      ]);
    }),
  );

  it("beforeSendMetric keeps catalogued metrics, their allowed attributes and the SDK's own", () => {
    const metric: {
      name: string;
      type: string;
      value: number;
      attributes: Record<string, unknown>;
    } = {
      name: "memory.action",
      type: "counter",
      value: 1,
      attributes: {
        action: "save",
        outcome: "hit",
        noteName: "my secret project",
        "sentry.release": "onicode-server@1.0.0",
        "sentry.environment": "production",
        "user.email": "someone@example.com",
      },
    };
    assert.deepStrictEqual(FeatureMetrics.sentryMetricBeforeSend(metric), {
      name: "memory.action",
      type: "counter",
      value: 1,
      attributes: {
        "sentry.release": "onicode-server@1.0.0",
        "sentry.environment": "production",
        action: "save",
        outcome: "hit",
      },
    });
    assert.strictEqual(
      FeatureMetrics.sentryMetricBeforeSend({ name: "something.else", attributes: {} }),
      null,
    );
  });

  it("types refuse attributes outside a metric's closed set", () => {
    const typed: FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.pluginActions.attributes> =
      {
        action: "install",
        // @ts-expect-error a stage the catalogue does not list
        stage: "somewhere",
      };
    const named: FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.pluginActions.attributes> =
      {
        // @ts-expect-error names are never attributes
        pluginName: "acme",
      };
    assert.ok(typed && named);
  });
});
