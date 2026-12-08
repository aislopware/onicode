import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { threadTitleText } from "./threadTitle.ts";

describe("threadTitleText", () => {
  it("shows the server's placeholder titles in the app's language", () => {
    // Brackets show the title went through the app's resolver.
    const translated = ((message, options) => `[${mFallback(message, options)}]`) as M;
    expect(threadTitleText("New thread", translated)).toBe("[New thread]");
    expect(threadTitleText("Untitled thread", translated)).toBe("[Untitled thread]");
    expect(threadTitleText("  ", translated)).toBe("[Untitled thread]");
    expect(threadTitleText("Fix the build", translated)).toBe("Fix the build");
  });
});
