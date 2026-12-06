// @effect-diagnostics nodeBuiltinImport:off -- loads the quickjs wasm to run the built module.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { type ExecId, OniError } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import type * as QuickJsWasi from "quickjs-wasi";

import {
  CAPTURE_BIND_GLOBAL,
  CAPTURE_MODULE,
  CAPTURE_MODULE_SOURCE,
  CAPTURE_WAS_GLOBAL,
} from "./codeModeWorker.ts";
import { build, scan, type StateBuild, THREAD_MODULE } from "./CodeModeStateTransform.ts";

const requireQuickJs = NodeModule.createRequire(import.meta.url);
const { QuickJS, EvalFlags } = requireQuickJs("quickjs-wasi") as typeof QuickJsWasi;
const wasm = NodeFS.readFileSync(
  NodePath.join(
    NodePath.dirname(requireQuickJs.resolve("quickjs-wasi/package.json")),
    "quickjs.wasm",
  ),
);

const isOniError = Schema.is(OniError);
const reasonOf = (value: unknown) => (isOniError(value) ? value.reason : undefined);
const built = (value: StateBuild | OniError): StateBuild => {
  if (isOniError(value)) assert.fail(`${value.reason}: ${value.message}`);
  return value;
};
const execId = (id: string) => id as ExecId;

/** Runs a built module the way the worker will: hydrated globals, served modules, capture hooks. */
const runBuilt = async (
  out: StateBuild,
  hydrated: Record<string, unknown>,
  packages: Record<string, string> = {},
) => {
  const sources: Record<string, string> = {
    ...packages,
    [CAPTURE_MODULE]: CAPTURE_MODULE_SOURCE,
    ...(out.threadModule === undefined ? {} : { [THREAD_MODULE]: out.threadModule }),
  };
  const vm = await QuickJS.create({
    wasm,
    moduleLoader: { load: (name: string) => sources[name]! },
  });
  const bound = new Map<string, QuickJsWasi.JSValueHandle>();
  const overwrites: Array<readonly [string, unknown, number, number]> = [];
  const bind = vm.newFunction(CAPTURE_BIND_GLOBAL, (name, thunk) => {
    bound.get(name!.toString())?.dispose();
    bound.set(name!.toString(), thunk!.dup());
    return vm.undefined;
  });
  const was = vm.newFunction(CAPTURE_WAS_GLOBAL, (name, value, line, column) => {
    overwrites.push([name!.toString(), vm.dump(value!), line!.toNumber(), column!.toNumber()]);
    return vm.undefined;
  });
  vm.setProp(vm.global, CAPTURE_BIND_GLOBAL, bind);
  vm.setProp(vm.global, CAPTURE_WAS_GLOBAL, was);
  bind.dispose();
  was.dispose();
  for (const [name, value] of Object.entries(hydrated)) {
    const handle = vm.evalCode(`(${JSON.stringify(value)})`);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  }
  const settle = async (promise: QuickJsWasi.JSValueHandle) => {
    vm.executePendingJobs();
    const result = await vm.resolvePromise(promise);
    promise.dispose();
    if ("error" in result) throw new Error(String(vm.dump(result.error)));
    return result.value;
  };
  const namespace = await settle(vm.evalCode(out.vm, "main.js", EvalFlags.TYPE_MODULE));
  const main = namespace.getProp("default");
  const value = await settle(vm.callFunction(main, vm.undefined));
  const returned = vm.dump(value);
  const values = Object.fromEntries(
    [...bound].map(([name, thunk]) => {
      const current = vm.callFunction(thunk, vm.undefined);
      return [name, vm.dump(current)] as const;
    }),
  );
  const leaked = vm.dump(
    vm.evalCode(
      `[typeof globalThis.${CAPTURE_BIND_GLOBAL}, typeof globalThis.${CAPTURE_WAS_GLOBAL}]`,
    ),
  );
  const globals = Object.fromEntries(
    Object.keys(hydrated).map((name) => [name, vm.dump(vm.global.getProp(name))] as const),
  );
  return { returned, values, overwrites, leaked, globals };
};

describe("CodeModeStateTransform.scan", () => {
  it("reports packages, free names, oni:thread imports and top-level declarations", () => {
    const result = scan(
      [
        'import { parse } from "yaml";',
        'import type { Doc } from "yaml";',
        'import { helper as h } from "oni:thread";',
        "const rows: number[] = JSON.parse(raw);",
        "function total(xs: number[]): number { return xs.reduce((a, b) => a + b, base); }",
        "class Box { v = rows; }",
        "h(rows) + load(parse(text));",
      ].join("\n"),
    );
    if (isOniError(result)) assert.fail(result.message);
    assert.deepEqual(result.packages, ["yaml"]);
    assert.deepEqual(result.freeNames.toSorted(), ["base", "load", "raw", "text"]);
    assert.deepEqual(result.threadImports, [{ imported: "helper", local: "h" }]);
    assert.deepEqual(
      result.declarations.map((declaration) => [
        declaration.name,
        declaration.declKind,
        declaration.uses,
      ]),
      [
        ["total", "function", ["base"]],
        ["Box", "class", ["rows"]],
      ],
    );
    assert.include(result.declarations[0]!.source, "xs: number[]");
  });

  it("reports a declaration that reads an import as not saved, with those that call it", () => {
    const result = scan(
      [
        'import { parse } from "yaml";',
        'import { helper, other as o } from "oni:thread";',
        "function viaPackage() { return parse('a: 1'); }",
        "function viaAlias() { return o(); }",
        "function caller() { return viaPackage(); }",
        "function saved() { return helper(); }",
        "saved();",
      ].join("\n"),
    );
    if (isOniError(result)) assert.fail(result.message);
    assert.deepEqual(
      result.declarations.map((declaration) => declaration.name),
      ["saved"],
    );
    assert.deepEqual(result.notPersisted, {
      viaPackage: "uses_import",
      viaAlias: "uses_import",
      caller: "uses_import",
    });
  });

  it("refuses imports the sandbox cannot serve", () => {
    const cases = [
      [`import { bind } from "${CAPTURE_MODULE}";\nbind("x", () => 1);`, "manifest_rejected"],
      [`import * as t from "${THREAD_MODULE}";\nt.f();`, "manifest_rejected"],
      [`import f from "${THREAD_MODULE}";\nf();`, "manifest_rejected"],
      ['const m = await import("yaml");', "dynamic_import"],
      ['import * as fs from "node:fs";', "package_needs_node"],
      ['import { x } from "./local.js";', "package_needs_node"],
      ['import { x } from "https://esm.sh/x";', "package_needs_node"],
      ["const = ;", "compile_error"],
    ] as const;
    for (const [code, reason] of cases) assert.strictEqual(reasonOf(scan(code)), reason, code);
  });

  it("accepts a top-level return beside imports", () => {
    assert.isFalse(isOniError(scan('import { parse } from "yaml";\nreturn parse("a: 1");')));
  });
});

describe("CodeModeStateTransform.build", () => {
  const saved = [
    {
      name: "helper",
      execId: execId("exec-1"),
      source: "function helper(rows: number[]): number { return rows.length; }",
    },
    {
      name: "load",
      execId: execId("exec-2"),
      source: "function load() { return helper([1, 2, 3]); }",
    },
  ];

  it("hoists imports, imports used saved declarations and returns the trailing expression", async () => {
    const code = [
      'import { parse } from "yaml";',
      "const rows: number[] = parse(text);",
      "rows.length + load();",
    ].join("\n");
    const out = built(build({ code, hydratedNames: ["text"], declarations: saved }));
    const lines = out.vm.split("\n");
    assert.match(lines[0]!, /^import \{ bind as \w+, was as \w+ \} from "oni:capture";$/);
    assert.strictEqual(lines[1], 'import { parse } from "yaml";');
    assert.strictEqual(lines[2], `import { load } from "${THREAD_MODULE}";`);
    assert.strictEqual(lines[3], "export default async function __oniMain() {");
    assert.strictEqual(out.vmLineMap[1], 1);
    assert.strictEqual(out.vmLineMap[lines.findIndex((line) => line.includes("parse(text)"))], 2);
    assert.strictEqual(out.vmLineMap[lines.findIndex((line) => line.includes("return"))], 3);
    assert.include(out.check, "const rows: number[]");
    assert.include(out.threadModule ?? "", "export function load()");
    assert.notInclude(out.threadModule ?? "", "number[]");

    const run = await runBuilt(out, { text: [4, 5] }, { yaml: "export const parse = (v) => v;" });
    assert.strictEqual(run.returned, 5);
    assert.deepEqual(run.values, { rows: [4, 5] });
    assert.deepEqual(run.leaked, ["undefined", "undefined"]);
  });

  it("type-checks a versioned import under the package's name; the VM keeps the version", () => {
    const code = [
      'import { parse } from "yaml@2.9.1";',
      "import { x } from '@scope/pkg@^2/sub';",
      'const s = "yaml@2.9.1";',
      "parse(s) + x;",
    ].join("\n");
    const out = built(build({ code, hydratedNames: [], declarations: [] }));
    assert.include(out.check, 'import { parse } from "yaml";');
    assert.include(out.check, "import { x } from '@scope/pkg/sub';");
    assert.include(out.check, 'const s = "yaml@2.9.1";');
    assert.include(out.vm, 'from "yaml@2.9.1"');
    assert.include(out.vm, 'from "@scope/pkg@^2/sub"');
  });

  it("records each overwrite of a top-level or hydrated binding with its user position", async () => {
    const code = [
      "let total = 0, other = '';",
      "for (const r of [1, 2]) total += r;",
      "counter++;",
      "saved = saved + 1;",
      "[saved, other] = [saved * 10, 'o'];",
      "const box = { n: 1 };",
      "box.n = 2;",
      "function bump() { let local = 0; local = 1; total = total + local; }",
      "bump();",
      "if (true) { var late = 'v'; }",
      "total",
    ].join("\n");
    const out = built(build({ code, hydratedNames: ["counter", "saved"], declarations: [] }));
    const run = await runBuilt(out, { counter: 1, saved: 5 });
    assert.strictEqual(run.returned, 4);
    assert.deepEqual(run.values, { total: 4, other: "o", box: { n: 2 }, late: "v" });
    assert.deepEqual(run.globals, { counter: 2, saved: 60 });
    assert.deepEqual(run.overwrites, [
      ["total", 0, 2, 25],
      ["total", 1, 2, 25],
      ["counter", 1, 3, 1],
      ["saved", 5, 4, 1],
      ["saved", 6, 5, 1],
      ["other", "", 5, 1],
      ["total", 3, 8, 45],
    ]);
  });

  it("skips the overwrite of a binding still in its temporal dead zone", async () => {
    const out = built(
      build({
        code: "try { x = 1; } catch {}\nlet x = 2;\nx",
        hydratedNames: [],
        declarations: [],
      }),
    );
    const run = await runBuilt(out, {});
    assert.strictEqual(run.returned, 2);
    assert.deepEqual(run.overwrites, []);
  });

  it("puts used declarations above the analysis text and aliases as consts", () => {
    const code = `import { helper as h } from "${THREAD_MODULE}";\nh([1]) + load();`;
    const out = built(build({ code, hydratedNames: [], declarations: saved }));
    const lines = out.analysis.split("\n");
    assert.deepEqual(
      out.analysisDeclarations.map((entry) => [entry.name, entry.execId, entry.startLine]),
      [
        ["helper", "exec-1", 1],
        ["load", "exec-2", 4],
      ],
    );
    assert.strictEqual(lines[0], "function helper(rows) {");
    assert.include(lines, "const h = helper;");
    assert.notInclude(out.analysis, THREAD_MODULE);
    assert.strictEqual(out.analysisLineMap[0], 0);
    assert.strictEqual(
      out.analysisLineMap[lines.findIndex((line) => line.includes("return h([1])"))],
      2,
    );
  });

  it("refuses names that clash with a saved declaration", () => {
    const cases = [
      ['import { helper } from "yaml";\nhelper();', "manifest_rejected"],
      [`import { load as helper } from "${THREAD_MODULE}";\nhelper();`, "manifest_rejected"],
      [`import { gone } from "${THREAD_MODULE}";\ngone();`, "state_evicted"],
    ] as const;
    for (const [code, reason] of cases) {
      assert.strictEqual(
        reasonOf(build({ code, hydratedNames: [], declarations: saved })),
        reason,
        code,
      );
    }
  });
});
