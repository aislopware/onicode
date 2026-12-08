import { disposeHighlighter, HighlighterDisposedError, isHighlighterNull } from "@pierre/diffs";
import { expect, it, vi } from "vite-plus/test";

import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";

vi.mock(import("../themeSyntaxState"), async (original) => ({
  ...(await original()),
  getAppliedThemeSyntax: (appearance) =>
    appearance === "dark"
      ? { keyword: { color: "#ff00ff" }, foreground: { color: "#aabbcc" } }
      : undefined,
}));

const SAMPLES = [
  {
    name: "assembly",
    code: "mov eax, 42 ; answer\nret",
    hints: [
      "asm",
      "assembly",
      "s",
      ...["asm", "ASM", "s", "S", "nasm", "NASM"].map((ext) => `src/start.${ext}`),
    ],
  },
  {
    name: "verilog",
    code: "module top(input wire clk);\n  reg [7:0] q; // count\nendmodule",
    hints: ["verilog", "src/top.v", "src/defs.vh"],
  },
  {
    name: "systemverilog",
    code: "module top(input logic clk);\n  always_ff @(posedge clk) q <= 8'd1; // count\nendmodule",
    hints: ["systemverilog", "system-verilog", "src/top.sv", "src/defs.svh"],
  },
  {
    name: "vhdl",
    code: "entity top is\n  port (clk : in std_logic); -- clock\nend entity;",
    hints: ["vhdl", "src/top.vhd", "src/top.vhdl"],
  },
].flatMap(({ name, code, hints }) => hints.map((hint) => ({ name, code, hint })));

it("loads a new highlighter once the shared one is disposed", async () => {
  expect((await getSyntaxHighlighterPromise("text")).isDisposed).toBe(false);
  await disposeHighlighter();
  expect((await getSyntaxHighlighterPromise("text")).isDisposed).toBe(false);
  // A promise still loading when the highlighter is disposed ends with it and loads no other.
  const language = getSyntaxHighlighterPromise("vhdl");
  await disposeHighlighter();
  await expect(language).rejects.toThrow(HighlighterDisposedError);
  expect(isHighlighterNull()).toBe(true);
  const text = getSyntaxHighlighterPromise("text");
  await disposeHighlighter();
  await expect(text).rejects.toThrow(HighlighterDisposedError);
  expect((await getSyntaxHighlighterPromise("text")).isDisposed).toBe(false);
  expect((await getSyntaxHighlighterPromise("vhdl")).isDisposed).toBe(false);
});
