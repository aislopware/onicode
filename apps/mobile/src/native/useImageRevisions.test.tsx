import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";

import type { MarkdownImageRevision } from "./SelectableMarkdownText.types";
import { nextShownImages, useImageRevisions } from "./useImageRevisions";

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

it("keeps a changed inline image's href while read access drops for a moment", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const revision = Atom.make<string | null>("revision:1");
  const imageRevision: MarkdownImageRevision = (get) => get(revision);
  const markdown = "See ![chart](chart.png) here.";
  let shown = "";
  function Text(props: { readonly imageRevision: MarkdownImageRevision | undefined }) {
    shown = useImageRevisions(markdown, props.imageRevision);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: () => act(async () => root.unmount()) };
  const render = (value: MarkdownImageRevision | undefined) =>
    act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Text imageRevision={value} />
        </RegistryContext.Provider>,
      ),
    );

  await render(imageRevision);
  expect(shown).toBe(markdown);
  await act(async () => registry.set(revision, "revision:2"));
  const changed = shown;
  expect(changed).toMatch(/^See !\[chart\]\(chart\.png#oni-image=\w+\) here\.$/);
  // A reconnect takes read access away, and the revision source with it.
  await render(undefined);
  expect(shown).toBe(changed);
});
