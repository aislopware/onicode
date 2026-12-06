import { OniError, oniError } from "@onicode/contracts";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import type { ScriptLocatorExpr, ScriptRootRef } from "@onicode/locator-engine/expression";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as McpSchema from "effect/ai/McpSchema";

import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { HubPolicy } from "../HubPolicy.ts";
import {
  CUA_HOST_READ_KEYS,
  checkRunSteps,
  type CuaAccess,
  desktopPlatformOf,
  CUA_FIXED_ARGS,
  findRefusedKey,
  withoutHints,
  withoutSharingIndicators,
} from "./cuaTable.ts";
import { CuaSessions } from "./CuaSessions.ts";
import {
  type AppRoot,
  asConflict,
  cuaError,
  DesktopDriver,
  keyCall,
  payloadOf,
} from "./DesktopDriver.ts";
import { DESKTOP_INPUTS, DESKTOP_TOOLS } from "./desktopSurface.ts";
import {
  actionWaitOf,
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_READ_INPUTS,
  predicateOf,
  waitOf,
} from "./uiShared.ts";
import * as UiRootPins from "./UiRootPins.ts";

const isOniError = Schema.is(OniError);

type Input<T extends { readonly Type: unknown }> = T["Type"];
type Args = Readonly<Record<string, unknown>>;

const keysOf = <T extends Record<string, unknown>>(table: T) =>
  Object.keys(table) as unknown as ReadonlyArray<Extract<keyof T, string>>;

const notAnApp = () =>
  oniError("invalid_arguments", "A desktop op needs computer.app(...).", { reason: "bad_locator" });

const unsupportedArgument = (message: string, hint?: string) =>
  oniError("invalid_arguments", message, {
    reason: "unsupported_argument",
    ...(hint === undefined ? {} : { hint }),
  });

// A reverse-DNS name is a bundle id; cua's launch_app takes it as `bundle_id`, not `name`.
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$/;

const isRecord = (value: unknown): value is Args =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `computer.*` runs (spec-ui §1.7, §4.6). Locator and `expect` runs drive the app scope
 * through `DesktopDriver` and the engine; writes that bypass the engine hold `desktop-focus`.
 */
export const makeRuns = Effect.gen(function* () {
  const engine = yield* LocatorEngine.LocatorEngine;
  const pins = yield* UiRootPins.UiRootPins;
  const lanes = yield* CodeModeLanes;
  const media = yield* CodeModeMedia;
  const policy = yield* HubPolicy;
  const cua = yield* CuaSessions;
  const drivers = yield* DesktopDriver;
  const platform = desktopPlatformOf(yield* HostProcess.Platform);

  const appOf = (ctx: ExecContext, root: ScriptRootRef): Effect.Effect<AppRoot, OniError> =>
    root.kind === "app"
      ? Effect.succeed({ ...root, threadId: ctx.threadId })
      : Effect.fail(notAnApp());

  const located = Effect.fn("desktopRuns.located")(function* (
    ctx: ExecContext,
    expr: ScriptLocatorExpr,
  ) {
    const root = yield* appOf(ctx, expr.root);
    const resolved = yield* UiRootPins.resolveLocator(ctx, expr, () =>
      Effect.fail(notAnApp()),
    ).pipe(Effect.provideService(UiRootPins.UiRootPins, pins));
    return { expr: resolved, driver: drivers.forApp(ctx, root) };
  });

  const focused = <A>(ctx: ExecContext, access: CuaAccess, effect: Effect.Effect<A, OniError>) =>
    access === "write" ? lanes.withLane(ctx, "desktop-focus", effect) : effect;

  /** One cua call; a tool-reported error maps by §4.4, refusals as `conflict`. */
  const callCua = Effect.fn("desktopRuns.callCua")(function* (
    ctx: ExecContext,
    access: CuaAccess,
    tool: string,
    args: Args,
  ) {
    const result = yield* cua.call({
      threadId: ctx.threadId,
      execId: ctx.execId,
      access,
      tool,
      args,
    });
    if (result.isError === true) return yield* asConflict(cuaError(tool, result));
    return result;
  });

  /** A tool's answer for the script: its JSON without cua's nudges, images as references. */
  const toolResult = Effect.fn("desktopRuns.toolResult")(function* (
    ctx: ExecContext,
    tool: string,
    result: McpSchema.CallToolResult,
  ) {
    const images = yield* Effect.forEach(
      result.content.flatMap((block) => (block.type === "image" ? [block] : [])),
      (block) => media.ingestBytes(ctx, block.data, block.mimeType),
    );
    const payload = payloadOf(result);
    const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    const body =
      Object.keys(payload).length > 0 || text.length === 0 ? payload : { text: text.join("\n") };
    const shaped = withoutHints(tool === "list_windows" ? withoutSharingIndicators(body) : body);
    return images.length === 0 ? shaped : { ...(isRecord(shaped) ? shaped : {}), images };
  });

  /** Host-file keys refused anywhere, `run_steps` steps checked, clipboard files confined. */
  const checkedToolArgs = Effect.fn("desktopRuns.checkedToolArgs")(function* (
    ctx: ExecContext,
    tool: string,
    args: Args,
  ) {
    const refusedKey = findRefusedKey(args);
    if (refusedKey === "session")
      return yield* unsupportedArgument(
        "session is not an argument in code mode: each thread has its own cua session.",
      );
    if (refusedKey !== undefined)
      return yield* unsupportedArgument(
        `${refusedKey} writes a host file, which code mode does not offer.`,
        "images come back as references; pass image(ref) to show one",
      );
    const fixed = CUA_FIXED_ARGS[tool] ?? {};
    for (const [key, value] of Object.entries(fixed))
      if (args[key] !== undefined && args[key] !== value)
        return yield* unsupportedArgument(
          `${tool} takes ${key}: ${String(value)} in code mode.`,
          "ask the user to grant permissions in Onicode's Settings → Devices → Computer",
        );
    if (tool === "run_steps") {
      const refusal = checkRunSteps(
        args as { readonly steps: ReadonlyArray<unknown> },
        DESKTOP_TOOLS,
      );
      if (refusal !== undefined) return yield* unsupportedArgument(refusal.message);
    }
    const confined: Record<string, unknown> = { ...args, ...fixed };
    for (const key of CUA_HOST_READ_KEYS[tool] ?? []) {
      const path = args[key];
      if (typeof path === "string") confined[key] = yield* policy.confineRead(ctx, path);
    }
    return confined;
  });

  const actionRuns = Object.fromEntries(
    keysOf(LOCATOR_ACTION_INPUTS).map((verb) => [
      `computer.locator.${verb}`,
      Effect.fn(`desktopRuns.${verb}`)(function* (ctx: ExecContext, args: unknown) {
        const input = args as Input<(typeof LOCATOR_ACTION_INPUTS)[typeof verb]>;
        const { expr, driver } = yield* located(ctx, input.expr);
        yield* engine.act(driver, expr, verb, input.args, actionWaitOf(input.args));
        return null;
      }),
    ]),
  ) satisfies OpRuns;

  const readRuns = Object.fromEntries(
    keysOf(LOCATOR_READ_INPUTS).map((verb) => [
      `computer.locator.${verb}`,
      Effect.fn(`desktopRuns.${verb}`)(function* (ctx: ExecContext, args: unknown) {
        const input = args as Input<(typeof LOCATOR_READ_INPUTS)[typeof verb]>;
        const { expr, driver } = yield* located(ctx, input.expr);
        return verb === "screenshot"
          ? yield* engine.screenshot(driver, expr)
          : yield* engine.read(driver, expr, verb);
      }),
    ]),
  ) satisfies OpRuns;

  const expectRuns = Object.fromEntries(
    keysOf(EXPECT_INPUTS).map((matcher) => [
      `computer.expect.${matcher}`,
      Effect.fn(`desktopRuns.${matcher}`)(function* (ctx: ExecContext, args: unknown) {
        const input = args as Input<(typeof EXPECT_INPUTS)[typeof matcher]>;
        const { expr, driver } = yield* located(ctx, input.expr);
        const { predicate, options } = predicateOf(matcher, input.args);
        yield* engine.expect(driver, expr, predicate, {
          ...waitOf(options),
          not: input.not,
        });
        return null;
      }),
    ]),
  ) satisfies OpRuns;

  const screenshot = Effect.fn("desktopRuns.screenshot")(function* (
    ctx: ExecContext,
    args: unknown,
  ) {
    const root = yield* appOf(ctx, (args as Input<typeof DESKTOP_INPUTS.appScreenshot>).root);
    return yield* drivers
      .forApp(ctx, root)
      .screenshot({ root })
      .pipe(Effect.catchTags({ Refusal: (refusal) => Effect.fail(asConflict(refusal)) }));
  });

  const appRuns = {
    "computer.app.launch": Effect.fn("desktopRuns.launch")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const root = yield* appOf(ctx, (args as Input<typeof DESKTOP_INPUTS.launch>).root);
      const target = BUNDLE_ID.test(root.app) ? { bundle_id: root.app } : { name: root.app };
      yield* focused(ctx, "write", callCua(ctx, "write", "launch_app", target));
      return null;
    }),
    "computer.app.isRunning": Effect.fn("desktopRuns.isRunning")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const root = yield* appOf(ctx, (args as Input<typeof DESKTOP_INPUTS.isRunning>).root);
      const apps = payloadOf(yield* callCua(ctx, "read", "list_apps", {}))["apps"];
      const wanted = root.app.toLowerCase();
      return (Array.isArray(apps) ? apps : []).some(
        (app) =>
          isRecord(app) &&
          app["running"] === true &&
          (String(app["name"] ?? "").toLowerCase() === wanted ||
            String(app["bundle_id"] ?? "").toLowerCase() === wanted),
      );
    }),
    "computer.app.press": Effect.fn("desktopRuns.press")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const input = args as Input<typeof DESKTOP_INPUTS.press>;
      const root = yield* appOf(ctx, input.root);
      const key = keyCall(platform, input.args[0]);
      if (isOniError(key)) return yield* key;
      yield* focused(
        ctx,
        "write",
        Effect.gen(function* () {
          const window = yield* drivers.mainWindow(ctx, root);
          yield* callCua(ctx, "write", key.tool, {
            pid: window.pid,
            window_id: window.windowId,
            ...key.args,
            // Linux and Windows refuse the argument (EMBEDDING.md).
            ...(platform === "macos" ? { post_action_wait: "none" } : {}),
          });
        }),
      );
      return null;
    }),
    "computer.app.menu": Effect.fn("desktopRuns.menu")(function* (ctx: ExecContext, args: unknown) {
      const input = args as Input<typeof DESKTOP_INPUTS.menu>;
      const root = yield* appOf(ctx, input.root);
      yield* focused(
        ctx,
        "write",
        Effect.gen(function* () {
          const window = yield* drivers.mainWindow(ctx, root);
          yield* callCua(ctx, "write", "invoke_menu", {
            pid: window.pid,
            window_id: window.windowId,
            path: input.args[0],
          });
        }),
      );
      return null;
    }),
    "computer.app.screenshot": screenshot,
    "computer.window.title": Effect.fn("desktopRuns.title")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const root = yield* appOf(ctx, (args as Input<typeof DESKTOP_INPUTS.title>).root);
      return (yield* drivers.mainWindow(ctx, root)).title;
    }),
    "computer.window.screenshot": screenshot,
  } satisfies OpRuns;

  const toolRuns = Object.fromEntries(
    DESKTOP_TOOLS.map((tool) => [
      `computer.tools.${tool.name}`,
      Effect.fn("desktopRuns.tool")(function* (ctx: ExecContext, args: unknown) {
        const checked = yield* checkedToolArgs(ctx, tool.name, args as Args);
        const result = yield* focused(
          ctx,
          tool.access,
          callCua(ctx, tool.access, tool.name, checked),
        );
        return yield* toolResult(ctx, tool.name, result);
      }),
    ]),
  ) satisfies OpRuns;

  return {
    ...actionRuns,
    ...readRuns,
    ...expectRuns,
    ...appRuns,
    ...toolRuns,
  } satisfies OpRuns;
});
