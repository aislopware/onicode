import { OniError } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { mutateString, readFuzzConfig, runFuzzSync } from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "@effect/vitest";

import cases from "./__fixtures__/manifest/cases.json" with { type: "json" };
import corpus from "./__fixtures__/manifest/corpus.json" with { type: "json" };
import tamper from "./__fixtures__/manifest/tamper.json" with { type: "json" };
import uiScripts from "./__fixtures__/manifest/ui-scripts.json" with { type: "json" };
import {
  analyseScript,
  CODE_MODE_WRAP_HEADER,
  manifestDigest,
  type Manifest,
} from "./CodeModeManifestAnalyser.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import {
  UI_SURFACES,
  type UiHandleClass,
  type UiHandleMethod,
  type UiSurfaceSpec,
} from "./UiSurfaceSpec.ts";

interface Fixture {
  readonly code: string;
  readonly calls?: ReadonlyArray<string>;
  readonly wild?: ReadonlyArray<string>;
  readonly expect?: string;
}

const ops = (kind: UiHandleMethod["kind"], prefix: string, names: ReadonlyArray<string>) =>
  names.map((name): UiHandleMethod => ({ name, kind, op: `${prefix}.${name}` }));
const builders = (names: ReadonlyArray<string>, returns: string) =>
  names.map((name): UiHandleMethod => ({ name, kind: "builder", returns }));
const QUERIES = ["getByRole", "getByText", "getByLabel", "getByTestId"];
const MATCHERS = [
  "toBeVisible",
  "toBeHidden",
  "toHaveText",
  "toContainText",
  "toBeChecked",
  "toHaveValue",
  "toHaveCount",
];
/** A locator and its assertions on `root`, shaped like the r5 harness's generic locator. */
const locatorClasses = (root: string, prefix: string): ReadonlyArray<UiHandleClass> => [
  {
    name: `${prefix}Locator`,
    expect: `${prefix}Expect`,
    methods: [
      ...builders([...QUERIES, "filter", "or", "and", "first", "last", "nth"], `${prefix}Locator`),
      ...ops("action", `${root}.locator`, [
        "click",
        "fill",
        "press",
        "check",
        "uncheck",
        "selectOption",
        "hover",
        "scrollIntoView",
      ]),
      ...ops("read", `${root}.locator`, [
        "textContent",
        "inputValue",
        "isChecked",
        "isVisible",
        "count",
        "boundingBox",
      ]),
      { name: "all", kind: "read", op: `${root}.locator.all`, returns: `${prefix}Locator[]` },
    ],
  },
  {
    name: `${prefix}Expect`,
    methods: [
      { name: "not", kind: "builder", returns: `${prefix}Expect`, getter: true },
      ...ops("expect", `${root}.expect`, MATCHERS),
    ],
  },
];
/** The analyser reads only handles and op names: the rest of a test surface is inert. */
const testSurface = (
  surface: UiSurfaceSpec["surface"],
  root: UiSurfaceSpec["root"],
  handles: ReadonlyArray<UiHandleClass>,
): UiSurfaceSpec => ({
  surface,
  root,
  rootClass: handles[0]!.name,
  ops: handles.flatMap((handle) =>
    handle.methods.flatMap((method): ReadonlyArray<OpMeta> =>
      method.op === undefined
        ? []
        : [
            {
              op: method.op,
              tool: method.op,
              server: "computer",
              access: method.kind === "action" ? "write" : "read",
              directOnly: false,
              inputSchema: Schema.Unknown,
            },
          ],
    ),
  ),
  handles,
  prelude: "",
  typings: "",
});
/** Test-only device surface: `device.screen(id?)` and the r5 device ops. */
const DEVICE_TEST_SURFACE = testSurface("device", "device", [
  {
    name: "DeviceRoot",
    methods: [
      { name: "screen", kind: "builder", returns: "DeviceScreen" },
      ...ops("action", "device", ["open", "launch", "close", "set", "command"]),
    ],
  },
  {
    name: "DeviceScreen",
    methods: [
      ...ops("read", "device.screen", ["screenshot"]),
      ...builders(QUERIES, "DeviceLocator"),
    ],
  },
  ...locatorClasses("device", "Device"),
]);
/** Test-only desktop surface: `computer.app(name)` and its `.window()`/`.modal()`/`.menuBar()` narrowers (R3). */
const DESKTOP_TEST_SURFACE = testSurface("desktop", "computer", [
  {
    name: "DesktopRoot",
    methods: [
      { name: "app", kind: "builder", returns: "DesktopApp" },
      { name: "tools", kind: "builder", returns: "DesktopTools", getter: true },
    ],
  },
  {
    name: "DesktopTools",
    methods: ops("action", "computer.tools", [
      "list_windows",
      "hotkey",
      "invoke_menu",
      "launch_app",
    ]),
  },
  {
    name: "DesktopApp",
    methods: [
      ...builders(["window", "modal", "menuBar"], "DesktopApp"),
      ...ops("read", "computer.app", ["screenshot"]),
      ...builders(QUERIES, "DesktopLocator"),
    ],
  },
  ...locatorClasses("computer", "Desktop"),
]);
const ALL_TEST_SURFACES = [...UI_SURFACES, DEVICE_TEST_SURFACE, DESKTOP_TEST_SURFACE];

const check = (label: string, fixture: Fixture) => {
  const result = analyseScript(fixture.code);
  if (fixture.expect !== undefined) {
    expect(result, label).toBeInstanceOf(OniError);
    expect((result as OniError).reason, label).toBe(fixture.expect);
    return;
  }
  expect(result, label).not.toBeInstanceOf(OniError);
  const manifest = result as Manifest;
  expect({ calls: manifest.calls, wild: manifest.wild }, label).toEqual({
    calls: fixture.calls ?? [],
    wild: fixture.wild ?? [],
  });
};

const TOKENS = [
  "oni",
  "oni.threads",
  ".read",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  ";",
  "\n",
  "await ",
  "const x = ",
  "=>",
  "`${",
  "eval",
  "globalThis",
  ".call(",
  "...",
  "?.",
  "import ",
  "return ",
  "class C {",
  "function* ",
  "with",
  ":",
  " as ",
  "browser.page()",
  ".locator('a')",
  ".all()",
  "expect(",
  ".poll(",
  "Promise.all([",
  ".entries()",
  ".filter({ has: ",
] as const;

const isOniError = Schema.is(OniError);

describe("CodeModeManifestAnalyser", () => {
  it("matches the pattern cases", () => {
    for (const fixture of cases as ReadonlyArray<Fixture & { name: string }>) {
      check(fixture.name, fixture);
    }
  });

  it("closes the R10–R12 tamper repros", () => {
    for (const fixture of tamper as ReadonlyArray<Fixture & { name: string }>) {
      check(fixture.name, fixture);
    }
  });

  it("matches the reference analyser on the 419-script corpus", () => {
    expect(corpus).toHaveLength(419);
    for (const fixture of corpus as ReadonlyArray<Fixture & { file: string }>) {
      check(fixture.file, fixture);
    }
  });

  it("types the 32 r5 UI scripts' handles: every runtime call, no wildcard", () => {
    expect(uiScripts).toHaveLength(32);
    for (const script of uiScripts as ReadonlyArray<
      Fixture & { file: string; runtime: ReadonlyArray<string> }
    >) {
      const result = analyseScript(script.code, ALL_TEST_SURFACES);
      expect(result, script.file).not.toBeInstanceOf(OniError);
      const manifest = result as Manifest;
      // A dynamic flag always widens, so no wildcard also means no dynamic flag.
      expect(manifest.wild, script.file).toEqual([]);
      expect(manifest.calls, script.file).toEqual(expect.arrayContaining([...script.runtime]));
      expect(manifest.calls, script.file).toEqual(script.calls);
    }
  });

  it("wraps every script in __oniMain and returns its trailing expression", () => {
    const manifest = analyseScript("const a = 1;\na + 1") as Manifest;
    expect(manifest.source.startsWith(`${CODE_MODE_WRAP_HEADER}\n`)).toBe(true);
    expect(manifest.source).toContain("return a + 1;");
    const explicit = analyseScript("return 2") as Manifest;
    expect(explicit.source).toContain("return 2;");
    const statement = analyseScript("if (true) {}") as Manifest;
    expect(statement.source).not.toContain("return");
  });

  it("maps positions to the user's lines", () => {
    const error = analyseScript("const a = 1;\nlet b = ;") as OniError;
    expect(error.reason).toBe("compile_error");
    expect(error.data).toEqual({ line: 2, column: 9 });
    const rejected = analyseScript("const a = 1;\n\neval('x')") as OniError;
    expect(rejected.reason).toBe("manifest_rejected");
    expect(rejected.data).toEqual({ line: 3, why: "code from a string" });
  });

  it("keeps the digest stable under reordering", () => {
    const first = analyseScript(
      "await oni.threads.read({}); await oni.issues.list({})",
    ) as Manifest;
    const second = analyseScript(
      "await oni.issues.list({}); await oni.threads.read({})",
    ) as Manifest;
    expect(first.digest).toBe(second.digest);
    expect(manifestDigest(["b", "a"], ["d", "c"])).toBe(manifestDigest(["a", "b"], ["c", "d"]));
  });

  it("folds the head of each pull_request_create call site", () => {
    const create = "oni.pullRequests.create";
    const rows: ReadonlyArray<readonly [string, ReadonlyArray<Manifest["pushHeads"][number]>]> = [
      [`await ${create}({ title: "t" })`, [{ kind: "omitted" }]],
      [`await ${create}()`, [{ kind: "omitted" }]],
      [`await ${create}({ head: "feat/a", title: "t" })`, [{ kind: "literal", head: "feat/a" }]],
      [
        `const b = "feat/" + "b"; await ${create}({ head: b })`,
        [{ kind: "literal", head: "feat/b" }],
      ],
      [`const head = \`x\`; await ${create}({ head })`, [{ kind: "literal", head: "x" }]],
      [`await ${create}({ ["he" + "ad"]: "c" })`, [{ kind: "literal", head: "c" }]],
      [`await ${create}({ head: "a", head: "z" })`, [{ kind: "literal", head: "z" }]],
      [`let b = "x"; await ${create}({ head: b })`, [{ kind: "dynamic" }]],
      [`const k = String(1); await ${create}({ [k]: "x" })`, [{ kind: "dynamic" }]],
      [`const o = { head: "x" }; await ${create}(o)`, [{ kind: "dynamic" }]],
      [`const o = {}; await ${create}({ ...o, title: "t" })`, [{ kind: "dynamic" }]],
      [`await ${create}({ get head() { return "x"; } })`, [{ kind: "dynamic" }]],
      [`await ${create}.call(null, { head: "x" })`, [{ kind: "dynamic" }]],
      [
        `const f = ${create}.bind(null, { head: "x" }); await f()`,
        [{ kind: "dynamic" }, { kind: "omitted" }],
      ],
      [`const c = ${create}; await c({ head: "x" })`, [{ kind: "literal", head: "x" }]],
      [`const go = (h) => ${create}({ head: h }); await go("x")`, [{ kind: "dynamic" }]],
      [
        `await ${create}({ head: "a" }); await ${create}({})`,
        [{ kind: "literal", head: "a" }, { kind: "omitted" }],
      ],
      [
        `const pr = oni.pullRequests; Object.keys(pr); await oni.threads.list({})`,
        [{ kind: "dynamic" }],
      ],
      [`await oni.pullRequests.list({})`, []],
    ];
    for (const [code, pushHeads] of rows) {
      const manifest = analyseScript(code);
      expect(manifest, code).not.toBeInstanceOf(OniError);
      expect((manifest as Manifest).pushHeads, code).toEqual(pushHeads);
    }
  });

  it("never throws on mutated scripts, and every manifest is wrapped and rooted", () => {
    const seeds = [
      ...(cases as ReadonlyArray<Fixture>).map((fixture) => fixture.code),
      ...(tamper as ReadonlyArray<Fixture>).map((fixture) => fixture.code),
    ];
    runFuzzSync("manifestAnalyser", readFuzzConfig(), (rng) => {
      const code = mutateString(rng.pick(seeds), rng, TOKENS, 4096);
      const result = analyseScript(code);
      if (isOniError(result)) {
        expect(result.code).toBe("invalid_arguments");
        expect(["compile_error", "manifest_rejected"]).toContain(result.reason);
        return;
      }
      expect(result.source.startsWith(CODE_MODE_WRAP_HEADER)).toBe(true);
      for (const path of [...result.calls, ...result.wild]) {
        expect(["oni", "browser", "computer", "device", "mcp"]).toContain(path.split(".")[0]);
      }
    });
  });
});
