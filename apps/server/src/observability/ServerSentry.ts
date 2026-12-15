import { ORCHESTRATION_V2_WS_METHODS } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { scrubSentryPayload } from "@onicode/shared/sentryScrub";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "./FeatureMetrics.ts";
import { RPC_SPAN_PREFIX } from "./RpcInstrumentation.ts";
import packageJson from "../../package.json" with { type: "json" };

// Release builds name their Sentry project here. The repository names none, so forks send nothing.
declare const __ONICODE_SENTRY_SERVER_DSN__: string | undefined;
const builtInDsn =
  typeof __ONICODE_SENTRY_SERVER_DSN__ === "undefined" ? "" : __ONICODE_SENTRY_SERVER_DSN__;

const reportsInDevelopment = Config.Boolean("ONICODE_SENTRY_DEV").pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);

/** True when this run can send reports, so the user's choice decides whether it does. */
export const isAvailable = Effect.fn("ServerSentry.isAvailable")(function* () {
  if (builtInDsn.length === 0) return false;
  const config = yield* ServerConfig.ServerConfig;
  // Local development stays out of Sentry unless ONICODE_SENTRY_DEV=1 asks for it.
  return !config.dev || (yield* reportsInDevelopment);
});

// Spans that fire thousands of times a minute and only add noise to a trace.
const ignoredSpanNames = new Set([
  "AgentSessionScanner.readCwd",
  "AgentSessionScanner.transcriptChunkReader",
  "WorkspacePaths.resolveRelativePathWithinRoot",
  "ProjectFaviconResolver.findExistingFile",
  "ProjectFaviconResolver.findIconFromSource",
  "ProjectFaviconResolver.firstInOrder",
  "SAVEPOINT",
  "RELEASE SAVEPOINT",
]);

// Read/subscribe entry spans where a missing or deleted thread is an expected client probe.
// Matching against the span's ancestor chain suppresses intermediate child spans (such as
// sql.transaction and ProjectionStore.readProjection) without masking write-path failures.
const EXPECTED_THREAD_NOT_FOUND_ENTRY_SPANS: ReadonlySet<string> = new Set([
  `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.getThreadProjection}`,
  `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.subscribeThread}`,
  `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.getTurnItem}`,
  `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.getThreadFamily}`,
  `${RPC_SPAN_PREFIX}.${ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff}`,
  "ws.orchestrationV2.subscribeThread",
  "ws.orchestrationV2.threadSnapshotThenLive",
  "http.orchestration.loadThreadSnapshot",
  "http.orchestration.loadThreadSnapshotWindow",
  "environment.orchestration.threadSnapshot",
  "environment.orchestration.threadBoundedSnapshot",
  "environment.orchestration.threadTranscript",
  "environment.orchestration.threadHistoryPage",
  "orchestrationV2.threadManagement.getThreadTranscript",
]);

function isExpectedThreadNotFoundError(error: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  try {
    if (!Predicate.isObject(error)) return false;
    if (Predicate.isTagged(error, "ProjectionStoreThreadNotFoundError")) return true;
    if (
      Predicate.isTagged(error, "EnvironmentResourceNotFoundError") &&
      Predicate.hasProperty(error, "reason") &&
      error.reason === "thread_not_found"
    ) {
      return true;
    }
    return Predicate.hasProperty(error, "cause")
      ? isExpectedThreadNotFoundError(error.cause, depth + 1)
      : false;
  } catch {
    return false;
  }
}

/** Expected deleted/missing thread probes under read/subscribe entry spans stay OK in Sentry. */
export function isExpectedServerSpanFailure(
  spanName: string,
  cause: Cause.Cause<unknown>,
  ancestorSpanNames: ReadonlyArray<string> = [spanName],
): boolean {
  const inReadProbe =
    EXPECTED_THREAD_NOT_FOUND_ENTRY_SPANS.has(spanName) ||
    ancestorSpanNames.some((name) => EXPECTED_THREAD_NOT_FOUND_ENTRY_SPANS.has(name));
  if (!inReadProbe) return false;
  if (Cause.hasDies(cause) || Cause.hasInterrupts(cause) || cause.reasons.length === 0) {
    return false;
  }
  return cause.reasons.every(
    (reason) => reason._tag === "Fail" && isExpectedThreadNotFoundError(reason.error),
  );
}

/**
 * Starts Sentry for the life of the scope when this build has a DSN and the user has not turned
 * reporting off. Returns undefined otherwise.
 */
export const start = Effect.fn("ServerSentry.start")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (!(yield* isAvailable()) || config.errorReportingEnabled !== true) return undefined;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // Loaded only when reporting runs, so builds and installs without it pay nothing at startup.
  const [Sentry, SharedSentry] = yield* Effect.promise(() =>
    Promise.all([import("@sentry/node"), import("@onicode/shared/sentry")]),
  );
  const scrub = <T>(payload: T) => scrubSentryPayload(payload, homeDirectory);

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Sentry.init({
        dsn: builtInDsn,
        release: `onicode-server@${packageJson.version}`,
        environment: SharedSentry.sentryEnvironment(ServerConfig.releaseChannel),
        tracesSampleRate: SharedSentry.TRACES_SAMPLE_RATE,
        dataCollection: SharedSentry.privateDataCollection,
        // Outgoing requests go to providers and other third parties; keep trace headers off them.
        tracePropagationTargets: [],
        // The machine's name often carries the user's.
        includeServerName: false,
        // A stack on a log message makes Sentry title the issue by its frame, not the message.
        attachStacktrace: false,
        // Effect records its own spans and logs; the Node auto-instrumentation would duplicate them.
        defaultIntegrations: [
          Sentry.eventFiltersIntegration(),
          Sentry.functionToStringIntegration(),
          Sentry.linkedErrorsIntegration(),
          Sentry.dedupeIntegration(),
          Sentry.nodeContextIntegration(),
          Sentry.onUncaughtExceptionIntegration(),
          // Node crashes on an unhandled rejection; a lenient handler would keep a broken server alive.
          Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
        ],
        initialScope: { tags: { "onicode.server.managed_by": config.mode } },
        beforeSend: scrub,
        beforeSendSpan: scrub,
        beforeBreadcrumb: scrub,
        beforeSendMetric: FeatureMetrics.sentryMetricBeforeSend,
      }),
    ),
    () => Effect.promise(() => Sentry.close(2_000)),
  );

  const instrumentation = SharedSentry.makeSentryEffectInstrumentation({
    ignoredSpanNames,
    isExpectedFailure: isExpectedServerSpanFailure,
  });
  return {
    ...instrumentation,
    metrics: {
      count: Sentry.metrics.count,
      distribution: Sentry.metrics.distribution,
      inSpan: instrumentation.inSpan,
    } satisfies FeatureMetrics.SentryMetricsApi,
  };
});
