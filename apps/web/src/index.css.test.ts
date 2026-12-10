import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

const stripCssNonSelectors = (css: string) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, " "))
    .replace(/url\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\)/gi, (match) =>
      match.replace(/[^\r\n]/g, " "),
    )
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (match) => match.replace(/[^\r\n]/g, " "));

describe("web CSS theme selectors", () => {
  // Style dark mode via Tailwind's `@variant dark` / `dark:*` utilities backed by `@custom-variant dark`,
  // never raw `.dark` selectors in stylesheets (they break custom-theme specificity layering).
  it.layer(NodeServices.layer)("never uses raw .dark selectors outside @custom-variant", (it) => {
    it.effect("scans apps/web/src CSS files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const webSrc = path.resolve(import.meta.dirname);

        const collectCss = (
          dir: string,
        ): Effect.Effect<Array<string>, PlatformError.PlatformError> =>
          Effect.gen(function* () {
            const entries = yield* fs.readDirectory(dir);
            const files: Array<string> = [];
            for (const entry of entries) {
              const full = path.join(dir, entry);
              const info = yield* fs.stat(full);
              if (info.type === "Directory") {
                files.push(...(yield* collectCss(full)));
              } else if (entry.endsWith(".css")) {
                files.push(full);
              }
            }
            return files;
          });

        const violations: Array<string> = [];
        for (const file of yield* collectCss(webSrc)) {
          const stripped = stripCssNonSelectors(yield* fs.readFileString(file));
          const lines = stripped.split(/\r?\n/);
          lines.forEach((line, index) => {
            if (line.trimStart().startsWith("@custom-variant ")) return;
            if (/\.dark(?![\w-])/.test(line)) {
              violations.push(`${path.relative(webSrc, file)}:${index + 1}: ${line.trim()}`);
            }
          });
        }
        expect(violations).toEqual([]);
      }),
    );
  });
});
