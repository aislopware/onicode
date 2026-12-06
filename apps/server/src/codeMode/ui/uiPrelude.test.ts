import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../../config.ts";
import * as CodeModeBreakers from "../CodeModeBreakers.ts";
import * as CodeModeInterpreter from "../CodeModeInterpreter.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import * as CodeModeMedia from "../CodeModeMedia.ts";
import type { OpSpec } from "../CodeModeRegistry.ts";
import * as CodeModeSpills from "../CodeModeSpills.ts";
import {
  permissiveHubPolicyLayer,
  testExecContext,
  testRegistryLayer,
  testScope,
} from "../codeModeTestkit.ts";
import * as CodeModeVmRunner from "../CodeModeVmRunner.ts";
import * as CodeModeWorkers from "../CodeModeWorkers.ts";
import * as HubExecControl from "../HubExecControl.ts";
import { BROWSER_OPS } from "./browserSurface.ts";

/** A catalogued browser op with a stub run: the prelude and the gate are real. */
const browserOp = (op: string, run: OpSpec["run"]): OpSpec => {
  const meta = BROWSER_OPS.find((candidate) => candidate.op === op);
  if (meta === undefined) throw new Error(`no browser op ${op}`);
  return { ...meta, run };
};

const layerFor = (ops: ReadonlyArray<OpSpec>) => {
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-ui-prelude" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        testRegistryLayer(ops),
        permissiveHubPolicyLayer,
        CodeModeLanes.layer,
        CodeModeBreakers.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer)),
  );
  return Layer.mergeAll(
    CodeModeWorkers.layer.pipe(
      Layer.provideMerge(interpreter),
      Layer.provideMerge(CodeModeVmRunner.layerInProcessWith(ops.map((op) => op.op))),
    ),
    HubExecControl.layer,
  ).pipe(Layer.provideMerge(base));
};

const runScript = (code: string) =>
  Effect.gen(function* () {
    const workers = yield* CodeModeWorkers.CodeModeWorkers;
    const ctx = testExecContext(code, {
      scope: { ...testScope, capabilities: new Set(["code-mode", "browser-use"]) },
    });
    return yield* Effect.scoped(
      workers.exec({ ctx, source: ctx.manifest.source, hardEndAt: 10 * 60 * 60 * 1000 }),
    );
  });

describe("browser prelude", () => {
  it.effect("expect.poll re-runs its function at 100, 250, 500, 1000 ms, then every second", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const at: Array<number> = [];
      const ops = [
        browserOp("browser.page.title", () =>
          Effect.gen(function* () {
            at.push(yield* Clock.currentTimeMillis);
            yield* Deferred.succeed(started, undefined);
            return at.length >= 6 ? "done" : "loading";
          }),
        ),
      ];
      yield* Effect.gen(function* () {
        const fiber = yield* runScript(`
          const p = browser.page();
          await expect.poll(() => p.title(), { timeout: 10000 }).toBe("done");
          return "ok";
        `).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* Fiber.join(fiber)).value, "ok");
        const t0 = at[0] ?? 0;
        assert.deepEqual(
          at.map((time) => time - t0),
          [0, 100, 350, 850, 1850, 2850],
        );
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect("all() returns one nth locator per match, through a contentFrame() too", () =>
    Effect.gen(function* () {
      const read: Array<unknown> = [];
      const ops = [
        browserOp("browser.locator.all", () => Effect.succeed({ count: 3 })),
        browserOp("browser.locator.textContent", (_ctx, args) =>
          Effect.sync(() => {
            read.push((args as { readonly expr: { readonly steps: unknown } }).expr.steps);
            return `row ${read.length}`;
          }),
        ),
      ];
      yield* Effect.gen(function* () {
        const result = yield* runScript(`
          const rows = await browser.page().locator("iframe").contentFrame().locator("tr").all();
          const texts = [];
          for (const row of rows) texts.push(await row.textContent());
          return texts;
        `);
        assert.deepEqual(result.value, ["row 1", "row 2", "row 3"]);
        assert.deepEqual(
          read,
          [0, 1, 2].map((n) => [
            { k: "css", selector: "iframe" },
            { k: "frame" },
            { k: "css", selector: "tr" },
            { k: "nth", n },
          ]),
        );
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect(
    "page.obu sends its page's root, and browser.obu a root of its own on the active tab",
    () =>
      Effect.gen(function* () {
        const roots: Array<unknown> = [];
        const record: OpSpec["run"] = (_ctx, input) =>
          Effect.sync(() => {
            roots.push((input as { readonly root: unknown }).root);
            return null;
          });
        const ops = [
          browserOp("browser.obu.see", record),
          browserOp("browser.obu.evaluate", record),
        ];
        yield* Effect.gen(function* () {
          yield* runScript(`
          await browser.page("tab-9").obu.see();
          await browser.obu.evaluate("1");
        `);
          const [tabRoot, activeRoot] = roots as ReadonlyArray<Record<string, unknown>>;
          assert.deepInclude(tabRoot, { kind: "page", tab: "tab-9" });
          assert.strictEqual(activeRoot?.kind, "page");
          assert.notProperty(activeRoot, "tab");
          assert.notStrictEqual(activeRoot?.pin, tabRoot?.pin);
        }).pipe(Effect.provide(layerFor(ops)));
      }),
  );

  it.effect("a text match whose pattern does not compile fails its decode, before any run", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const record = (op: string) =>
        browserOp(op, () => Effect.sync(() => ran.push(op)).pipe(Effect.as(null)));
      const ops = [record("browser.expect.toHaveText"), record("browser.locator.selectOption")];
      yield* Effect.gen(function* () {
        const result = yield* runScript(`
          const p = browser.page();
          const reasons = [];
          for (const attempt of [
            () => expect(p.getByRole("status")).toHaveText({ re: "[", flags: "" }),
            () => p.getByRole("combobox").selectOption(["a", { re: "a", flags: "zz" }]),
          ]) {
            try { await attempt(); } catch (error) { reasons.push(error.reason); }
          }
          return reasons;
        `);
        assert.deepEqual(result.value, ["decode_failed", "decode_failed"]);
        assert.deepEqual(ran, []);
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect("lastDialog() is the page's last reported dialog, and op results drop it", () =>
    Effect.gen(function* () {
      const ops = [
        browserOp("browser.locator.click", () =>
          Effect.succeed({ value: undefined, dialog: { type: "confirm", message: "Sure?" } }),
        ),
        browserOp("browser.page.goto", (_ctx, args) =>
          Effect.succeed({
            url: (args as { readonly args: ReadonlyArray<string> }).args[0],
            title: "T",
            dialog: { type: "alert", message: "Hello" },
          }),
        ),
      ];
      yield* Effect.gen(function* () {
        const result = yield* runScript(`
          const p = browser.page();
          const q = browser.page();
          const before = p.lastDialog();
          const clicked = await p.getByRole("button", { name: "Delete" }).click();
          const afterClick = p.lastDialog();
          const went = await q.goto("https://example.test/");
          return { before, clicked, afterClick, went, p: p.lastDialog(), q: q.lastDialog() };
        `);
        assert.deepEqual(result.value, {
          before: null,
          afterClick: { type: "confirm", message: "Sure?" },
          went: { url: "https://example.test/", title: "T" },
          p: { type: "confirm", message: "Sure?" },
          q: { type: "alert", message: "Hello" },
        });
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );
});
