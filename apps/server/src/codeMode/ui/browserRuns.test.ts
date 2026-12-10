import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { AgentBrowserUseTarget, OniError } from "@onicode/contracts";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import type { Observation, PerformResult } from "@onicode/obu-core/rpc";
import type { McpProviderSessionConfig } from "@onicode/provider-core/server/mcpSession";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BrowserUseService from "../../browserUse/BrowserUseService.ts";
import type { ObuWorkerClient } from "../../browserUse/ObuWorkerSessions.ts";
import * as ServerConfig from "../../config.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import { testExecContext, testScope } from "../codeModeTestkit.ts";
import * as HubExecControl from "../HubExecControl.ts";
import * as BrowserRuns from "./browserRuns.ts";
import { BROWSER_OPS } from "./browserSurface.ts";
import * as UiRootPins from "./UiRootPins.ts";

interface Sent {
  readonly method: keyof ObuWorkerClient;
  readonly payload: unknown;
}

const node = {
  h: "h1",
  role: "button",
  name: "Save",
  text: "Save",
  disabled: false,
  visible: true,
  editable: false,
  box: [0, 0, 10, 10],
} as const;

/** One tab is active; the fake worker answers every RPC method from these fixtures. */
const fakeObu = (perform: PerformResult = {}) => {
  const sent: Array<Sent> = [];
  const waiting = Deferred.makeUnsafe<void>();
  const state = { active: "tab-1" };
  const record = <A>(method: keyof ObuWorkerClient, payload: unknown, value: A) =>
    Effect.sync(() => {
      sent.push({ method, payload });
      return value;
    });
  const client: ObuWorkerClient = {
    TabsList: () =>
      record(
        "TabsList",
        {},
        {
          tabs: ["tab-1", "tab-2"].map((id) => ({
            id,
            url: `https://${id}.test/`,
            title: id,
            active: id === state.active,
          })),
        },
      ),
    Observe: (payload) =>
      Effect.suspend((): Effect.Effect<Observation> => {
        sent.push({ method: "Observe", payload });
        // Like obu: an observe with the current rev waits for a change, here none.
        return payload.sinceRev === "r1"
          ? Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Effect.sleep(payload.waitMs)),
              Effect.as<Observation>({ rev: "r1", unchanged: true as const }),
            )
          : Effect.succeed<Observation>({ rev: "r1", total: 1, nodes: [node] });
      }),
    Perform: (payload) => record("Perform", payload, perform),
    Read: (payload) => record("Read", payload, { value: null }),
    ReadAll: (payload) => record("ReadAll", payload, { values: ["Save"] }),
    Keyboard: (payload) => record("Keyboard", payload, {}),
    Navigate: (payload) =>
      record("Navigate", payload, {
        url: payload.kind === "goto" ? payload.url : "",
        title: "T",
      }),
    TabsOpen: (payload) => record("TabsOpen", payload, { id: "tab-3" }),
    TabsClose: (payload) => record("TabsClose", payload, {}),
    TabMeta: (payload) => {
      const id = payload.tab ?? state.active;
      return record("TabMeta", payload, { id, url: `https://${id}.test/`, title: id });
    },
    DialogPolicy: (payload) => record("DialogPolicy", payload, {}),
    ExpectDialog: (payload) => record("ExpectDialog", payload, {}),
    DialogsList: (payload) => record("DialogsList", payload, { dialogs: [] }),
    DownloadsList: (payload) => record("DownloadsList", payload, { downloads: [] }),
    WaitForDownload: (payload) =>
      record("WaitForDownload", payload, {
        download: {
          guid: "dl-1",
          url: "https://tab-1.test/a.pdf",
          suggestedFilename: "a.pdf",
          state: "completed" as const,
        },
      }),
    WaitFor: (payload) =>
      record("WaitFor", payload, {
        matched: true,
        url: `https://${payload.tab ?? state.active}.test/`,
      }),
    ViewportSet: (payload) => record("ViewportSet", payload, {}),
    EmulateMedia: (payload) => record("EmulateMedia", payload, {}),
    PageLogs: (payload) => record("PageLogs", payload, { console: [], network: [] }),
    BlockUrls: (payload) => record("BlockUrls", payload, {}),
    Screenshot: (payload) =>
      record("Screenshot", payload, {
        path: payload.path,
        width: 1,
        height: 1,
        bytes: 1,
        mimeType: "image/png",
      }),
    ObuSee: (payload) => record("ObuSee", payload, { text: "ok", images: [], notes: [] }),
    ObuVision: (payload) =>
      record("ObuVision", payload, { text: "ok", path: payload.path, width: 1, height: 1 }),
    ObuState: (payload) => record("ObuState", payload, { text: "ok", notes: [] }),
    ObuEvaluate: (payload) => record("ObuEvaluate", payload, { value: "eval-ok", notes: [] }),
    CloseOwnTabs: (payload) => record("CloseOwnTabs", payload, { closed: 0, kept: [] }),
    Status: () =>
      record(
        "Status",
        {},
        {
          rssBytes: 0,
          inFlight: 0,
          tabs: 2,
          lane: "panel" as const,
          launched: true,
          cdpLagged: 0,
          cdpShrunk: 0,
        },
      ),
  };
  return { sent, state, client, waiting };
};

const withRuns = <A, E>(
  options: {
    readonly browserUse?: { readonly target: AgentBrowserUseTarget; readonly port: number | null };
    readonly perform?: PerformResult;
    /** The thread's live provider session over `browserUse`'s default; null when it ended. */
    readonly live?: Partial<McpProviderSessionConfig> | null;
    /** What each bearer token resolves to. */
    readonly credentials?: Readonly<Record<string, McpThreadInvocationScope>>;
  },
  body: (input: {
    readonly runs: Effect.Success<typeof BrowserRuns.makeRuns>;
    readonly obu: ReturnType<typeof fakeObu>;
    readonly opened: ReadonlyArray<McpThreadInvocationScope>;
  }) => Effect.Effect<A, E>,
) => {
  const obu = fakeObu(options.perform);
  const opened: Array<McpThreadInvocationScope> = [];
  const hub = Layer.mock(HubExecControl.HubExecControl)({ events: Stream.never });
  const sessions = Layer.mock(McpProviderSessions.McpProviderSessions)({
    read: () =>
      Effect.succeed(
        options.live === null || (options.browserUse === undefined && options.live === undefined)
          ? undefined
          : ({
              providerSessionId: testScope.thread.providerSessionId,
              browserUse: options.browserUse,
              ...options.live,
            } as McpProviderSessionConfig),
      ),
  });
  const registry = Layer.mock(McpSessionRegistry.McpSessionRegistry)({
    resolve: (token) => Effect.succeed(options.credentials?.[token]),
  });
  const browserUse = Layer.mock(BrowserUseService.BrowserUseService)({
    session: ({ scope }) =>
      Effect.sync(() => {
        opened.push(scope);
        return obu.client;
      }),
  });
  const layer = Layer.mergeAll(
    LocatorEngine.layer,
    UiRootPins.layer.pipe(Layer.provide(hub)),
    CodeModeLanes.layer,
    CodeModeMedia.layer,
    sessions,
    registry,
    browserUse,
  ).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-browser-runs" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
  return Effect.gen(function* () {
    const runs = yield* BrowserRuns.makeRuns;
    return yield* body({ runs, obu, opened });
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.scoped,
  );
};

const panel = { target: "panel", port: null } as const;
const page = (pin: number) => ({ kind: "page", pin }) as const;
const saveButton = (pin: number) => ({
  surface: "browser" as const,
  root: page(pin),
  steps: [{ k: "role" as const, role: "button" as const, name: { s: "Save" } }],
});

const run = (
  runs: Effect.Success<typeof BrowserRuns.makeRuns>,
  op: string,
  ctx: ReturnType<typeof testExecContext>,
  args: unknown,
) => {
  const fn = (
    runs as Readonly<
      Record<string, (c: typeof ctx, a: unknown) => Effect.Effect<unknown, OniError>>
    >
  )[op];
  if (fn === undefined) throw new Error(`no run for ${op}`);
  return fn(ctx, args);
};

describe("browserRuns", () => {
  it.effect("has one run per browser op", () =>
    withRuns({ browserUse: panel }, ({ runs }) =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          Object.keys(runs).toSorted(),
          BROWSER_OPS.map((op) => op.op).toSorted(),
        );
      }),
    ),
  );

  it.effect(
    "binds the page to the active tab at its first op and keeps it after the tab changes",
    () =>
      withRuns(
        { browserUse: panel, perform: { dialog: { type: "alert", message: "Hi" } } },
        ({ runs, obu }) =>
          Effect.gen(function* () {
            const ctx = testExecContext();
            const clicked = yield* run(runs, "browser.locator.click", ctx, {
              expr: saveButton(1),
              args: [{ button: "right", modifiers: ["ControlOrMeta", "Shift"] }],
            });
            assert.deepStrictEqual(clicked, {
              value: undefined,
              dialog: { type: "alert", message: "Hi" },
            });
            const observe = obu.sent.find((entry) => entry.method === "Observe");
            assert.deepStrictEqual((observe?.payload as { tab?: string })?.tab, "tab-1");
            assert.deepStrictEqual((observe?.payload as { expr?: unknown })?.expr, {
              steps: [{ k: "role", role: "button", name: { s: "Save" } }],
            });
            const perform = obu.sent.find((entry) => entry.method === "Perform");
            assert.deepStrictEqual(perform?.payload, {
              tab: "tab-1",
              h: "h1",
              action: {
                type: "click",
                button: "right",
                modifiers: ["Meta", "Shift"],
              },
            });
            obu.state.active = "tab-2";
            assert.strictEqual(
              yield* run(runs, "browser.page.url", ctx, { root: page(1), args: [] }),
              "https://tab-1.test/",
            );
            // A new page pins the tab active now.
            assert.strictEqual(
              yield* run(runs, "browser.page.title", ctx, { root: page(2), args: [] }),
              "tab-2",
            );
          }),
      ),
  );

  it.effect("selectOption sends text matches and returns the selected values", () =>
    withRuns({ browserUse: panel, perform: { readback: ["red", "blue"] } }, ({ runs, obu }) =>
      Effect.gen(function* () {
        const ctx = testExecContext();
        const selected = yield* run(runs, "browser.locator.selectOption", ctx, {
          expr: saveButton(1),
          args: [["red", { re: "^bl", flags: "i" }]],
        });
        assert.deepStrictEqual(selected, { value: ["red", "blue"], dialog: null });
        assert.deepStrictEqual(
          (obu.sent.find((entry) => entry.method === "Perform")?.payload as { action?: unknown })
            ?.action,
          {
            type: "selectOption",
            values: [{ s: "red" }, { re: "^bl", flags: "i" }],
          },
        );
      }),
    ),
  );

  it.effect("scrollUntilVisible scrolls the node in and leaves the device's options out", () =>
    withRuns({ browserUse: panel }, ({ runs, obu }) =>
      Effect.gen(function* () {
        yield* run(runs, "browser.locator.scrollUntilVisible", testExecContext(), {
          expr: saveButton(1),
          args: [{ direction: "up", maxPasses: 3, timeout: 2000 }],
        });
        assert.deepStrictEqual(obu.sent.find((entry) => entry.method === "Perform")?.payload, {
          tab: "tab-1",
          h: "h1",
          action: { type: "scrollUntilVisible" },
        });
      }),
    ),
  );

  it.effect("expect runs the engine's predicate, .not included", () =>
    withRuns({ browserUse: panel }, ({ runs, obu }) =>
      Effect.gen(function* () {
        const ctx = testExecContext();
        assert.isNull(
          yield* run(runs, "browser.expect.toHaveText", ctx, {
            expr: saveButton(1),
            not: false,
            args: ["Save"],
          }),
        );
        const negated = yield* Effect.forkChild(
          Effect.exit(
            run(runs, "browser.expect.toHaveText", ctx, {
              expr: saveButton(1),
              not: true,
              args: ["Save", { timeout: 1000 }],
            }),
          ),
        );
        yield* Deferred.await(obu.waiting);
        yield* TestClock.adjust("2 seconds");
        const failure = yield* Fiber.join(negated);
        const reason = Exit.isFailure(failure)
          ? failure.cause.reasons.find((candidate) => candidate._tag === "Fail")
          : undefined;
        assert.strictEqual(
          reason?._tag === "Fail" ? (reason.error as OniError).reason : undefined,
          "ASSERTION_FAILED",
        );
      }),
    ),
  );

  it.effect("info names the target and its note; with browser use off the ops are hidden", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [AgentBrowserUseTarget, string | null]> = [
        ["panel", BrowserUseService.PANEL_NOTE],
        ["isolated", BrowserUseService.ISOLATED_NOTE],
        ["personal", null],
      ];
      for (const [target, note] of cases) {
        const info = yield* withRuns({ browserUse: { target, port: null } }, ({ runs }) =>
          run(runs, "browser.info", testExecContext(), { args: [] }),
        );
        assert.deepStrictEqual(info, { target, note });
      }
      const off = yield* withRuns({}, ({ runs }) =>
        Effect.exit(run(runs, "browser.tabs", testExecContext(), { args: [] })),
      );
      const failure = Exit.isFailure(off)
        ? off.cause.reasons.find((reason) => reason._tag === "Fail")
        : undefined;
      assert.strictEqual(
        failure?._tag === "Fail" ? (failure.error as OniError).reason : undefined,
        "hidden_in_thread",
      );
    }),
  );

  it.effect("a background exec keeps its launch browser after its provider session ends", () =>
    withRuns({ live: null }, ({ runs, opened }) =>
      Effect.gen(function* () {
        const ctx = testExecContext({
          browserUse: { target: "isolated", port: null },
        });
        const info = yield* run(runs, "browser.info", ctx, { args: [] });
        assert.deepStrictEqual(info, { target: "isolated", note: BrowserUseService.ISOLATED_NOTE });
        yield* run(runs, "browser.tabs", ctx, { args: [] });
        assert.deepStrictEqual(opened, [testScope]);
      }),
    ),
  );

  it.effect("an exec launched under an older credential drives the panel as the live one", () => {
    const current = { ...testScope, thread: { ...testScope.thread, providerSessionId: "next" } };
    return withRuns(
      {
        browserUse: panel,
        live: { providerSessionId: "next", authorizationHeader: "Bearer next-token" },
        credentials: { "next-token": current },
      },
      ({ runs, opened }) =>
        Effect.gen(function* () {
          yield* run(runs, "browser.tabs", testExecContext(), { args: [] });
          assert.deepStrictEqual(opened, [current]);
        }),
    );
  });

  it.effect("obu's tools run on their page's tab, not on obu's working tab", () =>
    withRuns({ browserUse: panel }, ({ runs, obu }) =>
      Effect.gen(function* () {
        const ctx = testExecContext();
        // A page from newPage(): its tab is never the active one.
        yield* run(runs, "browser.obu.see", ctx, {
          root: { kind: "page", pin: 1, tab: "tab-3" },
          args: [{ mode: "content" }],
        });
        yield* run(runs, "browser.obu.evaluate", ctx, {
          root: { kind: "page", pin: 1, tab: "tab-3" },
          args: ["document.title"],
        });
        // browser.obu: the active tab, pinned at its first call.
        yield* run(runs, "browser.obu.state", ctx, { root: page(2), args: [{ op: "cookies" }] });
        const calls = obu.sent.filter(
          (entry) =>
            entry.method === "ObuSee" ||
            entry.method === "ObuEvaluate" ||
            entry.method === "ObuState",
        );
        assert.deepStrictEqual(
          calls.map((entry) => [(entry.payload as { tab?: string }).tab, entry.method]),
          [
            ["tab-3", "ObuSee"],
            ["tab-3", "ObuEvaluate"],
            ["tab-1", "ObuState"],
          ],
        );
      }),
    ),
  );

  it.effect("newPage opens a tab and goto navigates the pinned one", () =>
    withRuns({ browserUse: panel }, ({ runs, obu }) =>
      Effect.gen(function* () {
        const ctx = testExecContext();
        assert.deepStrictEqual(
          yield* run(runs, "browser.newPage", ctx, { args: ["https://n.test/"] }),
          {
            tab: "tab-3",
          },
        );
        const went = yield* run(runs, "browser.page.goto", ctx, {
          root: { kind: "page", pin: 4, tab: "tab-3" },
          args: ["https://n.test/next", { waitUntil: "commit" }],
        });
        assert.deepStrictEqual(went, { url: "https://n.test/next", title: "T", dialog: null });
        assert.strictEqual(obu.sent.at(-1)?.method, "Navigate");
        assert.deepStrictEqual(obu.sent.at(-1)?.payload, {
          tab: "tab-3",
          kind: "goto",
          url: "https://n.test/next",
          waitUntil: "commit",
        });
      }),
    ),
  );

  it.effect(
    "locator.evaluate resolves handle and forwards to ObuEvaluate; reload forwards ignoreCache",
    () =>
      withRuns({ browserUse: panel }, ({ runs, obu }) =>
        Effect.gen(function* () {
          const ctx = testExecContext();
          const evaluated = yield* run(runs, "browser.locator.evaluate", ctx, {
            expr: saveButton(1),
            args: ["(el) => el.tagName"],
          });
          assert.deepStrictEqual(evaluated, { value: "eval-ok", dialog: null });
          const evalCall = obu.sent.find((entry) => entry.method === "ObuEvaluate");
          assert.deepStrictEqual(evalCall?.payload, {
            tab: "tab-1",
            js: "(el) => el.tagName",
            h: "h1",
          });

          yield* run(runs, "browser.page.reload", ctx, {
            root: page(1),
            args: [{ waitUntil: "networkidle", ignoreCache: true }],
          });
          assert.deepStrictEqual(obu.sent.at(-1)?.payload, {
            tab: "tab-1",
            kind: "reload",
            waitUntil: "networkidle",
            ignoreCache: true,
          });

          yield* run(runs, "browser.newPage", ctx, {
            args: ["https://n.test/", { waitUntil: "networkidle" }],
          });
          assert.deepStrictEqual(obu.sent.at(-1)?.payload, {
            url: "https://n.test/",
            waitUntil: "networkidle",
          });
        }),
      ),
  );
});
