#!/usr/bin/env node
/**
 * Creates or updates the "Onicode feature usage" Sentry dashboards from the feature metric
 * catalogue (split under Sentry's <30 widgets-per-dashboard limit). Reads SENTRY_URL, SENTRY_ORG
 * and SENTRY_AUTH_TOKEN (scopes `org:read`, `project:read`) from the environment. `--dry-run`
 * prints the dashboard payloads without calling Sentry.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as FeatureMetrics from "../src/observability/FeatureMetrics.ts";

const DASHBOARD_TITLE = "Onicode feature usage";
/** Sentry enforces `"Number of widgets must be less than 30"` per dashboard. */
export const MAX_WIDGETS_PER_DASHBOARD = 29;

type AnyMetric = FeatureMetrics.AnyFeatureMetric;

interface WidgetSpec {
  readonly title: string;
  readonly metric: AnyMetric;
  readonly groupBy: ReadonlyArray<string>;
  readonly display?: "line" | "bar" | "categorical_bar";
  /** Sentry search conditions, such as `has:errorCode`. */
  readonly conditions?: string;
}

interface DashboardGroupSpec {
  readonly title: string;
  readonly widgets: ReadonlyArray<WidgetSpec>;
}

const widget = <M extends AnyMetric>(
  title: string,
  metric: M,
  groupBy: ReadonlyArray<keyof M["attributes"] & string>,
  display?: WidgetSpec["display"],
  conditions?: string,
): WidgetSpec => ({
  title,
  metric,
  groupBy,
  ...(display === undefined ? {} : { display }),
  ...(conditions === undefined ? {} : { conditions }),
});

export const DASHBOARD_GROUPS: ReadonlyArray<DashboardGroupSpec> = [
  {
    title: DASHBOARD_TITLE,
    widgets: [
      widget("run_code calls by outcome", FeatureMetrics.codeModeRuns, ["outcome"]),
      widget(
        "run_code outcome by provider",
        FeatureMetrics.codeModeRuns,
        ["provider", "outcome"],
        "categorical_bar",
      ),
      widget(
        "run_code failure reasons",
        FeatureMetrics.codeModeRuns,
        ["errorCode", "reason"],
        "categorical_bar",
        "has:errorCode",
      ),
      widget("run_code duration", FeatureMetrics.codeModeRunDuration, ["provider"]),
      widget("Calls per script", FeatureMetrics.codeModeRunOps, ["provider"]),
      widget(
        "Script calls by namespace",
        FeatureMetrics.codeModeOps,
        ["namespace", "outcome"],
        "categorical_bar",
      ),
      widget("run_code reply size", FeatureMetrics.codeModeResultBytes, ["provider", "spilled"]),
      widget(
        "Retries after a failed run_code",
        FeatureMetrics.codeModeRetries,
        ["previous"],
        "bar",
      ),
      widget(
        "run_code JSON parse diagnostics",
        FeatureMetrics.codeModeJsonParseErrors,
        ["provider", "diagnosis"],
        "categorical_bar",
      ),
      widget(
        "Upstream MCP result shapes",
        FeatureMetrics.codeModeMcpResultShapes,
        ["shape"],
        "categorical_bar",
      ),
      widget(
        "Upstream MCP link auto-follow",
        FeatureMetrics.codeModeMcpLinkFollow,
        ["outcome"],
        "categorical_bar",
      ),
      widget(
        "Upstream MCP dropped content blocks",
        FeatureMetrics.codeModeMcpDroppedBlocks,
        ["kind"],
        "categorical_bar",
      ),
      widget("Upstream MCP .$raw calls", FeatureMetrics.codeModeMcpRawCall, [], "bar"),
      widget(
        "run_code item terminal status",
        FeatureMetrics.codeModeItemStatus,
        ["provider", "status"],
        "categorical_bar",
      ),
      widget("Script start time", FeatureMetrics.codeModeRunnerSpawn, []),
      widget("Script exits", FeatureMetrics.codeModeRunnerExit, ["kind"], "categorical_bar"),
      widget("Bun runtime installs", FeatureMetrics.codeModeRunnerInstall, ["outcome"], "bar"),
      widget("Bun runtime install time", FeatureMetrics.codeModeRunnerInstallMs, []),
      widget(
        "Script approvals",
        FeatureMetrics.codeModeApprovals,
        ["kind", "outcome"],
        "categorical_bar",
      ),
      widget("Time to answer an approval", FeatureMetrics.codeModeApprovalWait, [
        "kind",
        "outcome",
      ]),
      widget(
        "run_code status summary source",
        FeatureMetrics.codeModeSummarySource,
        ["provider", "source"],
        "categorical_bar",
      ),
      widget("MCP calls from scripts", FeatureMetrics.mcpUpstreamCalls, ["transport", "outcome"]),
      widget("MCP call latency", FeatureMetrics.mcpUpstreamCallDuration, ["transport"]),
      widget(
        "MCP connections",
        FeatureMetrics.mcpUpstreamConnections,
        ["transport", "outcome"],
        "categorical_bar",
      ),
      widget("MCP sign-ins", FeatureMetrics.mcpSignIns, ["stage"], "bar"),
      widget(
        "Version sync handshake checks",
        FeatureMetrics.versionSyncChecks,
        ["surface", "outcome", "reason"],
        "categorical_bar",
      ),
      widget(
        "Version sync minimum policy updates",
        FeatureMetrics.versionSyncMinSource,
        ["source", "outcome"],
        "categorical_bar",
      ),
    ],
  },
  {
    title: `${DASHBOARD_TITLE}: Sync, Memory & Extensions`,
    widgets: [
      widget(
        "Instructions delivery",
        FeatureMetrics.instructionsDeliveries,
        ["provider", "outcome"],
        "categorical_bar",
      ),
      widget("Instructions proposals", FeatureMetrics.instructionsProposals, ["outcome"], "bar"),
      widget(
        "Skills",
        FeatureMetrics.skillActions,
        ["action", "actor", "outcome"],
        "categorical_bar",
      ),
      widget(
        "Missing delivered skills",
        FeatureMetrics.skillsMissingDelivered,
        ["provider"],
        "bar",
      ),
      widget("Skill copy failures", FeatureMetrics.skillsCopyFailed, ["provider"], "bar"),
      widget("Memory", FeatureMetrics.memoryActions, ["action", "outcome"], "categorical_bar"),
      widget("Memory index size by part", FeatureMetrics.memoryIndexBytes, ["part"]),
      widget(
        "Memory recall hits by thread kind",
        FeatureMetrics.memoryRecallHit,
        ["kind"],
        "categorical_bar",
      ),
      widget("Memory tidy suggestions", FeatureMetrics.memoryTidySuggestion, ["action"], "bar"),
      widget(
        "Plugins",
        FeatureMetrics.pluginActions,
        ["action", "outcome", "stage"],
        "categorical_bar",
      ),
      widget(
        "Native MCP import",
        FeatureMetrics.nativeMcpImports,
        ["provider", "outcome"],
        "categorical_bar",
      ),
      widget(
        "Repository MCP trust",
        FeatureMetrics.repositoryMcpTrust,
        ["outcome", "actor"],
        "bar",
      ),
      widget("Context Onicode adds per delivery", FeatureMetrics.contextBytes, ["part"]),
      widget(
        "Context by provider",
        FeatureMetrics.contextBytes,
        ["provider", "part"],
        "categorical_bar",
      ),
    ],
  },
  {
    title: `${DASHBOARD_TITLE}: Profile Sync`,
    widgets: [
      widget(
        "Profile sync sessions",
        FeatureMetrics.profileSyncSessions,
        ["transport", "outcome"],
        "categorical_bar",
      ),
      widget(
        "Profile sync entries",
        FeatureMetrics.profileSyncEntries,
        ["direction", "class"],
        "categorical_bar",
      ),
      widget("Profile sync transfer size", FeatureMetrics.profileSyncBytes, ["direction", "kind"]),
      widget("Profile sync reconcile latency", FeatureMetrics.profileSyncReconcileMs, ["outcome"]),
      widget("Profile sync held entries", FeatureMetrics.profileSyncHeld, ["reason"], "bar"),
      widget(
        "Profile sync approvals",
        FeatureMetrics.profileSyncApprovals,
        ["decision", "namespace"],
        "categorical_bar",
      ),
      widget(
        "Profile sync relay operations",
        FeatureMetrics.profileSyncRelayOps,
        ["backend", "action", "outcome"],
        "categorical_bar",
      ),
      widget(
        "Profile sync mass-delete breaker trips",
        FeatureMetrics.profileSyncMassDeleteBlocked,
        ["namespace"],
        "bar",
      ),
      widget(
        "Profile sync repository bindings",
        FeatureMetrics.profileSyncRepoBind,
        ["via", "outcome"],
        "categorical_bar",
      ),
      widget(
        "Profile sync backfill",
        FeatureMetrics.profileSyncBackfill,
        ["ns", "outcome"],
        "categorical_bar",
      ),
      widget("Profile sync coverage", FeatureMetrics.profileSyncCoverage, ["ns", "state"]),
      widget(
        "Profile sync drift repaired",
        FeatureMetrics.profileSyncDriftRepaired,
        ["ns", "action"],
        "categorical_bar",
      ),
      widget(
        "Profile sync grant refresh guard",
        FeatureMetrics.profileSyncGrantRefreshGuard,
        ["action"],
        "bar",
      ),
      widget("Profile sync convergence latency", FeatureMetrics.profileSyncConvergenceMs, [
        "transport",
      ]),
      widget(
        "Profile sync session lifecycle",
        FeatureMetrics.profileSyncSessionFallback,
        ["reason"],
        "categorical_bar",
      ),
      widget(
        "Profile sync member execution trust",
        FeatureMetrics.profileSyncMemberExecTrust,
        ["action", "namespace"],
        "categorical_bar",
      ),
    ],
  },
  {
    title: `${DASHBOARD_TITLE}: Providers, Browser & Storage`,
    widgets: [
      widget(
        "Vault legacy references cleared",
        FeatureMetrics.vaultLegacyReferencesCleared,
        ["surface"],
        "bar",
      ),
      widget(
        "Vault broker lifecycle",
        FeatureMetrics.vaultBrokerLifecycle,
        ["mode", "event"],
        "categorical_bar",
      ),
      widget(
        "Vault broker operations",
        FeatureMetrics.vaultBrokerOperations,
        ["op", "outcome", "mode"],
        "categorical_bar",
      ),
      widget(
        "Vault broker approvals",
        FeatureMetrics.vaultBrokerApprovals,
        ["surface", "verdict", "outcome"],
        "categorical_bar",
      ),
      widget("Vault broker sealed fetch latency", FeatureMetrics.vaultBrokerFetchDuration, [
        "outcome",
        "scrubbed",
      ]),
      widget(
        "Device Farm leases",
        FeatureMetrics.deviceFarmLeases,
        ["action", "outcome", "platform"],
        "categorical_bar",
      ),
      widget("Device Farm lease acquire time", FeatureMetrics.deviceFarmLeaseAcquireMs, [
        "platform",
        "outcome",
      ]),
      widget(
        "Device Farm identity checks",
        FeatureMetrics.deviceFarmIdentityChecks,
        ["outcome", "source"],
        "bar",
      ),
      widget(
        "Antigravity Send now",
        FeatureMetrics.antigravitySteerNow,
        ["outcome"],
        "categorical_bar",
      ),
      widget(
        "Rejected corrupted images",
        FeatureMetrics.mediaImageRejections,
        ["stage", "format"],
        "categorical_bar",
      ),
      widget(
        "Provider corrupted-media failures & recoveries",
        FeatureMetrics.providerCorruptedMedia,
        ["provider", "stage"],
        "categorical_bar",
      ),
      widget(
        "Provider recovery auto-continuations",
        FeatureMetrics.providerCrashContinue,
        ["provider", "kind", "outcome"],
        "categorical_bar",
      ),
      widget("Provider uptime before mid-turn crash", FeatureMetrics.providerCrashContinueUptime, [
        "provider",
      ]),
      widget("Provider recovery duration", FeatureMetrics.providerRecoveryDuration, [
        "provider",
        "kind",
        "outcome",
      ]),
      widget(
        "Provider idle releases",
        FeatureMetrics.providerIdlePool,
        ["provider", "event"],
        "categorical_bar",
      ),
      widget(
        "Provider pool routing & failover",
        FeatureMetrics.providerPoolActions,
        ["action", "outcome"],
        "bar",
      ),
      widget("OBU worker start time", FeatureMetrics.browserUseWorkerSpawnMs, [
        "target",
        "outcome",
      ]),
      widget(
        "OBU worker exits",
        FeatureMetrics.browserUseWorkerExit,
        ["target", "reason"],
        "categorical_bar",
      ),
      widget(
        "OBU Browser panel captures",
        FeatureMetrics.browserUsePanelCaptures,
        ["outcome"],
        "bar",
      ),
    ],
  },
  {
    title: `${DASHBOARD_TITLE}: Usage & Storage`,
    widgets: [
      widget(
        "Usage cache SQLite migrations",
        FeatureMetrics.usageCacheMigration,
        ["outcome"],
        "categorical_bar",
      ),
      widget("Usage cache size", FeatureMetrics.usageCacheBytes, ["kind"]),
      widget(
        "Usage retired transcript files",
        FeatureMetrics.usageRetiredFiles,
        ["outcome"],
        "categorical_bar",
      ),
      widget("Cold storage payload size", FeatureMetrics.storageColdBytes, ["table", "stage"]),
      widget(
        "Cold storage compaction batches",
        FeatureMetrics.storageColdBatches,
        ["outcome"],
        "categorical_bar",
      ),
      widget("Cold storage hydrate latency", FeatureMetrics.storageColdHydrateMs, ["table"]),
      widget("Storage bytes reclaimed", FeatureMetrics.storageReclaimedBytes, ["trigger"]),
      widget(
        "Storage reclaim blocked",
        FeatureMetrics.storageReclaimBlocked,
        ["reason", "trigger"],
        "categorical_bar",
      ),
      widget(
        "Antigravity session GC families",
        FeatureMetrics.storageAgyGcFamilies,
        ["outcome", "reason"],
        "categorical_bar",
      ),
      widget(
        "Antigravity session GC bytes",
        FeatureMetrics.storageAgyGcBytes,
        ["kind"],
        "categorical_bar",
      ),
      widget(
        "Storage cleanup bytes freed",
        FeatureMetrics.storageCleanupBytes,
        ["category", "trigger"],
        "categorical_bar",
      ),
    ],
  },
];

export const WIDGETS: ReadonlyArray<WidgetSpec> = DASHBOARD_GROUPS.flatMap(
  (group) => group.widgets,
);

/** Sentry's trace metric field: `aggregation(value,name,type,unit)`. */
export const metricField = (aggregation: string, metric: AnyMetric): string =>
  `${aggregation}(value,${metric.name},${metric.kind},${metric.unit})`;

const aggregatesFor = (metric: AnyMetric) =>
  metric.kind === "counter"
    ? [metricField("sum", metric)]
    : [metricField("p50", metric), metricField("p95", metric)];

const buildDashboardBody = (projectId: number, group: DashboardGroupSpec) => ({
  title: group.title,
  projects: [projectId],
  period: "14d",
  widgets: group.widgets.map((spec, index) => {
    const aggregates = aggregatesFor(spec.metric);
    const display = spec.display ?? "line";
    return {
      title: spec.title,
      description: spec.metric.description,
      displayType: display,
      widgetType: "tracemetrics",
      interval: "1h",
      limit: display === "categorical_bar" ? 10 : 5,
      queries: [
        {
          name: "",
          conditions: spec.conditions ?? "",
          aggregates,
          columns: [...spec.groupBy],
          fields: [...spec.groupBy, ...aggregates],
          orderby: `-${aggregates[0]}`,
        },
      ],
      layout: { x: (index % 2) * 3, y: Math.floor(index / 2) * 2, w: 3, h: 2, minH: 2 },
    };
  }),
});

/** Dashboard bodies for Sentry's dashboards API, split to stay below Sentry's 30-widget limit. */
export const dashboardBodies = (projectId: number) =>
  DASHBOARD_GROUPS.map((group) => buildDashboardBody(projectId, group));

class SentryApiError extends Schema.TaggedError<SentryApiError>()("SentryApiError", {
  message: Schema.String,
}) {}

const Project = Schema.Struct({ id: Schema.String });
const Dashboards = Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String }));

const publish = Effect.fn("SentryFeatureDashboard.publish")(function* (project: string) {
  const baseUrl = (yield* Config.String("SENTRY_URL").pipe(
    Config.withDefault("https://sentry.io"),
  )).replace(/\/+$/u, "");
  const org = yield* Config.String("SENTRY_ORG");
  const token = yield* Config.Redacted("SENTRY_AUTH_TOKEN");
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.bearerToken(Redacted.value(token))),
  );
  const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
    const response = yield* http.execute(request);
    if (response.status >= 300) {
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* new SentryApiError({
        message: `${request.method} ${request.url}: ${response.status} ${text.slice(0, 2000)}`,
      });
    }
    return response;
  });
  const api = (path: string) => `${baseUrl}/api/0${path}`;
  const { id: projectId } = yield* send(
    HttpClientRequest.get(api(`/projects/${org}/${project}/`)),
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Project)));
  const bodies = dashboardBodies(Number(projectId));
  const dashboards = yield* send(
    HttpClientRequest.get(api(`/organizations/${org}/dashboards/`), {
      urlParams: { query: DASHBOARD_TITLE, per_page: "100" },
    }),
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Dashboards)));

  for (const body of bodies) {
    const existing = dashboards.find((dashboard) => dashboard.title === body.title);
    const request =
      existing === undefined
        ? HttpClientRequest.post(api(`/organizations/${org}/dashboards/`))
        : HttpClientRequest.put(api(`/organizations/${org}/dashboards/${existing.id}/`));
    yield* send(HttpClientRequest.bodyJsonUnsafe(request, body));
    yield* Console.log(
      `${existing === undefined ? "Created" : "Updated"} "${body.title}" with ${body.widgets.length} widgets.`,
    );
  }
});

const sentryFeatureDashboardCommand = Command.make(
  "sentry-feature-dashboard",
  {
    project: Flag.String("project").pipe(
      Flag.withDefault("onicode-server"),
      Flag.withDescription("Slug of the Sentry project the server reports to."),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print the dashboard JSON (project id 0) instead of calling Sentry."),
      Flag.withDefault(false),
    ),
  },
  ({ project, dryRun }) =>
    dryRun ? Console.log(JSON.stringify(dashboardBodies(0), null, 2)) : publish(project),
).pipe(Command.withDescription(`Create or update the "${DASHBOARD_TITLE}" Sentry dashboards.`));

if (import.meta.main) {
  Command.run(sentryFeatureDashboardCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
