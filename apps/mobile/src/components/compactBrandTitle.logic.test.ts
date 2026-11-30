import { describe, expect, it } from "vite-plus/test";

import { pickBrandTitleForm } from "./compactBrandTitle.logic";

describe("pickBrandTitleForm", () => {
  // At 2 points per cell "onicode" is 164 wide, "oni" 84, the oni alone 32.
  it.each([
    [300, 40, { text: "onicode", stage: true }],
    [200, 40, { text: "oni", stage: true }],
    [100, 40, { text: "oni", stage: false }],
    [60, 40, { text: null, stage: false }],
    [10, 40, { text: null, stage: false }],
    [164, null, { text: "onicode", stage: false }],
    [163, null, { text: "oni", stage: false }],
  ] as const)("fits %i points with a %s-point badge", (available, stageWidth, form) => {
    expect(pickBrandTitleForm({ available, unit: 2, stageWidth })).toEqual(form);
  });
});
