import { expect, it } from "vite-plus/test";

import { nextShownImages } from "./useImageRevisions";

type Shown = ReturnType<typeof nextShownImages>;
const tag = (shown: Shown, href: string) => shown.get(href)?.tag ?? null;

it("gives an image a new href only once its key differs from the one it first loaded", () => {
  const empty: Shown = new Map();
  // An image whose key is not known yet records nothing, so the first answer is what it loaded.
  expect(nextShownImages(empty, ["a.png"], [null])).toBe(empty);
  const loaded = nextShownImages(empty, ["a.png", "b.png"], ["revision:1", "missing"]);
  expect(empty.size).toBe(0);
  expect(tag(loaded, "a.png")).toBeNull();
  // An edited file, and one created after it failed to load, both move to a new href.
  const changed = nextShownImages(loaded, ["a.png", "b.png"], ["revision:2", "revision:1"]);
  expect(tag(changed, "a.png")).not.toBeNull();
  expect(tag(changed, "b.png")).not.toBeNull();
  expect(nextShownImages(changed, ["a.png", "b.png"], [null, "revision:1"])).toBe(changed);
  // A revert returns to the authored href, which native loads again.
  expect(tag(nextShownImages(changed, ["a.png"], ["revision:1"]), "a.png")).toBeNull();
});
