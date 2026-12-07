import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import { BROWSER_SURFACE } from "./browserSurface.ts";
import { runSurfaceScript } from "./uiSurfaceTestkit.ts";

const runScript = (code: string, reply: (op: string, args: unknown) => unknown) =>
  runSurfaceScript(code, { surfaces: [BROWSER_SURFACE], reply });

describe("browser prelude", () => {
  it.effect("expect.poll re-runs its function at 100, 250, 500, 1000 ms, then every second", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const started = yield* Deferred.make<void>();
      const at: Array<number> = [];
      const fiber = yield* runScript(
        `
          const p = browser.page();
          await expect.poll(() => p.title(), { timeout: 10000 }).toBe("done");
          return "ok";
        `,
        () => {
          at.push(clock.currentTimeMillisUnsafe());
          Deferred.doneUnsafe(started, Effect.void);
          return at.length >= 6 ? "done" : "loading";
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual((yield* Fiber.join(fiber)).value, "ok");
      const t0 = at[0] ?? 0;
      assert.deepEqual(
        at.map((time) => time - t0),
        [0, 100, 350, 850, 1850, 2850],
      );
    }),
  );

  it.effect("all() returns one nth locator per match, through a contentFrame() too", () =>
    Effect.gen(function* () {
      const read: Array<unknown> = [];
      const result = yield* runScript(
        `
          const rows = await browser.page().locator("iframe").contentFrame().locator("tr").all();
          const texts = [];
          for (const row of rows) texts.push(await row.textContent());
          return texts;
        `,
        (op, args) => {
          if (op === "browser.locator.all") return { count: 3 };
          read.push((args as { readonly expr: { readonly steps: unknown } }).expr.steps);
          return `row ${read.length}`;
        },
      );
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
    }),
  );

  it.effect(
    "page.obu sends its page's root, and browser.obu a root of its own on the active tab",
    () =>
      Effect.gen(function* () {
        const { calls } = yield* runScript(
          `
            await browser.page("tab-9").obu.see();
            await browser.obu.evaluate("1");
          `,
          () => null,
        );
        assert.deepEqual(
          calls.map((call) => call.op),
          ["browser.obu.see", "browser.obu.evaluate"],
        );
        const [tabRoot, activeRoot] = calls.map(
          (call) => (call.args as { readonly root: Record<string, unknown> }).root,
        );
        assert.deepInclude(tabRoot, { kind: "page", tab: "tab-9" });
        assert.strictEqual(activeRoot?.kind, "page");
        assert.notProperty(activeRoot, "tab");
        assert.notStrictEqual(activeRoot?.pin, tabRoot?.pin);
      }),
  );

  it.effect("page.evaluate sends a function as (fn)(arg) and a string as is to obu.evaluate", () =>
    Effect.gen(function* () {
      const { value, calls } = yield* runScript(
        `
          const p = browser.page("tab-9");
          return [
            await p.evaluate((sel) => document.querySelectorAll(sel).length, "a[href]"),
            await p.evaluate(() => document.title),
            await p.evaluate("document.title"),
          ];
        `,
        (_op, args) => (args as { readonly args: ReadonlyArray<string> }).args[0],
      );
      assert.deepEqual(value, [
        '((sel) => document.querySelectorAll(sel).length)("a[href]")',
        "(() => document.title)()",
        "document.title",
      ]);
      const roots = calls.map((call) => (call.args as { readonly root: object }).root);
      assert.deepEqual(new Set(calls.map((call) => call.op)), new Set(["browser.obu.evaluate"]));
      assert.deepEqual(roots, [roots[0], roots[0], roots[0]]);
      assert.deepInclude(roots[0], { kind: "page", tab: "tab-9" });
    }),
  );

  it.effect("lastDialog() is the page's last reported dialog; only action results drop it", () =>
    Effect.gen(function* () {
      const result = yield* runScript(
        `
          const p = browser.page();
          const q = browser.page();
          const before = p.lastDialog();
          const clicked = await p.getByRole("button", { name: "Delete" }).click();
          const afterClick = p.lastDialog();
          const went = await q.goto("https://example.test/");
          const evaluated = await p.evaluate(() => 1);
          return { before, clicked, afterClick, went, evaluated, p: p.lastDialog(), q: q.lastDialog() };
        `,
        (op, args) =>
          op === "browser.locator.click"
            ? { value: undefined, dialog: { type: "confirm", message: "Sure?" } }
            : op === "browser.obu.evaluate"
              ? { dialog: { open: true }, count: 2 }
              : {
                  url: (args as { readonly args: ReadonlyArray<string> }).args[0],
                  title: "T",
                  dialog: { type: "alert", message: "Hello" },
                },
      );
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), {
        before: null,
        afterClick: { type: "confirm", message: "Sure?" },
        went: { url: "https://example.test/", title: "T" },
        evaluated: { dialog: { open: true }, count: 2 },
        p: { type: "confirm", message: "Sure?" },
        q: { type: "alert", message: "Hello" },
      });
    }),
  );

  it("names every op the prelude can send in the surface's ops", () => {
    const ops = new Set(BROWSER_SURFACE.ops.map((op) => op.op));
    for (const handle of BROWSER_SURFACE.handles)
      for (const method of handle.methods)
        if (method.op !== undefined) assert.isTrue(ops.has(method.op), method.op);
  });
});
