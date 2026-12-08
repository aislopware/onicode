import { describe, expect, it } from "vite-plus/test";

import { showcaseSceneOnScreen, type ShowcaseReadinessInput } from "./showcaseCaptureModel";

const ready: ShowcaseReadinessInput = {
  scene: "thread",
  requestedScene: "thread",
  hasFixture: true,
  orientationSettled: true,
  themeApplied: true,
  themeId: "onicode",
  renderSignal: null,
  renderReports: 0,
};

describe("showcaseSceneOnScreen", () => {
  it("maps routes to scenes", () => {
    expect(showcaseSceneOnScreen("/")).toBe("threads");
    expect(showcaseSceneOnScreen("/threads/env/thread")).toBe("thread");
    expect(showcaseSceneOnScreen("/threads/env/thread/review?x=1")).toBe("review");
  });
});

