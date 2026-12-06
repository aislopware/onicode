// @effect-diagnostics nodeBuiltinImport:off - Effect has no synchronous digest.
import {
  type AgentBrowserUseTarget,
  type BrowserUseStatus,
  type OniError,
  oniError,
  type ServerSettings as ServerSettingsSnapshot,
  type ThreadId,
} from "@onicode/contracts";
import type { McpStdioServer } from "@onicode/provider-core/server/mcpSession";
import * as HostProcess from "@onicode/shared/HostProcess";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import { compareSemverVersions } from "@onicode/shared/semver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewCdpBridge from "../preview/PreviewCdpBridge.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BrowserUseDriver from "./BrowserUseDriver.ts";
import * as ObuDataSessions from "./ObuDataSessions.ts";

export class BrowserUseService extends Context.Service<
  BrowserUseService,
  {
    /** Installs obu when it is missing. False when it cannot run on this machine. */
    readonly ready: Effect.Effect<boolean>;
    /** The pinned obu has `obu data`, so code mode can drive the browser through `browser.*`. */
    readonly dataMode: boolean;
    /** The `browser` MCP server for one thread's provider session. Call after `ready`. */
    readonly mcpServer: (input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly target: AgentBrowserUseTarget;
      /** The personal browser's fixed debug port, when it has one. */
      readonly port: number | null;
    }) => Effect.Effect<Option.Option<McpStdioServer>>;
    /**
     * The thread's `obu data` client for code mode, started on first use. A new target, port or
     * panel credential replaces the thread's previous child. Call after `ready`.
     */
    readonly dataSession: (input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly target: AgentBrowserUseTarget;
      readonly port: number | null;
    }) => Effect.Effect<ObuDataSessions.ObuDataClient, OniError, Scope.Scope>;
    /**
     * Ends the thread's data session, then closes the tabs the thread's driver opened in the
     * user's browser. `forget` drops its record.
     */
    readonly endSession: (
      threadId: ThreadId,
      options: { readonly forget: boolean },
    ) => Effect.Effect<void>;
    readonly status: Effect.Effect<BrowserUseStatus>;
  }
>()("onicode/browserUse/BrowserUseService") {}

const SESSION_WAIT = "45 seconds";
const STOP_TIMEOUT = "20 seconds";
const SHARED_ENVIRONMENT = { OBU_NO_UPDATE_CHECK: "1" };
// obu's own macOS lookup, beside the PATH it searches first.
const OBU_DISCOVERS = new Set([
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]);
// obu tells the agent these in place of its own guess that an attached browser is the user's.
// The personal browser needs none: that guess is right there.
export const PANEL_NOTE =
  "Use these tools for browser work, in place of starting a browser of your own: they drive a tab of your own in Onicode's Browser panel, where the user can watch. It is not the user's own browser, so a task that names theirs is not for these tools. It opens http and https pages only: for a local file, serve its folder over http, as with `python3 -m http.server`, and open that address.";
export const ISOLATED_NOTE =
  "Use these tools for browser work, in place of starting a browser of your own: they drive a Chrome of your own, which the user cannot see. It is not the user's own browser, so a task that names theirs is not for these tools.";

const RealBrowserConfig = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeRealBrowserConfig = Schema.decodeUnknownOption(RealBrowserConfig);
const encodeRealBrowserConfig = Schema.encodeSync(RealBrowserConfig);

/** obu allows 32 characters; the hash keeps a thread id out of file names. */
export const browserUseSessionName = (threadId: ThreadId) =>
  `oni-${NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16)}`;

/** True when the environment or any project turns browser use on. */
const browserUseEnabledAnywhere = (settings: ServerSettingsSnapshot) =>
  settings.enableAgentBrowserUse ||
  Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides.enableAgentBrowserUse === true,
  );

export const make = Effect.gen(function* () {
  const driver = yield* BrowserUseDriver.BrowserUseDriver;
  const dataSessions = yield* ObuDataSessions.ObuDataSessions;
  const bridge = yield* PreviewCdpBridge.PreviewCdpBridge;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;
  const fileServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // One data dir for every thread: logins, site knowledge and the fingerprint are shared,
  // and `OBU_SESSION` keeps each thread's tabs apart inside it.
  const home = path.join(config.stateDir, "browser-use");
  const sessionEnvironment = (threadId: ThreadId) => ({
    ...SHARED_ENVIRONMENT,
    OBU_HOME: home,
    OBU_SESSION: browserUseSessionName(threadId),
  });

  // obu reads the port of a browser started with `--remote-debugging-port` from its config;
  // such a browser writes no `DevToolsActivePort` for discovery to find.
  const syncPersonalPort = Effect.fn("BrowserUseService.syncPersonalPort")(function* (
    port: number | null,
  ) {
    const file = path.join(home, "realbrowser.json");
    // A missing or unreadable file is obu's default config.
    const current: Readonly<Record<string, unknown>> = yield* fs.readFileString(file).pipe(
      Effect.map((text) => Option.getOrElse(decodeRealBrowserConfig(text), () => ({}))),
      Effect.orElseSucceed(() => ({})),
    );
    if ((current.port ?? null) === port) return;
    const { port: _port, ...kept } = current;
    yield* writeFileStringAtomically({
      filePath: file,
      contents: `${encodeRealBrowserConfig(port === null ? kept : { ...kept, port })}\n`,
    }).pipe(Effect.provideContext(fileServices));
  });

  // Sessions wait for one install. Once that fails or runs long, they start without obu
  // and the download is retried behind them, so a blocked network delays one session only.
  let waitForInstall = true;
  const ready = Effect.gen(function* () {
    const install = yield* driver.state;
    if (install.state === "unsupported") return false;
    if (install.state === "installed") return true;
    if (!waitForInstall) {
      yield* driver.executable.pipe(Effect.ignore, Effect.forkIn(serviceScope));
      return false;
    }
    const installed = yield* driver.executable.pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: SESSION_WAIT, orElse: () => Effect.succeed(false) }),
      Effect.catch((cause) =>
        Effect.logWarning("Browser use is unavailable for this session.", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
    waitForInstall = installed;
    return installed;
  });

  // obu honors a CHROME_PATH the user set and finds Chrome or Chromium in /Applications
  // itself; any other installed browser, such as Brave, is named for it.
  const userChromePath = (yield* HostProcess.Environment).CHROME_PATH;
  const chromeForObu = previewBrowser.system.pipe(
    Effect.map(
      Option.filter((browser) => userChromePath === undefined && !OBU_DISCOVERS.has(browser.path)),
    ),
    Effect.map(Option.map((browser) => browser.path)),
  );

  /** How obu starts for one thread: `mcp` for the provider's stdio server, `data` for code mode. */
  const launchSpec = Effect.fn("BrowserUseService.launchSpec")(function* (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly target: AgentBrowserUseTarget;
    readonly port: number | null;
    readonly mode: "mcp" | "data";
  }) {
    const { scope, target, port, mode } = input;
    const command = yield* driver.executable;
    const base = sessionEnvironment(scope.thread.threadId);
    // Data mode opens its tabs in the background, and the model reads the target's note from its
    // per-turn context instead of obu's.
    const env: Record<string, string> =
      mode === "data" ? { ...base, OBU_NO_ACTIVATE: "1" } : { ...base };
    const note = (text: string) => (mode === "mcp" ? { OBU_HOST_NOTE: text } : {});
    switch (target) {
      case "panel": {
        const endpoint = yield* bridge.endpoint(scope);
        return {
          command,
          args: [mode, "--host", endpoint.host, "--port", String(endpoint.port)],
          // The real lane sends a page no stealth patches: the panel's browser is Onicode's.
          env: {
            ...env,
            OBU_LANE: "real",
            OBU_ENDPOINT_PATH: endpoint.path,
            ...note(PANEL_NOTE),
          },
        } satisfies McpStdioServer;
      }
      case "isolated": {
        const browser = yield* chromeForObu;
        return {
          command,
          args: [mode],
          env: {
            ...env,
            ...(Option.isSome(browser) ? { CHROME_PATH: browser.value } : {}),
            OBU_LANE: "agent",
            ...note(ISOLATED_NOTE),
          },
        } satisfies McpStdioServer;
      }
      case "personal":
        yield* syncPersonalPort(port);
        return {
          command,
          args: [mode],
          env: { ...env, OBU_LANE: "real" },
        } satisfies McpStdioServer;
    }
  });

  const mcpServer: BrowserUseService["Service"]["mcpServer"] = Effect.fn(
    "BrowserUseService.mcpServer",
  )(
    function* (input) {
      return Option.some<McpStdioServer>(yield* launchSpec({ ...input, mode: "mcp" }));
    },
    Effect.catch((cause) =>
      Effect.logWarning("Browser use is unavailable for this session.", { cause }).pipe(
        Effect.as(Option.none<McpStdioServer>()),
      ),
    ),
  );

  const dataSession: BrowserUseService["Service"]["dataSession"] = Effect.fn(
    "BrowserUseService.dataSession",
  )(function* ({ scope, target, port }) {
    const spec = yield* launchSpec({ scope, target, port, mode: "data" }).pipe(
      Effect.mapError((cause) =>
        oniError("unavailable", "obu is not available on this machine.", {
          reason: "driver_tool_missing",
          data: { detail: String(cause) },
        }),
      ),
    );
    return yield* dataSessions.acquire(
      {
        threadId: scope.thread.threadId,
        target,
        port,
        panelSession: target === "panel" ? scope.thread.providerSessionId : "",
      },
      spec,
    );
  });

  const endSession: BrowserUseService["Service"]["endSession"] = Effect.fn(
    "BrowserUseService.endSession",
  )(
    function* (threadId, options) {
      yield* dataSessions.release(threadId);
      yield* bridge.release(threadId);
      const directory = path.join(home, "agent-sessions", browserUseSessionName(threadId));
      // Only a driver that attached to a browser leaves a record.
      if (!(yield* fs.exists(directory))) return;
      if ((yield* driver.state).state === "installed") {
        const child = yield* spawner.spawn(
          ChildProcess.make(yield* driver.executable, ["stop", "--close-tabs"], {
            shell: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            env: sessionEnvironment(threadId),
            extendEnv: true,
            forceKillAfter: "3 seconds",
          }),
        );
        yield* child.exitCode.pipe(Effect.timeoutOption(STOP_TIMEOUT));
      }
      if (options.forget) yield* fs.remove(directory, { recursive: true, force: true });
    },
    Effect.scoped,
    Effect.catch((cause) => Effect.logWarning("Could not end a browser use session.", { cause })),
  );

  // Download ahead of the first session that needs obu.
  yield* Stream.concat(
    Stream.fromEffect(settings.getSettings).pipe(Stream.catch(() => Stream.empty)),
    settings.streamChanges,
  ).pipe(
    Stream.map(browserUseEnabledAnywhere),
    Stream.changes,
    Stream.runForEach((enabled) => (enabled ? Effect.ignore(driver.executable) : Effect.void)),
    Effect.forkScoped,
  );

  const status = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(
      Effect.map(browserUseEnabledAnywhere),
      Effect.orElseSucceed(() => false),
    );
    let install = yield* driver.state;
    if (enabled && install.state === "missing") {
      // A client asks right after turning this on, before the settings stream sees the change.
      yield* driver.executable.pipe(
        Effect.ignore,
        Effect.forkIn(serviceScope, { startImmediately: true }),
      );
      install = yield* driver.state;
    }
    return { driverVersion: driver.version, install } satisfies BrowserUseStatus;
  }).pipe(Effect.withSpan("BrowserUseService.status"));

  return BrowserUseService.of({
    ready,
    dataMode: compareSemverVersions(driver.version, BrowserUseDriver.DATA_MODE_SINCE) >= 0,
    mcpServer,
    dataSession,
    endSession,
    status,
  });
});

export const layer = Layer.effect(BrowserUseService, make);
