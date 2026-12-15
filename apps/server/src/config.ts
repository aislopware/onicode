import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LogLevel from "effect/LogLevel";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { OtlpEndpointSource } from "@onicode/contracts";
import { sweepStalePendingAttachments } from "./attachmentStore.ts";
import { markNoCopyOnWrite } from "./noCopyOnWrite.ts";
import {
  DEFAULT_SIGNAL_EXPORT,
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
  type SignalExport,
} from "@onicode/shared/observability";
import * as OtelEnvironment from "@onicode/shared/otelEnvironment";
import { type ReleaseChannel, releaseResourceAttributes } from "@onicode/shared/releaseResource";
import packageJson from "../package.json" with { type: "json" };

// Release builds set this channel; other builds report dev.
declare const __ONICODE_RELEASE_CHANNEL__: ReleaseChannel | undefined;
export const releaseChannel: ReleaseChannel =
  typeof __ONICODE_RELEASE_CHANNEL__ === "undefined" ? "dev" : __ONICODE_RELEASE_CHANNEL__;

// The push gateways named when this server was built. The repository names none.
declare const __ONICODE_PUSH_GATEWAY_URLS__: string | undefined;
export const builtInPushGatewayUrls =
  typeof __ONICODE_PUSH_GATEWAY_URLS__ === "undefined" ? "" : __ONICODE_PUSH_GATEWAY_URLS__;

export const DEFAULT_PORT = 3773;

export const RuntimeMode = Schema.Literals(["standalone", "desktop"]);
export type RuntimeMode = typeof RuntimeMode.Type;

export interface ServerDerivedPaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly keybindingsConfigPath: string;
  readonly settingsPath: string;
  readonly environmentThemesDir: string;
  readonly providerStatusCacheDir: string;
  readonly worktreesDir: string;
  /** Where workflow definition files live. In the home itself: they are the user's own code. */
  readonly workflowsDir: string;
  readonly worktreeCheckoutCacheDir: string;
  readonly attachmentsDir: string;
  readonly browserArtifactsDir: string;
  readonly logsDir: string;
  readonly serverTracePath: string;
  readonly providerLogsDir: string;
  readonly providerEventLogPath: string;
  readonly terminalLogsDir: string;
  readonly environmentIdPath: string;
  readonly serverRuntimeStatePath: string;
  readonly secretsDir: string;
}

export interface DeriveServerPathsOptions {
  readonly baseDirIsExplicit?: boolean;
}

export class ServerConfig extends Context.Service<
  ServerConfig,
  ServerDerivedPaths & {
    readonly logLevel: LogLevel.LogLevel;
    readonly traceMinLevel: LogLevel.LogLevel;
    readonly traceTimingEnabled: boolean;
    readonly traceBatchWindowMs: number;
    readonly traceMaxBytes: number;
    readonly traceMaxFiles: number;
    readonly otlpTracesUrl: string | undefined;
    readonly otlpMetricsUrl: string | undefined;
    readonly otlpLogsUrl: string | undefined;
    readonly otlpTracesExport: SignalExport;
    readonly otlpMetricsExport: SignalExport;
    readonly otlpLogsExport: SignalExport;
    /** The persisted consent to Sentry reporting; unset means off. */
    readonly errorReportingEnabled?: boolean;
    readonly otlpTracesSource?: OtlpEndpointSource;
    readonly otlpTracesVariable?: string;
    readonly otlpMetricsSource?: OtlpEndpointSource;
    readonly otlpMetricsVariable?: string;
    readonly otlpLogsSource?: OtlpEndpointSource;
    readonly otlpLogsVariable?: string;
    readonly otelEnvironment: OtelEnvironment.OtelEnvironment;
    readonly mode: RuntimeMode;
    readonly port: number;
    readonly host: string | undefined;
    /** Set when the host was defaulted to a private-network listener for the service. */
    readonly privateNetworkOnly?: boolean | undefined;
    /** Serve only loopback and tailnet connections, so the LAN cannot reach the port. */
    readonly tailnetOnly?: boolean | undefined;
    readonly cwd: string;
    readonly baseDir: string;
    /** Running from a checkout in development (`--dev` / `ONICODE_DEV`). */
    readonly dev: boolean;
    /** Explicit minimum client version enforced on handshakes (`--min-client-version` / `ONICODE_MIN_CLIENT_VERSION`). */
    readonly minClientVersion?: string | undefined;
    /** Dev-only opt-out from strict client/server version parity (`--allow-version-mismatch` / `ONICODE_ALLOW_VERSION_MISMATCH`). */
    readonly allowVersionMismatch?: boolean | undefined;
    readonly desktopBootstrapToken: string | undefined;
    readonly desktopBootstrapSecret?: string | undefined;
    readonly desktopReadinessSecret?: string | undefined;
    readonly shellEnvironmentPrepared?: boolean | undefined;
    readonly desktopTelemetryFd?: number | undefined;
    readonly desktopTelemetryControlFd?: number | undefined;
    readonly desktopAppUpdate?: boolean | undefined;
    readonly desktopBrowserFd?: number | undefined;
    readonly desktopBrowserControlFd?: number | undefined;
    readonly resourceMonitorPath?: string | undefined;
    readonly secretBrokerPath?: string | undefined;
    readonly secretShimPath?: string | undefined;
    readonly secretApproverPath?: string | undefined;
    readonly autoBootstrapProjectFromCwd: boolean;
    readonly logWebSocketEvents: boolean;
    readonly tailscaleServeEnabled: boolean;
    readonly tailscaleServePort: number;
  }
>()("onicode/config/ServerConfig") {
  static readonly layerTest = (
    cwd: string,
    baseDirOrPrefix: string | { readonly prefix: string },
  ) => layerTest(cwd, baseDirOrPrefix);
}

export const sampleRoutineSpans = (config: ServerConfig["Service"]) =>
  config.traceTimingEnabled && LogLevel.isGreaterThanOrEqualTo(config.traceMinLevel, "Info");

export const make = (config: ServerConfig["Service"]) => ServerConfig.of(config);

export const otlpResource = (
  config: Pick<ServerConfig["Service"], "mode" | "otelEnvironment">,
  hostName: string,
) => ({
  serviceName: "onicode-server",
  serviceVersion: packageJson.version,
  attributes: {
    "service.namespace": "onicode",
    "service.runtime": "oni-server",
    "onicode.server.managed_by": config.mode,
    "service.instance.id": processServiceInstanceId(config.otelEnvironment.resourceAttributes),
    ...releaseResourceAttributes(releaseChannel, config.otelEnvironment.resourceAttributes),
    "host.name": config.otelEnvironment.resourceAttributes["host.name"] || hostName,
    ...nodeProcessRuntimeAttributes(),
  },
});

export const layer = (config: ServerConfig["Service"]) => Layer.succeed(ServerConfig, make(config));

export const deriveServerPaths = Effect.fn(function* (
  baseDir: ServerConfig["Service"]["baseDir"],
  dev: boolean,
  options: DeriveServerPathsOptions = {},
): Effect.fn.Return<ServerDerivedPaths, never, Path.Path> {
  const { join } = yield* Path.Path;
  const stateDir = join(baseDir, dev && !options.baseDirIsExplicit ? "dev" : "userdata");
  const dbPath = join(stateDir, "statev2.sqlite");
  const attachmentsDir = join(stateDir, "attachments");
  const logsDir = join(stateDir, "logs");
  const providerLogsDir = join(logsDir, "provider");
  const providerStatusCacheDir = join(baseDir, "caches");
  return {
    stateDir,
    dbPath,
    keybindingsConfigPath: join(stateDir, "keybindings.json"),
    settingsPath: join(stateDir, "settings.json"),
    environmentThemesDir: join(stateDir, "themes"),
    providerStatusCacheDir,
    worktreesDir: join(baseDir, "worktrees"),
    workflowsDir: join(baseDir, "workflows"),
    worktreeCheckoutCacheDir: join(providerStatusCacheDir, "worktree-checkouts"),
    attachmentsDir,
    browserArtifactsDir: join(stateDir, "browser-artifacts"),
    logsDir,
    serverTracePath: join(logsDir, "server.trace.ndjson"),
    providerLogsDir,
    providerEventLogPath: join(providerLogsDir, "events.log"),
    terminalLogsDir: join(logsDir, "terminals"),
    environmentIdPath: join(stateDir, "environment-id"),
    serverRuntimeStatePath: join(stateDir, "server-runtime.json"),
    secretsDir: join(stateDir, "secrets"),
  };
});

export const ensureServerDirectories = Effect.fn(function* (derivedPaths: ServerDerivedPaths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs.makeDirectory(derivedPaths.stateDir, { recursive: true });
  // Only before the database exists: a No_COW WAL beside an existing copy-on-write database
  // could not be reflinked into one backup folder with it. When unsure, leave the folder as is.
  if (!(yield* fs.exists(derivedPaths.dbPath).pipe(Effect.orElseSucceed(() => true)))) {
    yield* Effect.promise(() => markNoCopyOnWrite(derivedPaths.stateDir));
  }
  yield* Effect.all(
    [
      fs.makeDirectory(derivedPaths.logsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.providerLogsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.terminalLogsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.attachmentsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.worktreesDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.keybindingsConfigPath), { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true }),
      fs.makeDirectory(derivedPaths.providerStatusCacheDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.serverRuntimeStatePath), { recursive: true }),
    ],
    { concurrency: "unbounded" },
  );
  // Logs, traces and the database are written with the process umask; keep them owner-only.
  yield* fs
    .chmod(derivedPaths.stateDir, 0o700)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restrict state directory permissions.", { cause }),
      ),
    );

  const swept = sweepStalePendingAttachments({
    attachmentsDir: derivedPaths.attachmentsDir,
    nowMs: yield* Clock.currentTimeMillis,
  });
  if (swept.deleted > 0) {
    yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
  }
});

const makeTest = Effect.fn("ServerConfig.makeTest")(function* (
  cwd: string,
  baseDirOrPrefix: string | { readonly prefix: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir =
    typeof baseDirOrPrefix === "string"
      ? baseDirOrPrefix
      : // macOS temp dirs live under the /var -> /private/var symlink; storage cleanup's
        // symlink guards compare resolved paths, so generated test dirs must be real paths.
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: baseDirOrPrefix.prefix }));
  const derivedPaths = yield* deriveServerPaths(baseDir, false);
  yield* ensureServerDirectories(derivedPaths);

  return ServerConfig.of({
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    cwd,
    baseDir,
    ...derivedPaths,
    mode: "standalone",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    port: 0,
    host: undefined,
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopTelemetryControlFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    resourceMonitorPath: undefined,
    secretBrokerPath: undefined,
    secretShimPath: undefined,
    secretApproverPath: undefined,
    dev: false,
  });
});

export const layerTest = (cwd: string, baseDirOrPrefix: string | { readonly prefix: string }) =>
  Layer.effect(ServerConfig, makeTest(cwd, baseDirOrPrefix));
