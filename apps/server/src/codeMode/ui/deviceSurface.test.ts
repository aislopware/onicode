import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import { testExecContext } from "../codeModeTestkit.ts";
import * as CodeModeVmRunner from "../CodeModeVmRunner.ts";
import type { GateMessage } from "../CodeModeVmRunner.ts";
import { DEVICE_SURFACE } from "./deviceSurface.ts";

const layer = CodeModeVmRunner.layerInProcessWith(DEVICE_SURFACE.ops.map((op) => op.op)).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-device-prelude" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

/** Runs a script in the VM and returns each op it sent, answering `reply(op)`. */
const sent = (code: string, reply: (op: string) => unknown = () => null) =>
  Effect.gen(function* () {
    const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
    const calls: Array<Pick<GateMessage, "op" | "args">> = [];
    const ctx = testExecContext(code);
    yield* Effect.scoped(
      runner.run({
        execId: ctx.execId,
        source: ctx.manifest.source,
        limits: { ...CodeModeVmRunner.CODE_MODE_VM_LIMITS, endAt: Number.MAX_SAFE_INTEGER },
        gate: (message) =>
          Effect.sync(() => {
            calls.push({ op: message.op, args: message.args });
            return { _tag: "Json", value: reply(message.op) } as const;
          }),
      }),
    );
    return calls;
  }).pipe(Effect.provide(layer));

const SAVE = [{ k: "role", role: "button", name: { s: "Save" } }];

describe("device prelude", () => {
  it.effect("a screen's locators carry one pinned root, with its on picks", () =>
    Effect.gen(function* () {
      const calls = yield* sent(`
        const s = device.screen();
        await s.getByRole("button", { name: "Save" }).click();
        await expect(s.getByRole("button", { name: "Save" })).not.toBeVisible({ timeout: 0 });
        await device.screen({ deviceId: "U2", hostId: "mac" }).getByRole("button", { name: "Save" }).fill("x");
      `);
      const [click, , fill] = calls.map(
        (call) => call.args as { readonly expr: { readonly root: Record<string, unknown> } },
      );
      assert.deepStrictEqual(
        calls.map((call) => call.op),
        ["device.locator.click", "device.expect.toBeVisible", "device.locator.fill"],
      );
      const root = click!.expr.root;
      assert.deepStrictEqual(calls[0]?.args, {
        expr: { surface: "device", root: { kind: "screen", pin: root.pin }, steps: SAVE },
        args: [],
      });
      assert.deepStrictEqual(calls[1]?.args, {
        expr: { surface: "device", root: { kind: "screen", pin: root.pin }, steps: SAVE },
        not: true,
        args: [{ timeout: 0 }],
      });
      const other = fill!.expr.root;
      assert.notStrictEqual(other.pin, root.pin);
      assert.deepStrictEqual(
        { ...other, pin: 0 },
        {
          kind: "screen",
          pin: 0,
          deviceId: "U2",
          hostId: "mac",
        },
      );
    }),
  );

  it.effect("root and command ops send their arguments as given; all() builds nth locators", () =>
    Effect.gen(function* () {
      const calls = yield* sent(
        `
        await device.launch("com.onicode.dev");
        await device.command.deepLink({ url: "onicode-dev://settings" }, { deviceId: "U1" });
        await device.command.home();
        const rows = await device.screen().getByRole("button", { name: "Save" }).all();
        await rows[1].click();
      `,
        (op) => (op === "device.locator.all" ? { count: 2 } : null),
      );
      assert.deepStrictEqual(calls.slice(0, 3), [
        { op: "device.launch", args: { args: ["com.onicode.dev"] } },
        {
          op: "device.command.deepLink",
          args: { args: [{ url: "onicode-dev://settings" }, { deviceId: "U1" }] },
        },
        { op: "device.command.home", args: { args: [] } },
      ]);
      const last = calls.at(-1)!;
      assert.strictEqual(last.op, "device.locator.click");
      assert.deepStrictEqual(
        (last.args as { readonly expr: { readonly steps: unknown } }).expr.steps,
        [...SAVE, { k: "nth", n: 1 }],
      );
    }),
  );

  it("names every op the prelude can send in the surface's ops", () => {
    const ops = new Set(DEVICE_SURFACE.ops.map((op) => op.op));
    for (const handle of DEVICE_SURFACE.handles)
      for (const method of handle.methods)
        if (method.op !== undefined) assert.isTrue(ops.has(method.op), method.op);
  });
});
