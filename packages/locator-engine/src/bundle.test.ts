import { describe, expect, it } from "vite-plus/test";

import { assertSingleExpression, buildBundle } from "../scripts/bundle.ts";
import { locatorBundle } from "./bundle.generated.ts";

describe("locator bundle", () => {
  it("matches a fresh build of the page matcher; run `vp run locator:bundle` when it does not", () => {
    const fresh = buildBundle();
    expect(locatorBundle.sha256).toBe(fresh.sha256);
    expect(locatorBundle.source).toBe(fresh.source);
  });

  it("is one expression, as obu's matcher.load requires", () => {
    expect(() => assertSingleExpression(locatorBundle.source)).not.toThrow();
    expect(() => assertSingleExpression(`${locatorBundle.source};globalThis.x = 1`)).toThrow();
  });
});
