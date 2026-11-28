import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useMemo, useState } from "react";

import { inlineMarkdownImageHrefs, markdownWithImageRevisions } from "../lib/markdownDocument";
import type { MarkdownImageRevision } from "./SelectableMarkdownText.types";

const NO_REVISIONS = Atom.make<ReadonlyArray<string | null>>([]);

// Short and URL-safe; it only has to differ when the key does.
function revisionTag(key: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

interface ShownImage {
  /** The key the image first loaded with, which its authored href stands for. */
  readonly first: string;
  readonly tag: string | null;
}

type ShownImages = ReadonlyMap<string, ShownImage>;

/**
 * Each href's shown image after `keys` arrive, or `shown` itself when nothing changed. A null
 * key is not known yet and keeps what is shown; a key other than the first gets its own tag.
 */
export function nextShownImages(
  shown: ShownImages,
  hrefs: ReadonlyArray<string>,
  keys: ReadonlyArray<string | null>,
): ShownImages {
  let next: Map<string, ShownImage> | null = null;
  for (const [index, href] of hrefs.entries()) {
    const key = keys[index];
    if (key === null || key === undefined) continue;
    const image = shown.get(href);
    const tag = image === undefined || key === image.first ? null : revisionTag(key);
    if (image !== undefined && image.tag === tag) continue;
    next ??= new Map(shown);
    next.set(href, { first: image?.first ?? key, tag });
  }
  return next ?? shown;
}

const NO_SHOWN_IMAGES: ShownImages = new Map();

/** `markdown` with each inline image whose host file changed pointed at a new href. */
export function useImageRevisions(
  markdown: string,
  imageRevision: MarkdownImageRevision | undefined,
): string {
  // Kept for the text's lifetime: a new image streaming in must not reset the others' first key.
  const [shown, setShown] = useState(NO_SHOWN_IMAGES);
  // Read access can drop for a moment (a reconnect); changed images keep their href meanwhile.
  const tracked = imageRevision !== undefined || shown.size > 0;
  const hrefs = useMemo(
    () => (tracked ? inlineMarkdownImageHrefs(markdown) : []),
    [markdown, tracked],
  );
  const hrefsKey = hrefs.join("\n");
  const keysAtom = useMemo(
    () =>
      imageRevision && hrefsKey
        ? Atom.make((get) => hrefsKey.split("\n").map((href) => imageRevision(get, href)))
        : NO_REVISIONS,
    [hrefsKey, imageRevision],
  );
  const keys = useAtomValue(keysAtom);
  const next = nextShownImages(shown, hrefs, keys);
  if (next !== shown) setShown(next);
  const changed = hrefs
    .flatMap((href) => {
      const tag = next.get(href)?.tag;
      return tag ? [`${tag} ${href}`] : [];
    })
    .join("\n");
  return useMemo(() => {
    if (!changed) return markdown;
    const revisions = new Map(
      changed.split("\n").map((line) => {
        const space = line.indexOf(" ");
        return [line.slice(space + 1), line.slice(0, space)] as const;
      }),
    );
    return markdownWithImageRevisions(markdown, revisions);
  }, [markdown, changed]);
}
