// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers-in-effect, effecttsgo/prefer-schema-tagged-error -- a test harness around a real obu child, a browser and a fixture server.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { type OniError, oniError } from "@onicode/contracts";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import type { UiDriver } from "@onicode/locator-engine/driver";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import {
  type AriaRole,
  type LocatorExpr,
  NotToggled,
  Observation,
  Refusal,
  type RootRef,
  type Step,
  type StepsExpr,
  type TextMatch,
} from "@onicode/locator-engine/expression";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { chromium } from "playwright-core";

/** The pinned `obu` binary; set only by `nightly-quality.yml`, which downloads it. */
// Not `ONICODE_`-prefixed: the test setup strips those (`providerEnv.ts`).
export const NIGHTLY_OBU_BIN_ENV = "NIGHTLY_OBU_BIN";

const STOP_GRACE_MS = 10_000;

interface WireError {
  readonly code: number;
  readonly message: string;
  readonly data?: ObuErrorData;
}

interface ObuErrorData {
  readonly code?: string;
  readonly dispatched?: string;
  readonly detail?: string;
  readonly by?: string;
}

class ObuDataCallError extends Data.TaggedError("ObuDataCallError")<{
  readonly method: string;
  readonly message: string;
  readonly data: ObuErrorData;
}> {}

export interface ObuDataClient {
  readonly call: (method: string, params: unknown) => Effect.Effect<unknown, ObuDataCallError>;
}

type Settle = (
  outcome: { readonly result: unknown } | { readonly error: ObuDataCallError },
) => void;

/**
 * `obu data` over stdio (spec-ui §2.2): NDJSON JSON-RPC 2.0, attached to the browser serving CDP
 * on `cdpPort`. Closing stdin ends the session; the child is killed if it outlives the grace.
 */
const spawnObuData = (options: {
  readonly bin: string;
  readonly cdpPort: number;
  readonly home: string;
}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        options.bin,
        ["data", "--host", "127.0.0.1", "--port", String(options.cdpPort)],
        {
          env: {
            ...process.env,
            OBU_HOME: options.home,
            OBU_SESSION: "oni-nightly",
            OBU_LANE: "real",
            OBU_NO_ACTIVATE: "1",
            OBU_NO_UPDATE_CHECK: "1",
          },
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const pending = new Map<number, { readonly method: string; readonly settle: Settle }>();
      let nextId = 1;
      let closed: string | undefined;
      const failAll = (message: string) => {
        closed = message;
        for (const [id, entry] of pending) {
          pending.delete(id);
          entry.settle({
            error: new ObuDataCallError({
              method: entry.method,
              message,
              data: { code: "BROWSER_CLOSED" },
            }),
          });
        }
      };
      child.on("exit", (code, signal) => failAll(`obu data exited (${signal ?? code})`));
      child.on("error", (error) => failAll(`obu data did not start: ${error.message}`));
      // A write racing the child's exit fails with EPIPE; `exit` already failed the call.
      child.stdin.on("error", () => undefined);
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
        let frame: { readonly id?: unknown; readonly result?: unknown; readonly error?: WireError };
        try {
          frame = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof frame.id !== "number") return;
        const entry = pending.get(frame.id);
        if (entry === undefined) return;
        pending.delete(frame.id);
        entry.settle(
          frame.error === undefined
            ? { result: frame.result }
            : {
                error: new ObuDataCallError({
                  method: entry.method,
                  message: frame.error.message,
                  data: frame.error.data ?? {},
                }),
              },
        );
      });
      const send = (frame: unknown) => child.stdin.write(`${JSON.stringify(frame)}\n`);
      const client: ObuDataClient = {
        call: (method, params) =>
          Effect.callback<unknown, ObuDataCallError>((resume) => {
            if (closed !== undefined) {
              resume(Effect.fail(new ObuDataCallError({ method, message: closed, data: {} })));
              return;
            }
            const id = nextId++;
            pending.set(id, {
              method,
              settle: (outcome) =>
                resume(
                  "result" in outcome ? Effect.succeed(outcome.result) : Effect.fail(outcome.error),
                ),
            });
            send({ jsonrpc: "2.0", id, method, params });
            return Effect.sync(() => {
              if (pending.delete(id))
                send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
            });
          }),
      };
      return { child, client };
    }),
    ({ child }) =>
      Effect.callback<void>((resume) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resume(Effect.void);
          return;
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(timer);
          resume(Effect.void);
        });
        child.stdin.end();
      }),
  ).pipe(Effect.map(({ client }) => client));

const temporaryDirectory = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );

/** Headless Chromium serving CDP on a port it picks; `DevToolsActivePort` names it. */
const launchChromium = (profile: string) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      chromium.launchPersistentContext(profile, {
        headless: true,
        args: ["--remote-debugging-port=0"],
      }),
    ),
    (context) => Effect.promise(() => context.close()),
  ).pipe(
    Effect.map(() => {
      const [port] = NodeFS.readFileSync(
        NodePath.join(profile, "DevToolsActivePort"),
        "utf8",
      ).split("\n");
      return Number(port);
    }),
  );

const serveFixture = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const html = NodeFS.readFileSync(
      new URL("./fixtures/actionability-shop.html", import.meta.url),
      "utf8",
    );
    const server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
    });
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
).pipe(
  Effect.map(
    (server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/shop.html`,
  ),
);

// The engine's port over the client, as `BrowserDriver` builds it, without lanes or media.

const REFUSAL_CODES: ReadonlySet<string> = new Set<Refusal["code"]>([
  "NODE_STALE",
  "COVERED",
  "MOVING",
  "DISABLED",
  "NOT_EDITABLE",
  "OUTSIDE_VIEWPORT",
]);
const isRefusalCode = (code: string | undefined): code is Refusal["code"] =>
  code !== undefined && REFUSAL_CODES.has(code);

const upstream = (error: ObuDataCallError): OniError =>
  oniError("upstream_error", `obu data ${error.method}: ${error.message}`, { data: error.data });

const refusalOr = (error: ObuDataCallError): Refusal | OniError =>
  isRefusalCode(error.data.code) && error.data.dispatched === "no"
    ? new Refusal({
        code: error.data.code,
        dispatched: "no",
        ...((error.data.by ?? error.data.detail) === undefined
          ? {}
          : { detail: error.data.by ?? error.data.detail }),
      })
    : upstream(error);

const performError = (error: ObuDataCallError): Refusal | NotToggled | OniError =>
  error.data.code === "NOT_TOGGLED" ? new NotToggled({ dispatched: "unknown" }) : refusalOr(error);

const stepsOnly = (expr: LocatorExpr | StepsExpr): StepsExpr => ({
  steps: expr.steps.map((step): Step<StepsExpr> => {
    switch (step.k) {
      case "filter": {
        const { has, hasNot, ...rest } = step;
        return {
          ...rest,
          ...(has === undefined ? {} : { has: stepsOnly(has) }),
          ...(hasNot === undefined ? {} : { hasNot: stepsOnly(hasNot) }),
        };
      }
      case "or":
      case "and":
        return { k: step.k, other: stepsOnly(step.other) };
      default:
        return step;
    }
  }),
});

const decodeObservation = Schema.decodeUnknownEffect(Observation);
const ReadResult = Schema.Struct({ value: Schema.Unknown });
const decodeRead = Schema.decodeUnknownEffect(ReadResult);

const badResult = (method: string) => () =>
  oniError("upstream_error", `obu data answered ${method} with an unexpected result.`);

const obuDataDriver = (client: ObuDataClient): UiDriver => ({
  observe: (expr, options) =>
    client
      .call("observe", {
        expr: stepsOnly(expr),
        ...(options.sinceRev === undefined ? {} : { sinceRev: options.sinceRev }),
        waitMs: options.waitMs,
        ...(options.nearest === undefined ? {} : { nearest: options.nearest }),
      })
      .pipe(
        Effect.mapError(upstream),
        Effect.flatMap((result) =>
          decodeObservation(result).pipe(Effect.mapError(badResult("observe"))),
        ),
      ),
  perform: (_expr, h, action, args) =>
    h === undefined
      ? Effect.fail(
          oniError("invalid_arguments", `${action} needs a matched element.`, {
            reason: "unsupported_action",
          }),
        )
      : client
          .call("perform", { h, action, args: args ?? {} })
          .pipe(Effect.mapError(performError), Effect.as({})),
  read: (h, what) =>
    client.call("read", { h, what }).pipe(
      Effect.mapError(refusalOr),
      Effect.flatMap((result) => decodeRead(result).pipe(Effect.mapError(badResult("read")))),
      Effect.map((result) => result.value),
    ),
  screenshot: () => Effect.die(new Error("the actionability scenarios take no screenshot")),
  withSurfaceLane: (_root, effect) => effect,
  withWaitsLane: (effect) => effect,
});

const goto = (client: ObuDataClient, url: string) =>
  client.call("navigate", { kind: "goto", url, waitUntil: "load" }).pipe(Effect.orDie);

const evaluateInPage = (client: ObuDataClient, js: string) =>
  client.call("obu.call", { tool: "act", args: { action: "eval", js, format: "json" } }).pipe(
    Effect.orDie,
    Effect.flatMap((result) =>
      typeof result === "object" &&
      result !== null &&
      "isError" in result &&
      result.isError === true
        ? Effect.die(new Error(`obu could not evaluate ${js}: ${JSON.stringify(result)}`))
        : Effect.void,
    ),
  );

// r5's 19 actionability scenarios over the shop fixture. Each asserts its outcome class only:
// "ok", or the `reason` it fails with. Timing is never asserted; the timeouts only bound a wait.

const ROOT: RootRef = { kind: "page", threadId: "nightly", tab: "active" };
const page = (...steps: ReadonlyArray<Step<LocatorExpr>>): LocatorExpr => ({
  surface: "browser",
  root: ROOT,
  steps,
});
const role = (
  name: AriaRole,
  options: { readonly name?: TextMatch; readonly exact?: boolean } = {},
): Step<LocatorExpr> => ({ k: "role", role: name, ...options });
const s = (value: string): TextMatch => ({ s: value });
const text = (value: string): Step<LocatorExpr> => ({ k: "text", m: s(value) });
const label = (value: string): Step<LocatorExpr> => ({ k: "label", m: s(value) });
const editorStatus = page(role("region", { name: s("Editor") }), role("status"));

type Setup = "arm" | "reload-and-arm";

interface Scenario {
  readonly name: string;
  readonly setup?: Setup;
  readonly expected: string;
  readonly run: (driver: UiDriver) => Effect.Effect<unknown, OniError>;
}

const engine = LocatorEngine.make;

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    name: "fill Search products",
    expected: "ok",
    run: (driver) => engine.act(driver, page(label("Search products")), "fill", { value: "phone" }),
  },
  {
    name: "expect searchbox toHaveValue phone",
    expected: "ok",
    run: (driver) =>
      engine.expect(driver, page(role("searchbox")), { kind: "toHaveValue", m: s("phone") }),
  },
  {
    name: "click Search",
    expected: "ok",
    run: (driver) =>
      engine.act(driver, page(role("button", { name: s("Search"), exact: true })), "click", {}),
  },
  {
    name: "expect listitem toHaveCount 3 (they arrive at 900 ms)",
    expected: "ok",
    run: (driver) => engine.expect(driver, page(role("listitem")), { kind: "toHaveCount", n: 3 }),
  },
  {
    name: "expect text Loading… toBeHidden",
    expected: "ok",
    run: (driver) => engine.expect(driver, page(text("Loading…")), { kind: "toBeHidden" }),
  },
  {
    name: "click Add to cart (4 matches, strict)",
    expected: "LOCATOR_AMBIGUOUS",
    run: (driver) =>
      engine.act(driver, page(role("button", { name: s("Add to cart") })), "click", {}),
  },
  {
    name: "click listitem with phone case >> button",
    expected: "ok",
    run: (driver) =>
      engine.act(
        driver,
        page(role("listitem"), { k: "filter", hasText: s("phone case") }, role("button")),
        "click",
        {},
      ),
  },
  {
    name: "expect Editor status toHaveText Added phone case",
    expected: "ok",
    run: (driver) =>
      engine.expect(driver, editorStatus, { kind: "toHaveText", m: s("Added phone case") }),
  },
  {
    name: "check Subscribe",
    expected: "ok",
    run: (driver) => engine.act(driver, page(label("Subscribe")), "check", {}),
  },
  {
    name: "expect checkbox toBeChecked",
    expected: "ok",
    run: (driver) => engine.expect(driver, page(role("checkbox")), { kind: "toBeChecked" }),
  },
  {
    name: "click Submit order (disabled for 700 ms)",
    setup: "arm",
    expected: "ok",
    run: (driver) =>
      engine.act(driver, page(role("button", { name: s("Submit order") })), "click", {}),
  },
  {
    name: "click Pay now (covered by an overlay for 600 ms)",
    setup: "arm",
    expected: "ok",
    run: (driver) => engine.act(driver, page(role("button", { name: s("Pay now") })), "click", {}),
  },
  {
    name: "click the moving target (animating for 600 ms)",
    setup: "reload-and-arm",
    expected: "ok",
    run: (driver) => engine.act(driver, page({ k: "testId", m: s("mover") }), "click", {}),
  },
  {
    name: "expect Editor status toHaveText Moved and clicked",
    expected: "ok",
    run: (driver) =>
      engine.expect(driver, editorStatus, { kind: "toHaveText", m: s("Moved and clicked") }),
  },
  {
    name: "click Save exactly, then Saved shows (after 700 ms)",
    expected: "ok",
    run: (driver) =>
      engine
        .act(driver, page(role("button", { name: s("Save"), exact: true })), "click", {})
        .pipe(Effect.andThen(engine.expect(driver, page(text("Saved")), { kind: "toBeVisible" }))),
  },
  {
    name: "expect.not Saved toBeVisible fails (500 ms)",
    expected: "ASSERTION_FAILED",
    run: (driver) =>
      engine.expect(
        driver,
        page(text("Saved")),
        { kind: "toBeVisible" },
        { not: true, timeoutMs: 500 },
      ),
  },
  {
    name: "expect.not Nope toBeVisible passes at once",
    expected: "ok",
    run: (driver) =>
      engine.expect(driver, page(text("Nope")), { kind: "toBeVisible" }, { not: true }),
  },
  {
    name: "click a missing button (300 ms)",
    expected: "LOCATOR_NOT_FOUND",
    run: (driver) =>
      engine.act(
        driver,
        page(role("button", { name: s("Nope") })),
        "click",
        {},
        { timeoutMs: 300 },
      ),
  },
  {
    name: "expect toHaveText on 2 matches (strict)",
    expected: "LOCATOR_AMBIGUOUS",
    run: (driver) =>
      engine.expect(driver, page(role("button", { name: s("Save") })), {
        kind: "toHaveText",
        m: s("Save"),
      }),
  },
];

export interface ScenarioOutcome {
  readonly name: string;
  readonly expected: string;
  readonly outcome: string;
}

/**
 * Starts a fixture server, a headless Chromium and `obu data` attached to it, loads the matcher,
 * then runs every scenario in order on one tab. Needs a scope; everything stops with it.
 */
export const runActionabilityScenarios = Effect.fn("ObuDataActionability.run")(function* (
  bin: string,
) {
  const url = yield* serveFixture;
  const profile = yield* temporaryDirectory("oni-obu-chromium-");
  const home = yield* temporaryDirectory("oni-obu-home-");
  const cdpPort = yield* launchChromium(profile);
  const client = yield* spawnObuData({ bin, cdpPort, home });
  const hello = yield* client.call("hello", { protocol: 1 }).pipe(Effect.orDie);
  const protocol =
    typeof hello === "object" && hello !== null && "protocol" in hello ? hello.protocol : undefined;
  if (protocol !== 1)
    return yield* Effect.die(new Error(`obu data speaks protocol ${String(protocol)}, not 1`));
  yield* client
    .call("matcher.load", { source: locatorBundle.source, sha256: locatorBundle.sha256 })
    .pipe(Effect.orDie);
  const driver = obuDataDriver(client);
  yield* goto(client, url);
  const outcomes: Array<ScenarioOutcome> = [];
  for (const scenario of SCENARIOS) {
    if (scenario.setup === "reload-and-arm") yield* goto(client, url);
    if (scenario.setup !== undefined) yield* evaluateInPage(client, "arm()");
    const outcome = yield* scenario.run(driver).pipe(
      Effect.as("ok"),
      Effect.catch((error) => Effect.succeed(error.reason ?? error.code)),
    );
    outcomes.push({ name: scenario.name, expected: scenario.expected, outcome });
  }
  return outcomes;
});
