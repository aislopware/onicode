import { type ExecId, OniError } from "@onicode/contracts";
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
import { build, preparedAnalysis, type SavedDeclaration } from "./CodeModeStateTransform.ts";

interface Fixture {
  readonly code: string;
  readonly calls?: ReadonlyArray<string>;
  readonly wild?: ReadonlyArray<string>;
  readonly expect?: string;
}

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

  it("resolves upstream MCP names: quoted keys statically, any other key as a wild entry", () => {
    const fixtures: ReadonlyArray<Fixture & { readonly name: string }> = [
      {
        name: "quoted server and tool",
        code: 'return await mcp["google-drive"]["list-issues"]({});',
        calls: ["mcp.google-drive.list-issues"],
      },
      {
        name: "dotted tool",
        code: "return await mcp.linear.list_issues({});",
        calls: ["mcp.linear.list_issues"],
      },
      {
        name: "resource read",
        code: "return await mcp.docs.$resources.read('doc://a');",
        calls: ["mcp.docs.$resources.read"],
      },
      {
        name: "computed server",
        code: "const s = await oni.fs.read({ path: 's' }); return await mcp[s].search({});",
        calls: ["oni.fs.read"],
        wild: ["mcp"],
      },
      {
        name: "computed tool",
        code: "const t = await oni.fs.read({ path: 't' }); return await mcp.linear[t]({});",
        calls: ["oni.fs.read"],
        wild: ["mcp.linear"],
      },
    ];
    for (const fixture of fixtures) check(fixture.name, fixture);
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
      const result = analyseScript(script.code);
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
      [
        `const n = 2999 + 1; await ${create}({ head: n + 1 + \`-\${n + 0.5}\` })`,
        [{ kind: "literal", head: "3001-3000.5" }],
      ],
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

  it("lists the UI writes passed data that is not a constant, and the exec ids reads fold to", () => {
    const page = "const page = browser.page();\n";
    const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      [`${page}await page.goto("https://a.dev/")`, []],
      [`${page}const url = "https://a.dev/" + 1; await page.goto(\`\${url}?x=\${true}\`)`, []],
      [`${page}await page.goto(String(1))`, ["browser.page.goto"]],
      [`${page}const args = ["https://a.dev/"]; await page.goto(...args)`, ["browser.page.goto"]],
      [`${page}await page.goto.call(page, "https://a.dev/")`, ["browser.page.goto"]],
      [`${page}await page.keyboard.press("Enter")`, []],
      [`${page}let key = "a"; await page.keyboard.press(key)`, ["browser.page.keyboard.press"]],
      [`${page}await page.getByRole("button").click()`, []],
      [`${page}const name = "Ada"; await page.getByLabel(name).fill(name)`, []],
      [
        `${page}const t = await page.title(); await page.getByLabel("q").fill(t)`,
        ["browser.locator.fill"],
      ],
      [`${page}await page.obu.setState({ op: "set-cookie", value: ["a", -1, null] })`, []],
      [
        `${page}const v = await page.url(); await page.obu.setState({ op: "set-cookie", value: v })`,
        ["browser.obu.setState"],
      ],
      // A cua tool's targeting keys are not data; its text is.
      [
        `const w = await computer.tools.list_windows({}); await computer.tools.type_text({ pid: w.pid, text: "hi" })`,
        [],
      ],
      [
        `const t = String(1); await computer.tools.type_text({ pid: 1, text: t })`,
        ["computer.tools.type_text"],
      ],
      [`const o = { text: "hi" }; await computer.tools.type_text(o)`, []],
      [`let o = { text: "hi" }; await computer.tools.type_text(o)`, ["computer.tools.type_text"]],
      [
        `const o = { pid: 1 }; await computer.tools.type_text({ ...o, text: "hi" })`,
        ["computer.tools.type_text"],
      ],
      [
        `await computer.tools.type_text({ __proto__: { text: "hi" } })`,
        ["computer.tools.type_text"],
      ],
      [`await device.command.deepLink({ url: "app://home" })`, []],
      [
        `const u = String(1); await device.command.deepLink({ url: u })`,
        ["device.command.deepLink"],
      ],
    ];
    for (const [code, dataSinks] of rows) {
      const manifest = analyseScript(code);
      expect(manifest, code).not.toBeInstanceOf(OniError);
      expect((manifest as Manifest).dataSinks, code).toEqual(dataSinks);
    }
    const reads: ReadonlyArray<readonly [string, Manifest["execReads"]]> = [
      [`await oni.exec.wait("exec-a")`, [{ op: "oni.exec.wait", execId: "exec-a" }]],
      [
        `const id = "exec-" + "b"; await oni.exec.status(id); await oni.exec.callResult(id, 2)`,
        [
          { op: "oni.exec.callResult", execId: "exec-b" },
          { op: "oni.exec.status", execId: "exec-b" },
        ],
      ],
      [`let id = "exec-c"; await oni.exec.stop(id)`, [{ op: "oni.exec.stop" }]],
      [`await oni.exec.wait.call(null, "exec-a")`, [{ op: "oni.exec.wait" }]],
      [`const ids = ["exec-a"]; await oni.exec.wait(...ids)`, [{ op: "oni.exec.wait" }]],
      [`await oni.exec.calls({ execId: "exec-a" })`, []],
    ];
    for (const [code, execReads] of reads) {
      const manifest = analyseScript(code);
      expect(manifest, code).not.toBeInstanceOf(OniError);
      expect((manifest as Manifest).execReads, code).toEqual(execReads);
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

  it("analyses the composed decls + code of a 3b build", () => {
    const saved: ReadonlyArray<SavedDeclaration> = [
      {
        name: "helper",
        execId: "exec-1" as ExecId,
        source: "function helper(id: string) { return oni.threads.read({ threadId: id }); }",
      },
      {
        name: "load",
        execId: "exec-2" as ExecId,
        source: "function load() { return helper('t'); }",
      },
      { name: "leak", execId: "exec-3" as ExecId, source: "function leak() { return eval('x'); }" },
    ];
    const analyse = (code: string, declarations = saved) => {
      const out = build({ code, hydratedNames: [], declarations });
      return isOniError(out) ? out : analyseScript(code, preparedAnalysis(out));
    };
    // `hydrate` hands over only the declarations a script reaches, so each row passes its own.
    const cases: ReadonlyArray<
      readonly [string, number, ReadonlyArray<string>, ReadonlyArray<string>]
    > = [
      ['import { helper } from "oni:thread";\nhelper("a")', 1, ["oni.threads.read"], []],
      ['import { helper as h } from "oni:thread";\nh("a")', 1, ["oni.threads.read"], []],
      ["load()", 2, ["oni.threads.read"], []],
      ['import { parse } from "yaml";\nparse(oni.issues)', 0, [], ["oni.issues"]],
    ];
    for (const [code, used, calls, wild] of cases) {
      const result = analyse(code, saved.slice(0, used));
      if (isOniError(result)) return expect.unreachable(`${code}: ${result.message}`);
      expect({ calls: result.calls, wild: result.wild }, code).toEqual({ calls, wild });
      expect(result.source.startsWith("import { bind as"), code).toBe(true);
    }
    const inside = analyse("leak()", saved.slice(2)) as OniError;
    expect(inside.reason).toBe("manifest_rejected");
    expect(inside.data).toMatchObject({ declaration: { name: "leak", execId: "exec-3" } });
    const user = analyse("const a = 1;\neval('x')", []) as OniError;
    expect(user.data).toEqual({ line: 2, why: "code from a string" });
  });

  it("never throws on mutated scripts through the 3b build", () => {
    const seeds = (cases as ReadonlyArray<Fixture>).map((fixture) => fixture.code);
    const declarations: ReadonlyArray<SavedDeclaration> = [
      { name: "helper", execId: "exec-1" as ExecId, source: "function helper() { return oni; }" },
    ];
    runFuzzSync("manifestAnalyserPrepared", readFuzzConfig(), (rng) => {
      const code = mutateString(rng.pick(seeds), rng, TOKENS, 4096);
      const out = build({ code, hydratedNames: ["rows"], declarations });
      const result = isOniError(out) ? out : analyseScript(code, preparedAnalysis(out));
      if (isOniError(result)) {
        expect(["invalid_arguments", "not_found"]).toContain(result.code);
        return;
      }
      for (const path of [...result.calls, ...result.wild]) {
        expect(["oni", "browser", "computer", "device", "mcp"]).toContain(path.split(".")[0]);
      }
    });
  });
});
