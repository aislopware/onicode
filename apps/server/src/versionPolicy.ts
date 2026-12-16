import {
  CLIENT_VERSION_HEADER,
  type DesktopUpdateState,
  EnvironmentVersionIncompatibleError,
  ORCHESTRATION_PROTOCOL_VERSION,
  type PeerLinkError,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { releaseAssetUrl, updateFeedFileName } from "@onicode/shared/cliRelease";
import {
  evaluatePeerVersionCompatibility,
  evaluateVersionCompatibility,
  isDevVersion,
  maxSemverVersion,
  normalizeStrictSemver,
  parseMinimumSupportedVersion,
  resolveEffectiveMinClientVersion,
  type PeerVersionOutdatedSide,
  type VersionCheckMode,
} from "@onicode/shared/versionSync";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import packageJson from "../package.json" with { type: "json" };
import * as ServerConfig from "./config.ts";
import * as FeatureMetrics from "./observability/FeatureMetrics.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import { resolveServerSelfUpdateCapability } from "./service/selfUpdate.ts";
import { resolveServiceLauncherMode } from "./service/serviceLauncherClient.ts";

export type VersionCheckSurface =
  | "ws"
  | "ws_update"
  | "http"
  | "pairing"
  | "session"
  | "peer_in"
  | "peer_out"
  | "profile_sync";

const DEFAULT_RELEASE_MIN_VERSION_FEED_URL =
  "https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/macos/latest-mac.yml";
const UPDATE_FEED_URL_ENV = "ONICODE_UPDATE_FEED_URL";
const REMOTE_FEED_POLL_INTERVAL = Duration.hours(1);
const REMOTE_FEED_TIMEOUT = Duration.seconds(10);

export class PeerVersionMismatchError extends Schema.TaggedError<PeerVersionMismatchError>()(
  "PeerVersionMismatchError",
  {
    reason: Schema.Literals([
      "peer_version_required",
      "peer_below_min_version",
      "local_below_min_version",
      "peer_outdated",
      "local_outdated",
    ]),
    outdatedSide: Schema.Literals(["peer", "local", "both"]),
    localVersion: Schema.String,
    peerVersion: Schema.NullOr(Schema.String),
    minVersion: Schema.String,
    message: Schema.String,
  },
) {}

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export class ServerVersionPolicy extends Context.Service<
  ServerVersionPolicy,
  {
    readonly serverVersion: string;
    readonly serverCanSelfUpdate: boolean;
    readonly allowVersionMismatch: boolean;
    readonly getConfiguredMinClientVersion: Effect.Effect<string | null>;
    readonly getEffectiveMinClientVersion: Effect.Effect<string>;
    readonly setFeedMinimumSupportedVersion: (version: string | null) => Effect.Effect<void>;
    readonly checkClientVersion: (input: {
      readonly clientVersion: string | null | undefined;
      readonly surface: VersionCheckSurface;
      readonly mode?: VersionCheckMode;
      readonly ignoreMinClientFloor?: boolean;
    }) => Effect.Effect<void, EnvironmentVersionIncompatibleError>;
    readonly checkClientRequest: (input: {
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly surface: VersionCheckSurface;
      readonly mode?: VersionCheckMode;
      readonly explicitClientVersion?: string | null | undefined;
      readonly ignoreMinClientFloor?: boolean;
    }) => Effect.Effect<void, EnvironmentVersionIncompatibleError>;
    readonly checkPeerVersion: (input: {
      readonly peerVersion: string | null | undefined;
      readonly peerMinClientVersion?: string | null | undefined;
    }) => Effect.Effect<void, PeerVersionMismatchError>;
  }
>()("onicode/versionPolicy/ServerVersionPolicy") {}

export interface MakeServerVersionPolicyOptions {
  readonly serverVersion?: string;
  readonly devMode?: boolean;
  readonly allowVersionMismatch?: boolean;
  readonly serverCanSelfUpdate?: boolean;
  readonly cliMinClientVersion?: string | null;
  readonly policyMinClientVersion?: string | null;
  readonly initialFeedMinClientVersion?: string | null;
}

function buildService(
  options: MakeServerVersionPolicyOptions,
  feedMinRef: Ref.Ref<string | null>,
): ServerVersionPolicy["Service"] {
  const serverVersion = options.serverVersion ?? packageJson.version;
  const devMode = options.devMode === true;
  const allowVersionMismatch =
    options.allowVersionMismatch === true && (devMode || isDevVersion(serverVersion));
  const serverCanSelfUpdate = options.serverCanSelfUpdate === true;
  const cliMin = normalizeStrictSemver(options.cliMinClientVersion);
  const policyMin = normalizeStrictSemver(options.policyMinClientVersion);

  const getConfiguredMinClientVersion = Ref.get(feedMinRef).pipe(
    Effect.map((feedMin) => {
      const candidates = [cliMin, policyMin, normalizeStrictSemver(feedMin)].filter(
        (value): value is string => value !== null,
      );
      return candidates.length === 0 ? null : maxSemverVersion(candidates, candidates[0]!);
    }),
  );

  const getEffectiveMinClientVersion = getConfiguredMinClientVersion.pipe(
    Effect.map((configured) => resolveEffectiveMinClientVersion(serverVersion, [configured])),
  );

  const setFeedMinimumSupportedVersion = (version: string | null) =>
    Ref.set(feedMinRef, normalizeStrictSemver(version));

  const checkClientVersion: ServerVersionPolicy["Service"]["checkClientVersion"] = Effect.fn(
    "ServerVersionPolicy.checkClientVersion",
  )(function* ({ clientVersion, surface, mode = "normal", ignoreMinClientFloor = false }) {
    const configuredMin = ignoreMinClientFloor ? null : yield* getConfiguredMinClientVersion;
    const evaluation = evaluateVersionCompatibility({
      serverVersion,
      clientVersion,
      configuredMinClientVersion: configuredMin,
      allowVersionMismatch,
      devMode,
      mode,
      serverCanSelfUpdate,
    });
    if (evaluation.compatible) {
      const outcome = evaluation.bypassedByDevMode
        ? "dev_bypass"
        : evaluation.updateOnlyAllowed
          ? "update_only"
          : "ok";
      // Avoid per-request metric volume on routine authenticated HTTP/session calls while
      // still counting every handshake, rejection, dev bypass, and update-only connection.
      if (outcome !== "ok" || (surface !== "http" && surface !== "session")) {
        yield* FeatureMetrics.count(FeatureMetrics.versionSyncChecks, {
          surface,
          outcome,
          reason: "none",
          side: "none",
        });
      }
      return;
    }

    yield* FeatureMetrics.count(FeatureMetrics.versionSyncChecks, {
      surface,
      outcome: "rejected",
      reason: evaluation.reason,
      side: evaluation.outdatedSide,
    });
    yield* Effect.annotateCurrentSpan({
      "version_sync.surface": surface,
      "version_sync.reason": evaluation.reason,
      "version_sync.outdated_side": evaluation.outdatedSide,
      "version_sync.server_version": evaluation.serverVersion,
      "version_sync.min_client_version": evaluation.minClientVersion,
    });
    const traceId = yield* currentTraceId;
    return yield* new EnvironmentVersionIncompatibleError({
      code: "version_incompatible",
      reason: evaluation.reason,
      outdatedSide: evaluation.outdatedSide,
      action: evaluation.action,
      serverVersion: evaluation.serverVersion,
      clientVersion: evaluation.clientVersion,
      minClientVersion: evaluation.minClientVersion,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      guidance: evaluation.guidance,
      traceId,
    });
  });

  const checkClientRequest: ServerVersionPolicy["Service"]["checkClientRequest"] = ({
    request,
    surface,
    mode,
    explicitClientVersion,
    ignoreMinClientFloor,
  }) => {
    const headerValue = request.headers[CLIENT_VERSION_HEADER];
    const clientVersion =
      explicitClientVersion !== undefined && explicitClientVersion !== null
        ? explicitClientVersion
        : typeof headerValue === "string"
          ? headerValue
          : undefined;
    return checkClientVersion({
      clientVersion,
      surface,
      ...(mode === undefined ? {} : { mode }),
      ...(ignoreMinClientFloor === undefined ? {} : { ignoreMinClientFloor }),
    });
  };

  const checkPeerVersion: ServerVersionPolicy["Service"]["checkPeerVersion"] = Effect.fn(
    "ServerVersionPolicy.checkPeerVersion",
  )(function* ({ peerVersion, peerMinClientVersion }) {
    const configuredMin = yield* getConfiguredMinClientVersion;
    const evaluation = evaluatePeerVersionCompatibility({
      localVersion: serverVersion,
      localConfiguredMinClientVersion: configuredMin,
      peerVersion,
      peerMinClientVersion,
      allowVersionMismatch,
      devMode,
    });
    if (evaluation.compatible) {
      yield* FeatureMetrics.count(FeatureMetrics.versionSyncChecks, {
        surface: "peer_out",
        outcome: evaluation.bypassedByDevMode ? "dev_bypass" : "ok",
        reason: "none",
        side: "none",
      });
      return;
    }

    yield* FeatureMetrics.count(FeatureMetrics.versionSyncChecks, {
      surface: "peer_out",
      outcome: "rejected",
      reason: evaluation.reason,
      side: evaluation.outdatedSide,
    });
    return yield* new PeerVersionMismatchError({
      reason: evaluation.reason,
      outdatedSide: evaluation.outdatedSide as PeerVersionOutdatedSide,
      localVersion: evaluation.localVersion,
      peerVersion: evaluation.peerVersion,
      minVersion: evaluation.minVersion,
      message: evaluation.message,
    });
  });

  return ServerVersionPolicy.of({
    serverVersion,
    serverCanSelfUpdate,
    allowVersionMismatch,
    getConfiguredMinClientVersion,
    getEffectiveMinClientVersion,
    setFeedMinimumSupportedVersion,
    checkClientVersion,
    checkClientRequest,
    checkPeerVersion,
  });
}

function resolveRemoteFeedUrl(input: {
  readonly envFeedUrl: string | undefined;
  readonly policyFeedUrl: string | undefined;
  readonly updatesMode: "auto" | "off" | undefined;
  readonly serverMode: ServerConfig.RuntimeMode;
  readonly dev: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): string | null {
  if (input.updatesMode === "off") return null;
  const explicit = input.policyFeedUrl?.trim() || input.envFeedUrl?.trim() || undefined;
  if (explicit !== undefined) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.pathname.endsWith(".yml") || parsed.pathname.endsWith(".yaml")) {
        return parsed.href;
      }
      return releaseAssetUrl(explicit, updateFeedFileName(input.platform, input.arch));
    } catch {
      return null;
    }
  }
  if (input.serverMode === "standalone" && !input.dev && ServerConfig.releaseChannel !== "dev") {
    return DEFAULT_RELEASE_MIN_VERSION_FEED_URL;
  }
  return null;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const managedPolicy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const desktopTelemetry = yield* Effect.serviceOption(
    DesktopTelemetryReceiver.DesktopTelemetryReceiver,
  );
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const env = yield* HostProcess.Environment;

  const policyDoc = Option.isSome(managedPolicy) ? managedPolicy.value.document : undefined;
  const policyUpdates = policyDoc?.limits?.updates;

  const launcher = yield* resolveServiceLauncherMode().pipe(
    Effect.orElseSucceed(() => ({ managed: false as const })),
  );
  const selfUpdateCapability = resolveServerSelfUpdateCapability({
    desktopManaged: config.mode === "desktop",
    launcherManaged: launcher.managed,
  });
  const desktopAppUpdate =
    selfUpdateCapability === "desktop-managed" &&
    config.desktopAppUpdate === true &&
    config.desktopTelemetryControlFd !== undefined;
  const serverCanSelfUpdate =
    selfUpdateCapability === "boot-service" ||
    selfUpdateCapability === "respawn" ||
    desktopAppUpdate;

  const feedMinRef = yield* Ref.make<string | null>(null);
  const service = buildService(
    {
      serverVersion: packageJson.version,
      devMode: config.dev,
      allowVersionMismatch: config.allowVersionMismatch === true,
      serverCanSelfUpdate,
      cliMinClientVersion: config.minClientVersion ?? null,
      policyMinClientVersion: policyUpdates?.minClientVersion ?? null,
    },
    feedMinRef,
  );

  if (config.minClientVersion !== undefined) {
    yield* FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
      source: "cli",
      outcome: "ok",
    });
  }
  if (policyUpdates?.minClientVersion !== undefined) {
    yield* FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
      source: "policy",
      outcome: "ok",
    });
  }

  // Subscribe to live desktop updater reports so critical updates propagate immediately to the embedded server.
  const desktopTelemetryAttached = Option.isSome(desktopTelemetry) && config.mode === "desktop";
  if (desktopTelemetryAttached) {
    const updateFromDesktopReport = (state: DesktopUpdateState) => {
      const normalized = normalizeStrictSemver(state.minimumSupportedVersion);
      // Ignore pre-check initial null reports; once a check has run, null explicitly clears a reverted floor.
      if (normalized === null && state.checkedAt === null) return Effect.void;
      return Ref.getAndSet(feedMinRef, normalized).pipe(
        Effect.flatMap((previous) =>
          previous === normalized
            ? Effect.void
            : FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
                source: "desktop_feed",
                outcome: "ok",
              }),
        ),
      );
    };
    yield* Effect.forkScoped(
      Effect.scoped(
        desktopTelemetry.value.desktopUpdates.pipe(
          Effect.flatMap(({ latest, changes }) =>
            Effect.gen(function* () {
              if (Option.isSome(latest)) {
                yield* updateFromDesktopReport(latest.value.state);
              }
              yield* Stream.runForEach(changes, (report) => updateFromDesktopReport(report.state));
            }),
          ),
        ),
      ).pipe(Effect.ignore),
    );
  }

  // For standalone release servers (or when desktop telemetry is absent and an explicit feed URL is configured),
  // poll the feed YAML in the background so Force Update minimumSupportedVersion applies without a server restart.
  const remoteFeedUrl = desktopTelemetryAttached
    ? null
    : resolveRemoteFeedUrl({
        envFeedUrl: env[UPDATE_FEED_URL_ENV],
        policyFeedUrl: policyUpdates?.feedUrl,
        updatesMode: policyUpdates?.mode,
        serverMode: config.mode,
        dev: config.dev,
        platform,
        arch,
      });
  if (remoteFeedUrl !== null && Option.isSome(httpClient)) {
    const client = httpClient.value;
    const pollOnce = Effect.fn("ServerVersionPolicy.pollRemoteFeed")(function* () {
      const response = yield* client
        .execute(HttpClientRequest.get(remoteFeedUrl))
        .pipe(Effect.timeout(REMOTE_FEED_TIMEOUT));
      if (response.status < 200 || response.status >= 300) {
        yield* FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
          source: "remote_feed",
          outcome: "failed",
        });
        return;
      }
      const text = yield* response.text;
      const parsed = parseMinimumSupportedVersion(text);
      const previous = yield* Ref.getAndSet(feedMinRef, parsed);
      if (previous !== parsed) {
        yield* FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
          source: "remote_feed",
          outcome: "ok",
        });
      }
    });
    yield* Effect.forkScoped(
      pollOnce().pipe(
        Effect.catchCause((cause) =>
          FeatureMetrics.count(FeatureMetrics.versionSyncMinSource, {
            source: "remote_feed",
            outcome: "failed",
          }).pipe(
            Effect.andThen(
              Effect.logDebug("Failed to refresh minimumSupportedVersion from update feed.", {
                cause,
              }),
            ),
          ),
        ),
        Effect.repeat(Schedule.spaced(REMOTE_FEED_POLL_INTERVAL)),
      ),
    );
  }

  return service;
});

export const layer = Layer.effect(ServerVersionPolicy, make);

export const layerTest = (options: MakeServerVersionPolicyOptions = {}) =>
  Layer.effect(
    ServerVersionPolicy,
    Ref.make(normalizeStrictSemver(options.initialFeedMinClientVersion)).pipe(
      Effect.map((feedMinRef) => buildService(options, feedMinRef)),
    ),
  );

/**
 * Reads `ServerVersionPolicy` from context when provided, otherwise constructs a strict stateless
 * policy from `ServerConfig` / `ManagedPolicy` so isolated route layers still enforce version sync.
 */
export const resolveVersionPolicy = Effect.gen(function* () {
  const existing = yield* Effect.serviceOption(ServerVersionPolicy);
  if (Option.isSome(existing)) return existing.value;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const managedPolicy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const policyDoc = Option.isSome(managedPolicy) ? managedPolicy.value.document : undefined;
  const feedMinRef = yield* Ref.make<string | null>(null);
  return buildService(
    {
      serverVersion: packageJson.version,
      devMode: Option.isSome(config) ? config.value.dev : false,
      allowVersionMismatch: Option.isSome(config)
        ? config.value.allowVersionMismatch === true
        : false,
      serverCanSelfUpdate: false,
      cliMinClientVersion: Option.isSome(config) ? (config.value.minClientVersion ?? null) : null,
      policyMinClientVersion: policyDoc?.limits?.updates?.minClientVersion ?? null,
    },
    feedMinRef,
  );
});

export const peerMismatchToPeerLinkError = (
  error: PeerVersionMismatchError,
): Pick<
  PeerLinkError,
  "reason" | "message" | "localVersion" | "peerVersion" | "minVersion" | "outdatedSide"
> => ({
  reason: "version_mismatch",
  message: error.message,
  localVersion: error.localVersion,
  ...(error.peerVersion === null ? {} : { peerVersion: error.peerVersion }),
  minVersion: error.minVersion,
  outdatedSide: error.outdatedSide,
});
