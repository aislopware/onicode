import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ExecId, OniError } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";
import { build, stateTypings } from "./CodeModeStateTransform.ts";
import * as CodeModeTypeCheck from "./CodeModeTypeCheck.ts";

const layer = CodeModeTypeCheck.layer.pipe(
  Layer.provideMerge(CodeModeDocs.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-typecheck" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const isOniError = Schema.is(OniError);

const check = (input: CodeModeTypeCheck.TypeCheckInput) =>
  CodeModeTypeCheck.CodeModeTypeCheck.use((typeCheck) => typeCheck.check(input)).pipe(
    Effect.flip,
    Effect.map((error): OniError | undefined => error),
    Effect.orElseSucceed(() => undefined),
  );

const diagnosticsOf = (error: OniError | undefined) =>
  (error?.data as { readonly diagnostics?: ReadonlyArray<{ readonly line: number }> } | undefined)
    ?.diagnostics ?? [];

describe("CodeModeTypeCheck", () => {
  it.effect("finds the pinned tsrs binary through its platform package", () =>
    Effect.gen(function* () {
      const binary = CodeModeTypeCheck.resolveTsrsBinary({
        override: undefined,
        platform: yield* HostProcess.Platform,
        arch: yield* HostProcess.Architecture,
      });
      assert.isDefined(binary);
      assert.match(binary ?? "", /@tsrs[\\/][^\\/]+[\\/]tsrs(\.exe)?$/);
    }),
  );

  it.live(
    "passes a clean script against the emitted typings and flags a wrong argument on the user's line",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const clean = yield* check({
          code: "const t = await oni.threads.read({ threadId: 'a' });\nconsole.log(t.thread);\nimage(await oni.images.bytes as never);\n1",
          extraDts: [],
        });
        assert.isUndefined(clean, clean?.message);
        const wrong = yield* check({
          code: "const a = 1;\nawait oni.threads.read({ threadId: 42 });",
          extraDts: [],
        });
        assert.strictEqual(wrong?.reason, "type_error");
        const diagnostics = diagnosticsOf(wrong);
        assert.strictEqual(diagnostics[0]?.line, 2);
        const copy = yield* CodeModeDocs.CodeModeDocs.use((docs) => docs.ensureTypeCheckCopy());
        const left = (yield* fs.readDirectory(copy.dir)).filter((entry) =>
          entry.startsWith("exec-"),
        );
        assert.deepEqual(left, []);
      }).pipe(Effect.provide(layer)),
  );

  it.live("writes declaration files only inside its own folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const copy = yield* CodeModeDocs.CodeModeDocs.use((docs) => docs.ensureTypeCheckCopy());
      yield* check({
        code: "1",
        extraDts: [{ path: "node_modules/../../escaped.d.ts", text: "export {};" }],
      });
      assert.isFalse(yield* fs.exists(`${copy.dir}/escaped.d.ts`));
    }).pipe(Effect.provide(layer)),
  );

  it.live("checks browser scripts against the surface typings", () =>
    Effect.gen(function* () {
      const clean = yield* check({
        code: [
          "const p = browser.page();",
          'await p.goto("http://localhost:3000");',
          'await p.getByRole("button", { name: "Save" }).click();',
          'await expect(p.getByText("Saved")).toBeVisible();',
          'await expect.poll(() => p.title()).toContain("Saved");',
          'for (const row of await p.locator("tr").all()) console.log(await row.textContent());',
          'await p.locator("iframe").first().contentFrame().locator("iframe").contentFrame().getByLabel("Card").fill("4242");',
          "p.lastDialog()?.message;",
        ].join("\n"),
        extraDts: [],
      });
      assert.isUndefined(clean, clean?.message);
      const wrong = yield* check({
        code: 'const p = browser.page();\nawait p.getByRole("buton").click();',
        extraDts: [],
      });
      assert.strictEqual(wrong?.reason, "type_error");
      assert.strictEqual(diagnosticsOf(wrong)[0]?.line, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.live("checks device scripts against the surface typings", () =>
    Effect.gen(function* () {
      const clean = yield* check({
        code: [
          'const { device: opened } = await device.open({ platform: "ios" });',
          'await device.launch("com.onicode.dev");',
          "const s = device.screen({ deviceId: opened.id });",
          'await s.getByRole("button", { name: "Save" }).click();',
          'await expect(s.getByText("Saved")).toBeVisible();',
          'await device.command.deepLink({ url: "onicode-dev://settings" });',
          'await device.command.rotate({ orientation: "landscape-left" });',
          "const shot = await s.screenshot();",
          "image(shot);",
          "await device.close({ shutdown: false });",
        ].join("\n"),
        extraDts: [],
      });
      assert.isUndefined(clean, clean?.message);
      const wrong = yield* check({
        code: 'await device.command.logs({ action: "start" });',
        extraDts: [],
      });
      assert.strictEqual(wrong?.reason, "type_error");
    }).pipe(Effect.provide(layer)),
  );

  it.live("checks desktop scripts against the surface typings", () =>
    Effect.gen(function* () {
      const clean = yield* check({
        code: [
          'const app = computer.app("Calculator");',
          "if (!(await app.isRunning())) await app.launch();",
          'await app.getByRole("button", { name: "7" }).click();',
          'await expect(app.getByText("56")).toBeVisible();',
          'await app.press("Meta+S");',
          'await app.menu(["File", "Save…"]);',
          'await app.modal().getByRole("button", { name: "Save" }).click();',
          "const title = await app.window().title();",
          "image(await app.screenshot());",
          'const windows = await computer.tools.list_windows({ app: "Calculator" });',
          "console.log(title, windows);",
        ].join("\n"),
        extraDts: [],
      });
      assert.isUndefined(clean, clean?.message);
      const wrong = yield* check({
        code: 'await computer.app("Calculator").menu("File");',
        extraDts: [],
      });
      assert.strictEqual(wrong?.reason, "type_error");
    }).pipe(Effect.provide(layer)),
  );

  it.live("shimmed ops check against their positional signatures", () =>
    Effect.gen(function* () {
      const clean = yield* check({
        code: "const r = await oni.fetch('https://example.com', { method: 'POST', body: 'a' });\nconst s = await oni.exec.wait('exec-1', { timeoutMs: 10 });\nreturn [r.status, r.headers.get('etag'), await r.text(), s.status, s.result?.text];",
        extraDts: [],
      });
      assert.isUndefined(clean, clean?.message);
      const state = yield* check({
        code: "const saved = await oni.vars.list();\nawait oni.vars.delete(saved[0].name);\nawait oni.vars.pin('cfg');\nconst past = await oni.vars.history('cfg', { limit: 5 });\nconst v = await oni.vars.get('cfg', { exec: past[0].exec, seq: past[0].seq });\nconst page = await oni.exec.calls('exec-1', { cursor: 0 });\nreturn [v, page.nextCursor, await oni.exec.callResult('exec-1', page.rows[0].seq)];",
        extraDts: [],
      });
      assert.isUndefined(state, state?.message);
      const wrong = yield* check({
        code: "await oni.exec.status({ execId: 'exec-1' });",
        extraDts: [],
      });
      assert.strictEqual(wrong?.reason, "type_error");
      // An op with no required input takes no argument; one with a required field still needs it.
      const bare = yield* check({
        code: "return await oni.orchestrator.capabilities();",
        extraDts: [],
      });
      assert.isUndefined(bare, bare?.message);
      const missing = yield* check({ code: "await oni.tasks.status();", extraDts: [] });
      assert.strictEqual(missing?.reason, "type_error");
    }).pipe(Effect.provide(layer)),
  );

  it.live("wrapped code is not wrapped again; a node_modules barrel resolves", () =>
    Effect.gen(function* () {
      const barrel = [
        {
          path: "node_modules/pkg/package.json",
          text: JSON.stringify({ name: "pkg", types: "index.d.ts" }),
        },
        { path: "node_modules/pkg/index.d.ts", text: 'export * from "./sub.js";' },
        {
          path: "node_modules/pkg/sub.d.ts",
          text: "export declare function twice(n: number): number;",
        },
      ];
      const right = yield* check({
        code: 'import { twice } from "pkg";\nexport async function main() { return twice(2); }\n',
        extraDts: barrel,
        wrapped: true,
      });
      assert.isUndefined(right, right?.message);
      const wrong = yield* check({
        code: 'import { twice } from "pkg";\nexport async function main() { return twice("2"); }\n',
        extraDts: barrel,
        wrapped: true,
      });
      assert.strictEqual(wrong?.reason, "type_error");
      const diagnostics = diagnosticsOf(wrong);
      assert.strictEqual(diagnostics[0]?.line, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.live("a 3b build checks through its line map, with saved state and an untyped package", () =>
    Effect.gen(function* () {
      const declarations = [
        {
          name: "helper",
          execId: ExecId.make("exec-1"),
          source: "function helper(xs: number[]): number { return xs.length; }",
        },
      ];
      const checked = (code: string) => {
        const out = build({ code, hydratedNames: ["rows"], declarations });
        if (isOniError(out)) return assert.fail(out.message);
        return check({
          code: out.check,
          wrapped: true,
          sourceMap: out.checkLineMap,
          extraDts: stateTypings({
            hydratedNames: ["rows"],
            declarationNames: ["helper"],
            untyped: ["left-pad", "yaml"],
          }),
        });
      };
      const clean = yield* checked(
        'import pad from "left-pad";\nimport { parse } from "yaml";\nconst n: number = helper(rows);\nreturn pad(parse(String(n)), 3);',
      );
      assert.isUndefined(clean, clean?.message);
      const wrong = yield* checked(
        'import pad from "left-pad";\nimport { parse } from "yaml";\nconst n: number = "three";\nreturn pad(parse(String(n + helper(rows))), 3);',
      );
      assert.strictEqual(wrong?.reason, "type_error");
      assert.strictEqual(diagnosticsOf(wrong)[0]?.line, 3);
    }).pipe(Effect.provide(layer)),
  );
});
