import { describe, expect, it } from "vite-plus/test";

import { showcaseSceneOnScreen } from "./showcaseCaptureModel";

describe("showcaseSceneOnScreen", () => {
  it("maps routes to scenes", () => {
    expect(showcaseSceneOnScreen("/")).toBe("threads");
    expect(showcaseSceneOnScreen("/threads/env/thread")).toBe("thread");
    expect(showcaseSceneOnScreen("/threads/env/thread/review?x=1")).toBe("review");
  });
});
