import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DESKTOP_SURFACE } from "./desktopSurface.ts";
import { runSurfaceScript } from "./uiSurfaceTestkit.ts";

/** Runs a script against the preload's desktop section and returns each op it sent. */
const sent = (code: string, reply: (op: string) => unknown = () => null) =>
  runSurfaceScript(code, { surfaces: [DESKTOP_SURFACE], reply }).pipe(
    Effect.map(({ calls }) => calls),
  );

const SEVEN = [{ k: "role", role: "button", name: { s: "7" } }];

describe("desktop prelude", () => {
  it.effect("app scopes carry the app by value, narrowed by title, modal and menu bar", () =>
    Effect.gen(function* () {
      const calls = yield* sent(`
        const app = computer.app("Calculator");
        await app.getByRole("button", { name: "7" }).click();
        await app.window({ title: /Untitled/i }).getByRole("button", { name: "7" }).click();
        await computer.app("TextEdit", { title: "Doc" }).modal().getByText("Save").click();
        await app.menuBar().getByRole("button", { name: "7" }).click();
      `);
      assert.deepStrictEqual(
        calls.map((call) => (call.args as { readonly expr: { readonly root: unknown } }).expr.root),
        [
          { kind: "app", app: "Calculator" },
          { kind: "app", app: "Calculator", window: { re: "Untitled", flags: "i" } },
          { kind: "app", app: "TextEdit", window: { s: "Doc" }, modal: true },
          { kind: "app", app: "Calculator", menuBar: true },
        ],
      );
      assert.deepStrictEqual(calls[0], {
        op: "computer.locator.click",
        args: {
          expr: { surface: "desktop", root: { kind: "app", app: "Calculator" }, steps: SEVEN },
          args: [],
        },
      });
    }),
  );

  it.effect("app and window ops send their root; tools send their one argument object", () =>
    Effect.gen(function* () {
      const calls = yield* sent(`
        const app = computer.app("Calculator");
        await app.press("Meta+S");
        await app.menu(["View", "Basic"]);
        await app.window().title();
        await computer.tools.list_windows({ app: "Calculator", on_screen_only: true });
        await computer.tools.list_apps();
      `);
      const root = { kind: "app", app: "Calculator" };
      assert.deepStrictEqual(calls, [
        { op: "computer.app.press", args: { root, args: ["Meta+S"] } },
        { op: "computer.app.menu", args: { root, args: [["View", "Basic"]] } },
        { op: "computer.window.title", args: { root, args: [] } },
        { op: "computer.tools.list_windows", args: { app: "Calculator", on_screen_only: true } },
        { op: "computer.tools.list_apps", args: {} },
      ]);
    }),
  );

  it("names every op the prelude can send in the surface's ops", () => {
    const ops = new Set(DESKTOP_SURFACE.ops.map((op) => op.op));
    for (const handle of DESKTOP_SURFACE.handles)
      for (const method of handle.methods)
        if (method.op !== undefined) assert.isTrue(ops.has(method.op), method.op);
  });
});
