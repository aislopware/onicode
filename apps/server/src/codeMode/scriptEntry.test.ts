import { describe, expect, it } from "vite-plus/test";

import { mapScriptStack, scriptEntry, scriptPosition, type ScriptEntry } from "./scriptEntry.ts";

const OPEN = "globalThis.__oni.main(async () => {";

const entryOf = (source: string): ScriptEntry => {
  const entry = scriptEntry(source);
  if (!("entry" in entry)) throw new Error(`expected an entry, got ${entry.message}`);
  return entry;
};

/** The entry's lines after line 1's generated head, which must line up with the script's. */
const bodyLines = (source: string) => {
  const { entry, line1Offset } = entryOf(source);
  return entry.slice(line1Offset).split("\n");
};

describe("scriptEntry", () => {
  it("keeps every line's number and returns the trailing expression", () => {
    const source = "const x = await oni.a();\n\nx + 1";
    const { entry, line1Offset } = entryOf(source);

    expect(entry).toBe(`${OPEN}const x = await oni.a();\n\nreturn (x + 1);\n});`);
    expect(line1Offset).toBe(OPEN.length);
  });

  it("hoists imports to line 1, comments and line breaks removed, and blanks their lines", () => {
    const source = '#!/usr/bin/env bun\nimport {\n  b, // why\n  c,\n} from "x";\nb()';
    const { entry, line1Offset } = entryOf(source);

    expect(entry.slice(0, line1Offset)).toBe(`import { b, c, } from "x";${OPEN}`);
    const lines = bodyLines(source);
    expect(lines).toHaveLength(source.split("\n").length + 1);
    expect(lines.slice(0, 5).every((line) => line.trim() === "")).toBe(true);
    expect(lines[5]).toBe("return (b());");
  });

  it("keeps exported declarations running and returns a trailing default export", () => {
    expect(bodyLines("export const y = 2;\nexport default y * 2;")).toEqual([
      "       const y = 2;",
      "return (y * 2);",
      "});",
    ]);
    expect(bodyLines("export function f() { return 1 }\nexport { f as g };\nf()")).toEqual([
      "       function f() { return 1 }",
      " ".repeat("export { f as g };".length),
      "return (f());",
      "});",
    ]);
    expect(bodyLines("export default function named() {}\n")[0]).toBe(
      "               function named() {}",
    );
    expect(bodyLines("export default interface R { ok: boolean }")[0]).toBe(
      "               interface R { ok: boolean }",
    );
    expect(bodyLines("export default abstract class { x = 1 }")[0]).toBe(
      `;(${" ".repeat(9)}class { x = 1 });`,
    );
    // Not called by a previous line that has no semicolon.
    expect(bodyLines("const x = 1\nexport default 2\nx")).toEqual([
      "const x = 1",
      ";(2);",
      "return (x);",
      "});",
    ]);
  });

  it("allows a top-level return and leaves directives and trailing declarations alone", () => {
    expect(bodyLines("if (ok) return 5;\nconst a = 1;\ntype T = number;")).toEqual([
      "if (ok) return 5;",
      "const a = 1;",
      "type T = number;",
      "});",
    ]);
    expect(bodyLines('"use strict"')).toEqual(['"use strict"', "});"]);
    // Hoisted functions and empty exports after the call still let it return.
    expect(bodyLines("main();\nasync function main() {}\nexport {};")).toEqual([
      "return (main());",
      "async function main() {}",
      " ".repeat("export {};".length),
      "});",
    ]);
    expect(bodyLines("go()\nclass A {}")[0]).toBe("go()");
    expect(bodyLines('// note\n"done"')).toEqual(["// note", 'return ("done");', "});"]);
  });

  it("reports a syntax error as compile_error at the script's line and column", () => {
    const result = scriptEntry("const ok = 1;\nconst x = ;");
    expect(result).toMatchObject({
      code: "invalid_arguments",
      reason: "compile_error",
      data: { line: 2, column: 11 },
    });
    if ("entry" in result) throw new Error("expected error");
    const frame = String((result.data as { codeframe?: string }).codeframe);
    expect(frame).toContain("const x = ;");
    expect(frame.length).toBeLessThanOrEqual(1_500);
  });

  it("uses a bounded windowed codeframe on huge single-line scripts and summarizes extra errors", () => {
    const huge = `const a = "${"x".repeat(3_000)}"; const b = ;`;
    const single = scriptEntry(huge);
    if ("entry" in single) throw new Error("expected error");
    const frame = String((single.data as { codeframe?: string }).codeframe);
    expect(frame.length).toBeLessThanOrEqual(1_500);
    expect(frame).toContain("const b = ;");
    expect(frame).toContain("^");

    const multi = scriptEntry("const a;\nconst b;\n");
    if ("entry" in multi) throw new Error("expected error");
    expect(multi.message).toMatch(/\(\+1 more\)$/);
  });
});

describe("mapScriptStack", () => {
  const { line1Offset } = entryOf('import { a } from "./a";\nthrow new Error("x")');

  const stack = [
    "Error: boom",
    `    at <anonymous> (/work/[stdin]:1:${line1Offset + 7})`,
    "    at helper (/work/[stdin]:3:5)",
    "    at main (/work/[stdin]:1:20)",
    "    at file:///work/[stdin]:1:3",
    "    at run (/runtime/preload.js:9:1)",
  ].join("\n");

  it("names the script, moves line 1's columns back, and drops the wrapper's frames", () => {
    expect(mapScriptStack(stack, line1Offset)).toBe(
      [
        "Error: boom",
        "    at <anonymous> (script.ts:1:7)",
        "    at helper (script.ts:3:5)",
        "    at run (/runtime/preload.js:9:1)",
      ].join("\n"),
    );
  });

  it("maps positions in log text that are not frames", () => {
    expect(mapScriptStack("warning at /work/[stdin]:4:2\n", line1Offset)).toBe(
      "warning at script.ts:4:2\n",
    );
  });

  it("finds the first script position outside the wrapper", () => {
    expect(scriptPosition(stack, line1Offset)).toEqual({ line: 1, column: 7 });
    expect(scriptPosition("Error\n    at main (/work/[stdin]:1:3)", line1Offset)).toBeUndefined();
  });
});
