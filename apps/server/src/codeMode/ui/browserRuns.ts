import { type OniError, oniError } from "@onicode/contracts";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import type { ScriptLocatorExpr, ScriptRootRef } from "@onicode/locator-engine/expression";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as BrowserUseService from "../../browserUse/BrowserUseService.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import type * as CodeModeMedia from "../CodeModeMedia.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import * as BrowserDriver from "./BrowserDriver.ts";
import {
  BROWSER_LOCATOR_INPUTS,
  KEYBOARD_INPUTS,
  OBU_INPUTS,
  PAGE_INPUTS,
  ROOT_INPUTS,
} from "./browserSurface.ts";
import * as UiRootPins from "./UiRootPins.ts";
import {
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_READ_INPUTS,
  predicateOf,
  toTextMatch,
  waitOf,
} from "./uiShared.ts";

type Input<T extends { readonly Type: unknown }> = T["Type"];
type ActionVerb = keyof typeof LOCATOR_ACTION_INPUTS;
type ReadVerb = keyof typeof LOCATOR_READ_INPUTS;

const browserOff = oniError("permission_denied", "Browser use is off for this thread.", {
  reason: "hidden_in_thread",
});

/** obu's `perform` arguments (spec-ui §2.2) and the action's timeout, from the script's. */
const performArgs = (
  verb: ActionVerb,
  args: Input<(typeof LOCATOR_ACTION_INPUTS)[ActionVerb]>["args"],
  controlOrMeta: "Meta" | "Control",
): { readonly perform: Readonly<Record<string, unknown>>; readonly timeout?: number } => {
  const [first, second] = args as ReadonlyArray<unknown>;
  const options = (value: unknown) =>
    (value ?? {}) as { readonly timeout?: number } & Readonly<Record<string, unknown>>;
  const withTimeout = (perform: Readonly<Record<string, unknown>>, value: unknown) => {
    const timeout = options(value).timeout;
    return timeout === undefined ? { perform } : { perform, timeout };
  };
  switch (verb) {
    case "click":
    case "dblclick": {
      const click = options(first) as Input<typeof LOCATOR_ACTION_INPUTS.click>["args"][0] & {};
      return withTimeout(
        {
          ...(click.button === undefined ? {} : { button: click.button }),
          ...(click.modifiers === undefined
            ? {}
            : {
                modifiers: click.modifiers.map((key) =>
                  key === "ControlOrMeta" ? controlOrMeta : key,
                ),
              }),
        },
        first,
      );
    }
    case "fill":
      return withTimeout({ value: first }, second);
    case "pressSequentially": {
      const delay = options(second).delay;
      return withTimeout({ text: first, ...(delay === undefined ? {} : { delay }) }, second);
    }
    case "press":
      return withTimeout({ key: first }, second);
    case "selectOption": {
      const values = Array.isArray(first) ? first : [first];
      return withTimeout({ values: values.map(toTextMatch) }, second);
    }
    case "setInputFiles":
      return withTimeout({ files: Array.isArray(first) ? first : [first] }, second);
    default:
      return withTimeout({}, first);
  }
};

const entries = <T extends Record<string, unknown>>(table: T) =>
  Object.keys(table) as unknown as ReadonlyArray<Extract<keyof T, string>>;

/**
 * The `browser.*` runs (spec-ui §1.7, canon 36). Locator and `expect` runs build the exec's
 * `UiDriver` and call the engine; the rest call `BrowserDriver`. Page ops hold their tab's lane.
 */
export const makeRuns = Effect.gen(function* () {
  const engine = yield* LocatorEngine.LocatorEngine;
  const pins = yield* UiRootPins.UiRootPins;
  const lanes = yield* CodeModeLanes.CodeModeLanes;
  const browserUse = yield* BrowserUseService.BrowserUseService;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  // obu drives a browser on this host, so ControlOrMeta follows this host's platform.
  const controlOrMeta = (yield* HostProcess.Platform) === "darwin" ? "Meta" : "Control";
  const driverContext = yield* Effect.context<
    CodeModeMedia.CodeModeMedia | CodeModeLanes.CodeModeLanes
  >();

  /**
   * The thread's browser and the credential its session runs as: the live provider session's, or
   * the exec's own once that ended, since a background exec outlives it.
   */
  const browserOf = Effect.fn("BrowserRuns.browserOf")(function* (ctx: ExecContext) {
    const live = yield* sessions.read(ctx.threadId);
    const browser = live === undefined ? ctx.browserUse : live.browserUse;
    if (browser === undefined) return yield* browserOff;
    if (
      live === undefined ||
      browser.target !== "panel" ||
      live.providerSessionId === ctx.scope.thread.providerSessionId
    ) {
      return { ...browser, scope: ctx.scope };
    }
    // The panel's bridge holds one credential per thread: an exec launched under an older one
    // runs as the live one, or each would take the bridge back and end the other's session.
    const scope = yield* registry.resolve(live.authorizationHeader.replace(/^Bearer\s+/, ""));
    if (scope === undefined || scope.thread.threadId !== ctx.threadId) {
      return yield* oniError("unavailable", "The thread's browser session is changing; retry.", {
        reason: "browser_closed",
      });
    }
    return { ...browser, scope };
  });

  /** `body` with the exec's driver over the thread's OBU worker session. */
  const withDriver = <A>(
    ctx: ExecContext,
    body: (driver: BrowserDriver.BrowserDriver) => Effect.Effect<A, OniError>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* browserUse.session(yield* browserOf(ctx));
        const driver = yield* BrowserDriver.make(ctx, client).pipe(Effect.provide(driverContext));
        return yield* body(driver);
      }),
    );

  const resolveRoot =
    (ctx: ExecContext, driver: BrowserDriver.BrowserDriver): UiRootPins.ResolveRoot =>
    (root) =>
      (root.kind === "page" && root.tab !== undefined
        ? Effect.succeed(root.tab)
        : driver.tab().pipe(Effect.map((tab) => tab.id))
      ).pipe(Effect.map((tab) => ({ kind: "page" as const, threadId: ctx.threadId, tab })));

  const pageTab = (ctx: ExecContext, driver: BrowserDriver.BrowserDriver, root: ScriptRootRef) =>
    pins.resolve(ctx, root, resolveRoot(ctx, driver)).pipe(
      Effect.flatMap((resolved) =>
        resolved.kind === "page"
          ? Effect.succeed(resolved.tab)
          : Effect.fail(
              oniError("invalid_arguments", "A browser page op needs a page.", {
                reason: "bad_locator",
              }),
            ),
      ),
    );

  const locator = (
    ctx: ExecContext,
    driver: BrowserDriver.BrowserDriver,
    expr: ScriptLocatorExpr,
  ) =>
    UiRootPins.resolveLocator(ctx, expr, resolveRoot(ctx, driver)).pipe(
      Effect.provideService(UiRootPins.UiRootPins, pins),
    );

  /** A page op in its tab's lane, the one locator actions on that tab take. */
  const onPage = <A>(
    ctx: ExecContext,
    root: ScriptRootRef,
    body: (driver: BrowserDriver.BrowserDriver, tab: string) => Effect.Effect<A, OniError>,
    options: { readonly lane: boolean } = { lane: true },
  ) =>
    withDriver(ctx, (driver) =>
      pageTab(ctx, driver, root).pipe(
        Effect.flatMap((tab) =>
          options.lane
            ? lanes.withLane(ctx, `browser:${ctx.threadId}:${tab}`, body(driver, tab))
            : body(driver, tab),
        ),
      ),
    );

  const actionRuns: OpRuns = {
    ...Object.fromEntries(
      entries(LOCATOR_ACTION_INPUTS).map((verb) => [
        `browser.locator.${verb}`,
        (ctx: ExecContext, args: unknown) => {
          const input = args as Input<(typeof LOCATOR_ACTION_INPUTS)[typeof verb]>;
          return withDriver(ctx, (driver) =>
            Effect.gen(function* () {
              const expr = yield* locator(ctx, driver, input.expr);
              const { perform, timeout } = performArgs(verb, input.args, controlOrMeta);
              let dialog: BrowserDriver.BrowserDialog | null = null;
              const ui = driver.ui({
                onDialog: (opened) => {
                  dialog = opened;
                },
              });
              const readback = yield* engine.act(
                ui,
                expr,
                verb,
                perform,
                timeout === undefined ? {} : { timeoutMs: timeout },
              );
              return { value: verb === "selectOption" ? readback : undefined, dialog };
            }),
          );
        },
      ]),
    ),
    "browser.locator.evaluate": (ctx: ExecContext, args: unknown) => {
      const input = args as Input<typeof BROWSER_LOCATOR_INPUTS.evaluate>;
      const [code, options] = input.args;
      return withDriver(ctx, (driver) =>
        Effect.gen(function* () {
          const expr = yield* locator(ctx, driver, input.expr);
          const evaluated = yield* driver.evaluateLocator(
            expr,
            code,
            options?.timeout === undefined ? {} : { timeoutMs: options.timeout },
          );
          return { value: evaluated.value, dialog: evaluated.dialog };
        }),
      );
    },
  };

  const readRuns = Object.fromEntries(
    entries(LOCATOR_READ_INPUTS).map((verb: ReadVerb) => [
      `browser.locator.${verb}`,
      (ctx: ExecContext, args: unknown) => {
        const input = args as Input<(typeof LOCATOR_READ_INPUTS)[typeof verb]>;
        return withDriver(ctx, (driver) =>
          Effect.gen(function* () {
            const expr = yield* locator(ctx, driver, input.expr);
            if (verb !== "screenshot") return yield* engine.read(driver.ui(), expr, verb);
            const options = (input.args as ReadonlyArray<unknown>)[0] as
              | Input<typeof LOCATOR_READ_INPUTS.screenshot>["args"][0]
              | undefined;
            return yield* engine.screenshot(
              driver.ui({
                ...(options?.type === undefined ? {} : { format: options.type }),
                ...(options?.quality === undefined ? {} : { quality: options.quality }),
              }),
              expr,
            );
          }),
        );
      },
    ]),
  ) satisfies OpRuns;

  const expectRuns = Object.fromEntries(
    entries(EXPECT_INPUTS).map((matcher) => [
      `browser.expect.${matcher}`,
      (ctx: ExecContext, args: unknown) => {
        const input = args as Input<(typeof EXPECT_INPUTS)[typeof matcher]>;
        return withDriver(ctx, (driver) =>
          Effect.gen(function* () {
            const expr = yield* locator(ctx, driver, input.expr);
            const { predicate, options } = predicateOf(matcher, input.args);
            yield* engine.expect(driver.ui(), expr, predicate, {
              ...waitOf(options),
              not: input.not,
            });
            return null;
          }),
        );
      },
    ]),
  ) satisfies OpRuns;

  type PageInput<K extends keyof typeof PAGE_INPUTS> = Input<(typeof PAGE_INPUTS)[K]>;
  type KeyboardInput<K extends keyof typeof KEYBOARD_INPUTS> = Input<(typeof KEYBOARD_INPUTS)[K]>;

  const navigation = (kind: "back" | "forward") => (ctx: ExecContext, args: unknown) => {
    const input = args as PageInput<"goBack">;
    const options = input.args[0];
    return onPage(ctx, input.root, (driver, tab) =>
      driver.navigate(
        tab,
        kind,
        options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil },
      ),
    );
  };

  const keyboard = (op: "press" | "down" | "up") => (ctx: ExecContext, args: unknown) => {
    const input = args as KeyboardInput<"press">;
    return onPage(ctx, input.root, (driver, tab) =>
      driver.keyboard(tab, op, input.args[0]).pipe(Effect.as(null)),
    );
  };

  const pageRuns = {
    "browser.page.goto": (ctx, args) => {
      const input = args as PageInput<"goto">;
      const [url, options] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.navigate(tab, "goto", {
          url,
          ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
        }),
      );
    },
    "browser.page.reload": (ctx, args) => {
      const input = args as PageInput<"reload">;
      const options = input.args[0];
      return onPage(ctx, input.root, (driver, tab) =>
        driver.navigate(tab, "reload", {
          ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
          ...(options?.ignoreCache === undefined ? {} : { ignoreCache: options.ignoreCache }),
        }),
      );
    },
    "browser.page.goBack": navigation("back"),
    "browser.page.goForward": navigation("forward"),
    "browser.page.close": (ctx, args) => {
      const input = args as PageInput<"close">;
      // Closing the last tab shuts down the browser, and an already-closed tab is also a no-op.
      return onPage(ctx, input.root, (driver, tab) =>
        driver.closeTab(tab).pipe(
          Effect.catchIf(
            (error) => error.reason === "browser_closed" || error.reason === "tab_not_found",
            () => Effect.void,
          ),
          Effect.as(null),
        ),
      ).pipe(
        Effect.catchIf(
          (error) => error.reason === "tab_not_found",
          () => Effect.succeed(null),
        ),
      );
    },
    "browser.page.setDialogPolicy": (ctx, args) => {
      const input = args as PageInput<"setDialogPolicy">;
      const [policy] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.dialogPolicy(tab, policy.accept, policy.promptText).pipe(Effect.as(null)),
      );
    },
    "browser.page.expectDialog": (ctx, args) => {
      const input = args as PageInput<"expectDialog">;
      const [policy] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.expectDialog(tab, policy).pipe(Effect.as(null)),
      );
    },
    "browser.page.dialogs": (ctx, args) =>
      onPage(ctx, (args as PageInput<"dialogs">).root, (driver, tab) => driver.dialogs(tab), {
        lane: false,
      }),
    "browser.page.downloads": (ctx, args) =>
      onPage(ctx, (args as PageInput<"downloads">).root, (driver, tab) => driver.downloads(tab), {
        lane: false,
      }),
    "browser.page.waitForDownload": (ctx, args) => {
      const input = args as PageInput<"waitForDownload">;
      const options = input.args[0];
      return onPage(
        ctx,
        input.root,
        (driver, tab) => lanes.withLane(ctx, "waits", driver.waitForDownload(tab, options ?? {})),
        { lane: false },
      );
    },
    "browser.page.waitForURL": (ctx, args) => {
      const input = args as PageInput<"waitForURL">;
      const [pattern, options] = input.args;
      return onPage(
        ctx,
        input.root,
        (driver, tab) =>
          lanes.withLane(ctx, "waits", driver.waitForURL(tab, pattern, options ?? {})),
        { lane: false },
      );
    },
    "browser.page.waitForLoadState": (ctx, args) => {
      const input = args as PageInput<"waitForLoadState">;
      const [state, options] = input.args;
      return onPage(
        ctx,
        input.root,
        (driver, tab) =>
          lanes.withLane(
            ctx,
            "waits",
            driver.waitForLoadState(tab, state ?? undefined, options ?? {}).pipe(Effect.as(null)),
          ),
        { lane: false },
      );
    },
    "browser.page.cookies": (ctx, args) => {
      const input = args as PageInput<"cookies">;
      return onPage(ctx, input.root, (driver, tab) => driver.cookies(tab, input.args[0] ?? {}), {
        lane: false,
      });
    },
    "browser.page.setCookie": (ctx, args) => {
      const input = args as PageInput<"setCookie">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.setCookie(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.deleteCookie": (ctx, args) => {
      const input = args as PageInput<"deleteCookie">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.deleteCookie(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.storage": (ctx, args) => {
      const input = args as PageInput<"storage">;
      return onPage(ctx, input.root, (driver, tab) => driver.storage(tab, input.args[0]), {
        lane: false,
      });
    },
    "browser.page.setStorage": (ctx, args) => {
      const input = args as PageInput<"setStorage">;
      const [kind, key, value] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.setStorage(tab, kind, key, value).pipe(Effect.as(null)),
      );
    },
    "browser.page.removeStorage": (ctx, args) => {
      const input = args as PageInput<"removeStorage">;
      const [kind, key] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.removeStorage(tab, kind, key).pipe(Effect.as(null)),
      );
    },
    "browser.page.clearStorage": (ctx, args) => {
      const input = args as PageInput<"clearStorage">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.clearStorage(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.console": (ctx, args) => {
      const input = args as PageInput<"console">;
      return onPage(ctx, input.root, (driver, tab) => driver.console(tab, input.args[0] ?? {}), {
        lane: false,
      });
    },
    "browser.page.network": (ctx, args) => {
      const input = args as PageInput<"network">;
      return onPage(ctx, input.root, (driver, tab) => driver.network(tab, input.args[0] ?? {}), {
        lane: false,
      });
    },
    "browser.page.setViewportSize": (ctx, args) => {
      const input = args as PageInput<"setViewportSize">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.setViewportSize(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.emulateMedia": (ctx, args) => {
      const input = args as PageInput<"emulateMedia">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.emulateMedia(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.blockUrls": (ctx, args) => {
      const input = args as PageInput<"blockUrls">;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.blockUrls(tab, input.args[0]).pipe(Effect.as(null)),
      );
    },
    "browser.page.url": (ctx, args) =>
      onPage(
        ctx,
        (args as PageInput<"url">).root,
        (driver, tab) => driver.tabMeta(tab).pipe(Effect.map((meta) => meta.url)),
        { lane: false },
      ),
    "browser.page.title": (ctx, args) =>
      onPage(
        ctx,
        (args as PageInput<"title">).root,
        (driver, tab) => driver.tabMeta(tab).pipe(Effect.map((meta) => meta.title)),
        { lane: false },
      ),
    "browser.page.screenshot": (ctx, args) => {
      const input = args as PageInput<"screenshot">;
      const options = input.args[0];
      return onPage(
        ctx,
        input.root,
        (driver, tab) =>
          driver.screenshot({
            tab,
            format: options?.type ?? "png",
            ...(options?.fullPage === undefined ? {} : { fullPage: options.fullPage }),
            ...(options?.quality === undefined ? {} : { quality: options.quality }),
          }),
        { lane: false },
      );
    },
    "browser.page.keyboard.press": keyboard("press"),
    "browser.page.keyboard.down": keyboard("down"),
    "browser.page.keyboard.up": keyboard("up"),
    "browser.page.keyboard.type": (ctx, args) => {
      const input = args as KeyboardInput<"type">;
      const [text, options] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.keyboard(tab, "type", text, options?.delay).pipe(Effect.as(null)),
      );
    },
  } satisfies OpRuns;

  const rootRuns = {
    "browser.newPage": (ctx, args) => {
      const [url, options] = (args as Input<typeof ROOT_INPUTS.newPage>).args;
      return withDriver(ctx, (driver) =>
        driver
          .openTab(
            url ?? undefined,
            options?.waitUntil === undefined ? undefined : { waitUntil: options.waitUntil },
          )
          .pipe(Effect.map((tab) => ({ tab }))),
      );
    },
    "browser.tabs": (ctx) => withDriver(ctx, (driver) => driver.tabs),
    "browser.info": (ctx) =>
      browserOf(ctx).pipe(
        Effect.map(({ target }) => ({
          target,
          note:
            target === "panel"
              ? BrowserUseService.PANEL_NOTE
              : target === "isolated"
                ? BrowserUseService.ISOLATED_NOTE
                : null,
        })),
      ),
  } satisfies OpRuns;

  type ObuInput<K extends keyof typeof OBU_INPUTS> = Input<(typeof OBU_INPUTS)[K]>;
  const obuArgs = (input: { readonly args: ReadonlyArray<unknown> }) =>
    (input.args[0] ?? {}) as Readonly<Record<string, unknown>>;

  /** obu's tools on the page's tab; writes take its lane as page actions do. */
  const obuRuns = {
    "browser.obu.see": (ctx, args) => {
      const input = args as ObuInput<"see">;
      return onPage(ctx, input.root, (driver, tab) => driver.obu.see(tab, obuArgs(input)), {
        lane: false,
      });
    },
    "browser.obu.state": (ctx, args) => {
      const input = args as ObuInput<"state">;
      return onPage(ctx, input.root, (driver, tab) => driver.obu.state(tab, obuArgs(input)), {
        lane: false,
      });
    },
    "browser.obu.vision": (ctx, args) => {
      const input = args as ObuInput<"vision">;
      return onPage(ctx, input.root, (driver, tab) => driver.obu.vision(tab, obuArgs(input)), {
        lane: false,
      });
    },
    "browser.obu.setState": (ctx, args) => {
      const input = args as ObuInput<"setState">;
      return onPage(ctx, input.root, (driver, tab) => driver.obu.setState(tab, obuArgs(input)));
    },
    "browser.obu.evaluate": (ctx, args) => {
      const input = args as ObuInput<"evaluate">;
      const [code, options] = input.args;
      return onPage(ctx, input.root, (driver, tab) =>
        driver.obu.evaluate(
          tab,
          code,
          options?.ref === undefined ? undefined : { ref: options.ref },
        ),
      );
    },
  } satisfies OpRuns;

  return {
    ...actionRuns,
    ...readRuns,
    ...expectRuns,
    ...pageRuns,
    ...rootRuns,
    ...obuRuns,
  } satisfies OpRuns;
});
