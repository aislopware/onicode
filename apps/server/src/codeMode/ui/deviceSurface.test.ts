import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DEVICE_SURFACE } from "./deviceSurface.ts";
import { runSurfaceScript } from "./uiSurfaceTestkit.ts";

/** Runs a script against the preload's device section and returns each op it sent. */
const sent = (code: string, reply: (op: string) => unknown = () => null) =>
  runSurfaceScript(code, { surfaces: [DEVICE_SURFACE], reply }).pipe(
    Effect.map(({ calls }) => calls),
  );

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

  it.effect(
    "sends detail, logs, install, screen.snapshot, uninstall and closeApp with expected args",
    () =>
      Effect.gen(function* () {
        const calls = yield* sent(`
        await device.detail();
        await device.logs({ lines: 100, filter: "crash" });
        await device.install("./app.ipa", { appId: "com.onicode.dev" });
        await device.command.uninstall({ app: "com.onicode.dev" });
        await device.command.closeApp({ app: "com.onicode.dev" });
        await device.screen({ deviceId: "U1" }).snapshot({ interactiveOnly: true });
      `);
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          [
            "device.detail",
            "device.logs",
            "device.install",
            "device.command.uninstall",
            "device.command.closeApp",
            "device.screen.snapshot",
          ],
        );
        assert.deepStrictEqual(calls[1]?.args, { args: [{ lines: 100, filter: "crash" }] });
        assert.deepStrictEqual(calls[2]?.args, {
          args: ["./app.ipa", { appId: "com.onicode.dev" }],
        });
        const snap = calls[5]?.args as {
          readonly root: Record<string, unknown>;
          readonly args: ReadonlyArray<unknown>;
        };
        assert.strictEqual(snap.root.kind, "screen");
        assert.strictEqual(snap.root.deviceId, "U1");
        assert.deepStrictEqual(snap.args, [{ interactiveOnly: true }]);
      }),
  );

  it.effect(
    "sends perf, network, audit, events, trace, artifacts and capabilities with expected args",
    () =>
      Effect.gen(function* () {
        const calls = yield* sent(`
        await device.command.perf({ area: "frames" });
        await device.command.perf({ area: "cpu", subject: "profile", action: "start", kind: "xctrace", template: "Time Profiler" });
        await device.command.network({ action: "dump", include: "headers" });
        await device.command.audit();
        await device.command.events(null, { deviceId: "U1" });
        await device.command.trace({ action: "start", path: "./s.trace" });
        await device.command.artifacts();
        await device.command.capabilities();
        await device.command.debugSymbols({ artifact: "./a.ips", dsym: "./App.dSYM" });
        await device.command.metroReload({ metroPort: 8081 });
        await device.iosDiag({ op: "fps", duration_secs: 5 });
      `);
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          [
            "device.command.perf",
            "device.command.perf",
            "device.command.network",
            "device.command.audit",
            "device.command.events",
            "device.command.trace",
            "device.command.artifacts",
            "device.command.capabilities",
            "device.command.debugSymbols",
            "device.command.metroReload",
            "device.iosDiag",
          ],
        );
        assert.deepStrictEqual(calls[0]?.args, { args: [{ area: "frames" }] });
        assert.deepStrictEqual(calls[1]?.args, {
          args: [
            {
              area: "cpu",
              subject: "profile",
              action: "start",
              kind: "xctrace",
              template: "Time Profiler",
            },
          ],
        });
        assert.deepStrictEqual(calls[4]?.args, { args: [null, { deviceId: "U1" }] });
      }),
  );
});
