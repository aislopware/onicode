import {
  type AgentBrowserUseTarget,
  type BrowserUseStatus,
  type OniError,
  type ServerSettings as ServerSettingsSnapshot,
  type ThreadId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BunBinary from "../codeMode/bunBinary.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ObuWorkerSessions from "./ObuWorkerSessions.ts";

export class BrowserUseService extends Context.Service<
  BrowserUseService,
  {
    /** Installs Bun when it is missing. False when it cannot run on this machine. */
    readonly ready: Effect.Effect<boolean>;
    /**
     * The thread's OBU worker client for code mode, started on first use. A new target, port or
     * panel credential replaces the thread's previous worker. Call after `ready`.
     */
    readonly session: (input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly target: AgentBrowserUseTarget;
      readonly port: number | null;
    }) => Effect.Effect<ObuWorkerSessions.ObuWorkerClient, OniError, Scope.Scope>;
    /**
     * Ends the thread's browser worker and closes the tabs it opened in the user's browser.
     * `forget` drops its session record.
     */
    readonly endSession: (
      threadId: ThreadId,
      options: { readonly forget: boolean },
    ) => Effect.Effect<void>;
    readonly status: Effect.Effect<BrowserUseStatus>;
  }
>()("onicode/browserUse/BrowserUseService") {}

const SESSION_WAIT = "45 seconds";
// obu's own macOS lookup, beside the PATH it searches first.
const OBU_DISCOVERS = new Set([
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]);
// Code mode's per-turn context tells the agent these, so it never takes an attached browser for the
// user's. The personal browser needs none: it is the user's.
export const PANEL_NOTE =
  "Use these tools for browser work, in place of starting a browser of your own: they drive a tab of your own in Onicode's Browser panel, where the user can watch. It is not the user's own browser, so a task that names theirs is not for these tools. It opens http and https pages only: for a local file, serve its folder over http, as with `python3 -m http.server`, and open that address.";
export const ISOLATED_NOTE =
  "Use these tools for browser work, in place of starting a browser of your own: they drive a Chrome of your own, which the user cannot see. It is not the user's own browser, so a task that names theirs is not for these tools.";

/** True when the environment or any project turns browser use on. */
const browserUseEnabledAnywhere = (settings: ServerSettingsSnapshot) =>
  settings.enableAgentBrowserUse ||
  Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides.enableAgentBrowserUse === true,
  );

export const make = Effect.gen(function* () {
  const bun = yield* BunBinary.BunRuntime;
  const workerSessions = yield* ObuWorkerSessions.ObuWorkerSessions;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const settings = yield* ServerSettings.ServerSettingsService;
  const serviceScope = yield* Effect.scope;

  // Sessions wait for one install. Once that fails or runs long, they start without browser use
  // and the download is retried behind them, so a blocked network delays one session only.
  let waitForInstall = true;
  const ready = Effect.gen(function* () {
    const install = yield* bun.state;
    if (install.state === "unsupported") return false;
    if (install.state === "installed") return true;
    if (!waitForInstall) {
      yield* bun.executable.pipe(Effect.ignore, Effect.forkIn(serviceScope));
      return false;
    }
    const installed = yield* bun.executable.pipe(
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

  const session: BrowserUseService["Service"]["session"] = Effect.fn("BrowserUseService.session")(
    function* ({ scope, target, port }) {
      const chromePath =
        target === "isolated" ? Option.getOrUndefined(yield* chromeForObu) : undefined;
      return yield* workerSessions.acquire({
        scope,
        target,
        port,
        ...(chromePath === undefined ? {} : { chromePath }),
      });
    },
  );

  const endSession: BrowserUseService["Service"]["endSession"] = Effect.fn(
    "BrowserUseService.endSession",
  )(function* (threadId, options) {
    const port = yield* settings.getSettings.pipe(
      Effect.map((current) => current.agentBrowserUsePort),
      Effect.orElseSucceed(() => null),
    );
    yield* workerSessions.closeOwnTabs(threadId, { ...options, port });
  });

  // Download Bun ahead of the first session that needs browser use.
  yield* Stream.concat(
    Stream.fromEffect(settings.getSettings).pipe(Stream.catch(() => Stream.empty)),
    settings.streamChanges,
  ).pipe(
    Stream.map(browserUseEnabledAnywhere),
    Stream.changes,
    Stream.runForEach((enabled) => (enabled ? Effect.ignore(bun.executable) : Effect.void)),
    Effect.forkScoped,
  );

  const status = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(
      Effect.map(browserUseEnabledAnywhere),
      Effect.orElseSucceed(() => false),
    );
    let install = yield* bun.state;
    if (enabled && install.state === "missing") {
      // A client asks right after turning this on, before the settings stream sees the change.
      yield* bun.executable.pipe(
        Effect.ignore,
        Effect.forkIn(serviceScope, { startImmediately: true }),
      );
      install = yield* bun.state;
    }
    return { driverVersion: bun.version, install } satisfies BrowserUseStatus;
  }).pipe(Effect.withSpan("BrowserUseService.status"));

  return BrowserUseService.of({
    ready,
    session,
    endSession,
    status,
  });
});

export const layer = Layer.effect(BrowserUseService, make);
