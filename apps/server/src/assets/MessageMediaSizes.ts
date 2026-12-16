import type { OrchestrationV2MessageMediaSizes } from "@onicode/contracts";
import { classifyMarkdownImageSource, markdownImageSizeKey } from "@onicode/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { NetworkPathReachedBy } from "../workspace/networkLinks.ts";
import { HEADER_IMAGE_EXTENSIONS, readImageDimensionsFromHeader } from "./MediaFile.ts";

// Later images in a reply that embeds more size themselves as their asset URLs arrive.
const MESSAGE_MEDIA_SIZES_MAX = 32;

/**
 * Reads the pixel sizes of the local images a finished message embeds, resolving relative paths
 * the way clients do. Missing or unreadable files are left out.
 */
export const readMessageMediaSizes = Effect.fn("MessageMediaSizes.read")(function* (
  markdown: string,
  workspaceRoot: string,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const checkNetworkPath = yield* NetworkPathReachedBy;
  // Most replies embed no image; only those pay for the chat pipeline's parse.
  if (!/!\[|<img\b/i.test(markdown)) return undefined;
  const { chatMarkdownImageSources } = yield* Effect.promise(
    () => import("@onicode/shared/markdownPipeline"),
  );
  // The renderer's own parse, so escapes, character references and theme variants key as clients see them.
  const files = [...new Set(chatMarkdownImageSources(markdown))]
    .flatMap((destination) => {
      const source = classifyMarkdownImageSource(destination, workspaceRoot);
      return source._tag === "WorkspaceFile" &&
        HEADER_IMAGE_EXTENSIONS.has(path.extname(source.path).toLowerCase())
        ? [{ key: markdownImageSizeKey(destination), path: source.path }]
        : [];
    })
    .slice(0, MESSAGE_MEDIA_SIZES_MAX);
  if (files.length === 0) return undefined;
  const read = yield* Effect.forEach(
    files,
    (file) =>
      // The reader refuses non-canonical paths (`./`, symlinks); asset URLs resolve them first too.
      // Guard against symlinks/junctions leading to a UNC share before calling realPath, which
      // triggers automatic SMB/NTLM authentication on Windows.
      toHostDrivePath(file.path).pipe(
        Effect.flatMap((hostPath) =>
          Effect.promise(() =>
            checkNetworkPath(path, hostPath, { allowedRoot: workspaceRoot }),
          ).pipe(
            Effect.flatMap((reached) =>
              reached !== null ? Effect.succeed(null) : fileSystem.realPath(hostPath),
            ),
          ),
        ),
        Effect.flatMap((canonicalPath) =>
          canonicalPath === null
            ? Effect.succeed(null)
            : readImageDimensionsFromHeader(canonicalPath),
        ),
        Effect.map((size) => (size === null ? [] : [[file.key, size] as const])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 4 },
  );
  const entries = read.flat();
  const sizes: OrchestrationV2MessageMediaSizes | undefined =
    entries.length === 0 ? undefined : Object.fromEntries(entries);
  return sizes;
});
