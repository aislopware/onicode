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
    count: (name, value, options) =>
      sent.push({
        type: "count",
        name,
        value,
        ...(options.unit === undefined ? {} : { unit: options.unit }),
        attributes: options.attributes,
      }),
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
        scope: "global",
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
        scope: "global",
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

  it("forbids Sentry-scrubbed words in profile_sync.*, vault_provider.*, and vault_broker.* names, attributes, and enum values", () => {
    // Sentry scrubs any substring matching `auth`, `secret`, `token`, `key`, or `password` (including `"authored"`).
    const forbidden = /auth|secret|token|key|password/i;
    const syncAndVault = FeatureMetrics.FEATURE_METRICS.filter(
      (metric) =>
        metric.name.startsWith("profile_sync.") ||
        metric.name.startsWith("vault_provider.") ||
        metric.name.startsWith("vault_broker."),
    );
    assert.sameMembers(
      syncAndVault.map((metric) => metric.name),
      [
        "profile_sync.session",
        "profile_sync.entries",
        "profile_sync.bytes",
        "profile_sync.reconcile_ms",
        "profile_sync.held",
        "profile_sync.approval",
        "profile_sync.relay",
        "profile_sync.mass_delete_blocked",
        "profile_sync.repo_bind",
        "profile_sync.backfill",
        "profile_sync.coverage",
        "profile_sync.drift_repaired",
        "profile_sync.grant_refresh_guard",
        "profile_sync.convergence_ms",
        "profile_sync.session_fallback",
        "vault_provider.locked_reads",
        "vault_broker.lifecycle",
        "vault_broker.operation",
        "vault_broker.approval",
        "vault_broker.fetch.duration",
      ],
    );

    const violations: Array<string> = [];
    for (const metric of syncAndVault) {
      if (forbidden.test(metric.name)) {
        violations.push(`metric:${metric.name}`);
      }
      for (const [attrName, domain] of Object.entries(metric.attributes)) {
        if (forbidden.test(attrName)) {
          violations.push(`${metric.name}.attr:${attrName}`);
        }
        if (Array.isArray(domain)) {
          for (const literal of domain) {
            if (forbidden.test(literal)) {
              violations.push(`${metric.name}.${attrName}=${literal}`);
            }
          }
        }
      }
    }
    assert.deepStrictEqual(violations, []);
  });

  it("maps profile sync and vault provider categories into low-cardinality scrubber-safe enums", () => {
    assert.strictEqual(FeatureMetrics.vaultProviderKind("bitwarden"), "bitwarden");
    assert.strictEqual(FeatureMetrics.vaultProviderKind("one_password"), "one_pass");
    assert.strictEqual(FeatureMetrics.vaultProviderKind("custom"), "other");
    assert.strictEqual(FeatureMetrics.vaultProviderKind(undefined), "other");

    assert.strictEqual(FeatureMetrics.profileSyncMassDeleteNamespace("keybinding"), "shortcuts");
    assert.strictEqual(FeatureMetrics.profileSyncMassDeleteNamespace("skill"), "skill");
    assert.strictEqual(FeatureMetrics.profileSyncMassDeleteNamespace("future-ns"), "other");

    assert.strictEqual(
      FeatureMetrics.profileSyncApprovalNamespace("provider-exec"),
      "provider_exec",
    );
    assert.strictEqual(FeatureMetrics.profileSyncApprovalNamespace("theme-css"), "theme_css");
    assert.strictEqual(FeatureMetrics.profileSyncApprovalNamespace("text-generator"), "other");

    assert.strictEqual(FeatureMetrics.profileSyncEntryClass("settings"), "a");
    assert.strictEqual(FeatureMetrics.profileSyncEntryClass("skill"), "b");
    assert.strictEqual(FeatureMetrics.profileSyncEntryClass("unknown-future-ns"), "opaque");
  });

  it.effect(
    "serializes boolean metric attributes as strings so Sentry tracemetrics indexes them",
    () =>
      Effect.gen(function* () {
        const { api, sent } = fakeSentry();
        yield* FeatureMetrics.sample(FeatureMetrics.codeModeResultBytes, 4096, {
          provider: "antigravity",
          spilled: true,
        }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, api));
        assert.deepStrictEqual(sent, [
          {
            type: "distribution",
            name: "code_mode.run.result_bytes",
            value: 4096,
            unit: "byte",
            attributes: { provider: "antigravity", spilled: "true" },
          },
        ]);
        assert.deepStrictEqual(
          FeatureMetrics.sentryMetricBeforeSend({
            name: "code_mode.run.result_bytes",
            attributes: { provider: "antigravity", spilled: false } as Record<string, unknown>,
          })?.attributes,
          { provider: "antigravity", spilled: "false" },
        );
        assert.deepStrictEqual(
          FeatureMetrics.sentryMetricBeforeSend({
            name: "code_mode.run.result_bytes",
            attributes: { provider: "antigravity", spilled: "true" },
          })?.attributes,
          { provider: "antigravity", spilled: "true" },
        );
      }),
  );

  it.effect("records PR 4B memory and profile sync metrics with enum-only attributes", () =>
    Effect.gen(function* () {
      const { api, sent } = fakeSentry();
      yield* Effect.all([
        FeatureMetrics.sample(FeatureMetrics.memoryIndexBytes, 1950, { part: "header" }),
        FeatureMetrics.count(FeatureMetrics.memoryRecallHit, { kind: "auxiliary" }, 2),
        FeatureMetrics.count(FeatureMetrics.memoryTidySuggestion, { action: "shown" }),
        FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
          via: "clone",
          outcome: "bound",
          reason: "onicode_clone",
        }),
        FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
          ns: "memory",
          outcome: "written",
        }),
        FeatureMetrics.sample(FeatureMetrics.profileSyncCoverage, 3, {
          ns: "notes",
          state: "synced",
        }),
      ]).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, api));
      assert.deepStrictEqual(sent, [
        {
          type: "distribution",
          name: "memory.index.bytes",
          value: 1950,
          unit: "byte",
          attributes: { part: "header" },
        },
        {
          type: "count",
          name: "memory.recall.hit",
          value: 2,
          attributes: { kind: "auxiliary" },
        },
        {
          type: "count",
          name: "memory.tidy_suggestion",
          value: 1,
          attributes: { action: "shown" },
        },
        {
          type: "count",
          name: "profile_sync.repo_bind",
          value: 1,
          attributes: { via: "clone", outcome: "bound", reason: "onicode_clone" },
        },
        {
          type: "count",
          name: "profile_sync.backfill",
          value: 1,
          attributes: { ns: "memory", outcome: "written" },
        },
        {
          type: "distribution",
          name: "profile_sync.coverage",
          value: 3,
          unit: "none",
          attributes: { ns: "notes", state: "synced" },
        },
      ]);
      // Uncatalogued high-cardinality attributes are stripped by beforeSendMetric.
      assert.deepStrictEqual(
        FeatureMetrics.sentryMetricBeforeSend({
          name: "memory.index.bytes",
          attributes: {
            part: "facts",
            repoKey: "github.com/acme/private",
            noteName: "secret",
          } as Record<string, unknown>,
        })?.attributes,
        { part: "facts" },
      );
    }),
  );

  it.effect(
    "records provider recovery counters and duration with low-cardinality enum attributes",
    () =>
      Effect.gen(function* () {
        const { api, sent } = fakeSentry();
        yield* Effect.all([
          FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
            provider: "claudeAgent",
            outcome: "scheduled",
            kind: "network",
            attempt: "2",
            progress: "false",
          }),
          FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
            provider: "codex",
            outcome: "recovered",
            kind: "crash",
            attempt: "5+",
            progress: "true",
          }),
          FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
            provider: "codex",
            outcome: "exhausted",
            kind: "hang",
            attempt: "99" as "1",
            progress: "false",
          }),
          FeatureMetrics.sample(FeatureMetrics.providerRecoveryDuration, 12_500, {
            provider: "antigravity",
            kind: "network",
            outcome: "recovered",
          }),
        ]).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, api));

        assert.deepStrictEqual(sent, [
          {
            type: "count",
            name: "provider.crash_continue",
            value: 1,
            attributes: {
              provider: "claudeAgent",
              outcome: "scheduled",
              kind: "network",
              attempt: "2",
              progress: "false",
            },
          },
          {
            type: "count",
            name: "provider.crash_continue",
            value: 1,
            attributes: {
              provider: "codex",
              outcome: "recovered",
              kind: "crash",
              attempt: "5+",
              progress: "true",
            },
          },
          {
            type: "count",
            name: "provider.crash_continue",
            value: 1,
            attributes: {
              provider: "codex",
              outcome: "exhausted",
              kind: "hang",
              progress: "false",
            },
          },
          {
            type: "distribution",
            name: "provider.recovery.duration",
            value: 12_500,
            unit: "millisecond",
            attributes: {
              provider: "antigravity",
              kind: "network",
              outcome: "recovered",
            },
          },
        ]);
      }),
  );

  it.effect(
    "records usage cache and cold storage telemetry with low-cardinality scrubber-safe enums",
    () =>
      Effect.gen(function* () {
        const forbidden = /auth|secret|token|key|password/i;
        const storageAndUsage = FeatureMetrics.FEATURE_METRICS.filter(
          (metric) => metric.name.startsWith("usage.") || metric.name.startsWith("storage."),
        );
        assert.sameMembers(
          storageAndUsage.map((metric) => metric.name),
          [
            "usage.cache_migration",
            "usage.cache_bytes",
            "usage.retired_files",
            "storage.cold_bytes",
            "storage.cold_batches",
            "storage.cold_hydrate_ms",
            "storage.reclaimed_bytes",
            "storage.reclaim_blocked",
            "storage.agy_gc_families",
            "storage.agy_gc_bytes",
            "storage.cleanup_bytes",
          ],
        );
        const violations: Array<string> = [];
        for (const metric of storageAndUsage) {
          if (forbidden.test(metric.name)) violations.push(`metric:${metric.name}`);
          for (const [attrName, domain] of Object.entries(metric.attributes)) {
            if (forbidden.test(attrName)) violations.push(`${metric.name}.attr:${attrName}`);
            if (Array.isArray(domain)) {
              for (const literal of domain) {
                if (forbidden.test(literal)) {
                  violations.push(`${metric.name}.${attrName}=${literal}`);
                }
              }
            }
          }
        }
        assert.deepStrictEqual(violations, []);

        const { api, sent } = fakeSentry();
        yield* Effect.all([
          FeatureMetrics.count(FeatureMetrics.usageCacheMigration, { outcome: "migrated" }),
          FeatureMetrics.sample(FeatureMetrics.usageCacheBytes, 8192, { kind: "sqlite" }),
          FeatureMetrics.count(FeatureMetrics.usageRetiredFiles, { outcome: "retired" }, 3),
          FeatureMetrics.sample(FeatureMetrics.storageColdBytes, 4096, {
            table: "turn_items",
            stage: "compressed",
          }),
          FeatureMetrics.count(FeatureMetrics.storageColdBatches, { outcome: "committed" }),
          FeatureMetrics.sample(FeatureMetrics.storageColdHydrateMs, 12, { table: "nodes" }),
          FeatureMetrics.sample(FeatureMetrics.storageReclaimedBytes, 65_536, {
            trigger: "scheduled",
          }),
          FeatureMetrics.count(FeatureMetrics.storageReclaimBlocked, {
            reason: "auto_vacuum_none",
            trigger: "scheduled",
          }),
          FeatureMetrics.count(FeatureMetrics.storageAgyGcFamilies, {
            outcome: "evicted",
            reason: "eligible",
          }),
          FeatureMetrics.count(FeatureMetrics.storageAgyGcBytes, { kind: "db" }, 16_384),
          FeatureMetrics.count(
            FeatureMetrics.storageCleanupBytes,
            { category: "code_mode_spills", trigger: "cap" },
            32_768,
          ),
        ]).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, api));
        assert.deepStrictEqual(sent, [
          {
            type: "count",
            name: "usage.cache_migration",
            value: 1,
            attributes: { outcome: "migrated" },
          },
          {
            type: "distribution",
            name: "usage.cache_bytes",
            value: 8192,
            unit: "byte",
            attributes: { kind: "sqlite" },
          },
          {
            type: "count",
            name: "usage.retired_files",
            value: 3,
            attributes: { outcome: "retired" },
          },
          {
            type: "distribution",
            name: "storage.cold_bytes",
            value: 4096,
            unit: "byte",
            attributes: { table: "turn_items", stage: "compressed" },
          },
          {
            type: "count",
            name: "storage.cold_batches",
            value: 1,
            attributes: { outcome: "committed" },
          },
          {
            type: "distribution",
            name: "storage.cold_hydrate_ms",
            value: 12,
            unit: "millisecond",
            attributes: { table: "nodes" },
          },
          {
            type: "distribution",
            name: "storage.reclaimed_bytes",
            value: 65_536,
            unit: "byte",
            attributes: { trigger: "scheduled" },
          },
          {
            type: "count",
            name: "storage.reclaim_blocked",
            value: 1,
            attributes: { reason: "auto_vacuum_none", trigger: "scheduled" },
          },
          {
            type: "count",
            name: "storage.agy_gc_families",
            value: 1,
            attributes: { outcome: "evicted", reason: "eligible" },
          },
          {
            type: "count",
            name: "storage.agy_gc_bytes",
            value: 16_384,
            unit: "byte",
            attributes: { kind: "db" },
          },
          {
            type: "count",
            name: "storage.cleanup_bytes",
            value: 32_768,
            unit: "byte",
            attributes: { category: "code_mode_spills", trigger: "cap" },
          },
        ]);
      }),
  );

  it.effect(
    "forwards unit on Sentry counters only when the counter defines a non-'none' unit",
    () =>
      Effect.gen(function* () {
        const countCalls: Array<{
          readonly name: string;
          readonly hasUnitKey: boolean;
          readonly unit: FeatureMetrics.FeatureMetricUnit | undefined;
        }> = [];
        const sink: FeatureMetrics.SentryMetricsApi = {
          count: (name, _value, options) => {
            countCalls.push({
              name,
              hasUnitKey: Object.hasOwn(options, "unit"),
              unit: options.unit,
            });
          },
          distribution: () => {},
        };
        yield* Effect.all([
          FeatureMetrics.count(FeatureMetrics.storageAgyGcFamilies, {
            outcome: "evicted",
            reason: "eligible",
          }),
          FeatureMetrics.count(FeatureMetrics.storageAgyGcBytes, { kind: "db" }, 16_384),
          FeatureMetrics.count(
            FeatureMetrics.storageCleanupBytes,
            { category: "logs", trigger: "scheduled" },
            4096,
          ),
        ]).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
        assert.deepStrictEqual(countCalls, [
          { name: "storage.agy_gc_families", hasUnitKey: false, unit: undefined },
          { name: "storage.agy_gc_bytes", hasUnitKey: true, unit: "byte" },
          { name: "storage.cleanup_bytes", hasUnitKey: true, unit: "byte" },
        ]);
      }),
  );
});
