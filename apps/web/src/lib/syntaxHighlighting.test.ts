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
