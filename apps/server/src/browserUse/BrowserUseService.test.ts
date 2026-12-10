import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, oniError, ProviderInstanceId, ThreadId } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BunBinary from "../codeMode/bunBinary.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BrowserUseService from "./BrowserUseService.ts";
import * as ObuWorkerSessions from "./ObuWorkerSessions.ts";

const BRAVE = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const threadId = ThreadId.make("browser-use-thread");
const scope = {
  environmentId: EnvironmentId.make("browser-use-environment"),
  thread: {
    threadId,
    providerSessionId: "agent-a",
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
  client: undefined,
  requestNamespace: "browser-use",
  capabilities: new Set(["preview", "preview-driver"] as const),
  issuedAt: 1,
};

const fakeClient = {} as ObuWorkerSessions.ObuWorkerClient;

const makeHarness = Effect.fn("test.makeBrowserUseService")(function* (
  bun?: Partial<BunBinary.BunRuntime["Service"]>,
  host: {
    readonly system?: PreviewBrowser.PreviewBrowserExecutable;
    readonly environment?: NodeJS.ProcessEnv;
  } = { system: { path: BRAVE, version: PreviewBrowser.VERSION, app: "Brave Browser" } },
) {
  const acquired: Array<ObuWorkerSessions.ObuWorkerAcquireInput> = [];
  const closedOwnTabs: Array<{ readonly threadId: ThreadId; readonly forget: boolean }> = [];

  const service = yield* BrowserUseService.make.pipe(
    Effect.provideService(
      ObuWorkerSessions.ObuWorkerSessions,
      ObuWorkerSessions.ObuWorkerSessions.of({
        acquire: (input) =>
          Effect.sync(() => {
            acquired.push(input);
            return fakeClient;
          }),
        release: () => Effect.void,
        closeOwnTabs: (id, options) =>
          Effect.sync(() => {
            closedOwnTabs.push({ threadId: id, forget: options.forget });
          }),
      }),
    ),
    Effect.provideService(
      BunBinary.BunRuntime,
      BunBinary.BunRuntime.of({
        version: "1.4.5",
        state: Effect.succeed({ state: "installed" }),
        executable: Effect.succeed("/fake/bun"),
        ...bun,
      }),
    ),
    Effect.provideService(
      PreviewBrowser.PreviewBrowser,
      PreviewBrowser.PreviewBrowser.of({
        executable: Effect.die("browser use launches no preview browser"),
        installed: Effect.die("browser use launches no preview browser"),
        system: Effect.succeed(Option.fromUndefinedOr(host.system)),
      }),
    ),
    Effect.provideService(HostProcess.Environment, host.environment ?? {}),
  );

  return {
    service,
    acquired,
    closedOwnTabs,
    acquire: (target: "panel" | "isolated" | "personal", port: number | null = null) =>
      service
        .session({ scope, target, port })
        .pipe(Effect.andThen(Effect.sync(() => acquired.at(-1)!)), Effect.scoped),
  };
});

const layer = ServerSettings.ServerSettingsService.layerTest().pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("BrowserUseService", () => {
  it.effect(
    "passes target, port, scope, and discovered non-Chrome browser to ObuWorkerSessions",
    () =>
      Effect.gen(function* () {
        const { acquire } = yield* makeHarness();

        expect(yield* acquire("panel")).toEqual({
          scope,
          target: "panel",
          port: null,
        });
        expect(yield* acquire("isolated")).toEqual({
          scope,
          target: "isolated",
          port: null,
          chromePath: BRAVE,
        });
        expect(yield* acquire("personal", 9555)).toEqual({
          scope,
          target: "personal",
          port: 9555,
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each([
    { name: "no installed browser", host: {} },
    {
      name: "a Chrome obu finds itself",
      host: {
        system: {
          path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          version: "157.0.1.2",
          app: "Google Chrome",
        },
      },
    },
    {
      name: "a CHROME_PATH the user set",
      host: {
        system: { path: BRAVE, version: "157.1.99.57", app: "Brave Browser" },
        environment: { CHROME_PATH: "/opt/chromium" },
      },
    },
  ])("leaves obu's own browser choice alone with $name", ({ host }) =>
    Effect.gen(function* () {
      const { acquire } = yield* makeHarness(undefined, host);
      expect((yield* acquire("isolated")).chromePath).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("starts a session without browser use when Bun cannot be installed", () =>
    Effect.gen(function* () {
      const unsupported = yield* makeHarness({ state: Effect.succeed({ state: "unsupported" }) });
      expect(yield* unsupported.service.ready).toBe(false);

      let attempt: BunBinary.BunRuntime["Service"]["executable"] = Effect.fail(
        oniError("unavailable", "No network.", { reason: "runtime_unavailable" }),
      );
      const { service } = yield* makeHarness({
        state: Effect.succeed({ state: "missing" }),
        executable: Effect.suspend(() => attempt),
      });
      expect(yield* service.ready).toBe(false);
      // A later session does not wait on a download that hangs.
      attempt = Effect.never;
      expect(yield* service.ready).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("reports Bun version and install state in status", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        version: "1.4.5",
        state: Effect.succeed({ state: "installed" }),
      });
      expect(yield* service.status).toEqual({
        driverVersion: "1.4.5",
        install: { state: "installed" },
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("delegates endSession to ObuWorkerSessions.closeOwnTabs", () =>
    Effect.gen(function* () {
      const { service, closedOwnTabs } = yield* makeHarness();
      yield* service.endSession(threadId, { forget: false });
      yield* service.endSession(threadId, { forget: true });
      expect(closedOwnTabs).toEqual([
        { threadId, forget: false },
        { threadId, forget: true },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
