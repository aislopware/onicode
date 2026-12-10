import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { Command } from "effect/cli";

const LINK_CHECK_FILES = [
  "AGENTS.md",
  "CONTRIBUTING.md",
  "README.md",
  "SECURITY.md",
  "docs/README.md",
  "evals/README.md",
  "evals/mcp-tool-use/README.md",
  "apps/mobile/README.md",
] as const;
const LINK_CHECK_DIRS = ["docs/operations", "docs/user", ".agents/skills"] as const;
const INDEXED_DIRS = ["docs/operations"] as const;
const MARKDOWN_LINK_RE =
  /(?<!!)\[[^\]]+\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

const isExternalHref = (href: string) =>
  href.startsWith("//") || /^(?:https?:|mailto:|sidecar:|conversation:|file:)/i.test(href);

const stripFencedCode = (text: string): string => {
  const lines = text.split(/\r?\n/);
  const out: Array<string> = [];
  let activeFence: { char: string; len: number } | null = null;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch && fenceMatch[1]) {
      const char = fenceMatch[1][0]!;
      const len = fenceMatch[1].length;
      if (activeFence === null) {
        activeFence = { char, len };
        out.push("");
        continue;
      }
      if (activeFence.char === char && len >= activeFence.len) {
        activeFence = null;
        out.push("");
        continue;
      }
    }
    out.push(activeFence !== null ? "" : line);
  }
  return out.join("\n");
};

const stripMarkdownCode = (text: string): string =>
  stripFencedCode(text)
    .split("\n")
    .map((line) => line.replace(/(`+)([^`]|`(?!\1))*?\1/g, ""))
    .join("\n");

const githubSlug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, "")
    .replace(/\s+/g, "-");

const extractHeadingAnchors = (text: string): ReadonlySet<string> => {
  const stripped = stripFencedCode(text);
  const counts = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of stripped.split(/\r?\n/)) {
    const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!match || !match[1]) continue;
    const base = githubSlug(match[1]);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  for (const match of stripped.matchAll(
    /<(?:a|h[1-6]|div|section)[^>]*\s(?:id|name)=["']([^"']+)["']/gi,
  )) {
    if (match[1]) anchors.add(match[1].toLowerCase());
  }
  return anchors;
};

// Recursive directory helper inside docsCheck.checkDocs; untraced to avoid per-folder spans.
const collectMarkdownFiles = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  dirRel: string,
): Effect.fn.Return<Array<string>, PlatformError.PlatformError> {
  const absDir = path.join(root, dirRel);
  if (!(yield* fs.exists(absDir))) return [];
  const entries = (yield* fs.readDirectory(absDir)).sort();
  const result: Array<string> = [];
  for (const entry of entries) {
    const nextRel = `${dirRel}/${entry}`;
    const info = yield* fs.stat(path.join(root, nextRel));
    if (info.type === "Directory") {
      result.push(...(yield* collectMarkdownFiles(fs, path, root, nextRel)));
    } else if (entry.endsWith(".md")) {
      result.push(nextRel);
    }
  }
  return result;
});

export const checkDocs = Effect.fn("docsCheck.checkDocs")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const errors: Array<string> = [];
  const anchorCache = new Map<string, ReadonlySet<string>>();

  // Memoized per-target helper inside docsCheck.checkDocs; untraced to avoid per-link spans.
  const getAnchors = Effect.fnUntraced(function* (absPath: string) {
    const cached = anchorCache.get(absPath);
    if (cached) return cached;
    const content = yield* fs.readFileString(absPath);
    const anchors = extractHeadingAnchors(content);
    anchorCache.set(absPath, anchors);
    return anchors;
  });

  const filesSet = new Set<string>(LINK_CHECK_FILES);
  for (const dirRel of LINK_CHECK_DIRS) {
    for (const file of yield* collectMarkdownFiles(fs, path, root, dirRel)) {
      filesSet.add(file);
    }
  }

  for (const relativeFile of [...filesSet].sort()) {
    const absFile = path.join(root, relativeFile);
    if (!(yield* fs.exists(absFile))) continue;
    const rawText = yield* fs.readFileString(absFile);
    const stripped = stripMarkdownCode(rawText);
    const dir = path.dirname(absFile);

    for (const match of stripped.matchAll(MARKDOWN_LINK_RE)) {
      const rawDestination = (match[1] ?? match[2] ?? "").trim();
      if (!rawDestination || isExternalHref(rawDestination)) continue;
      const hashIndex = rawDestination.indexOf("#");
      const rawHref = hashIndex === -1 ? rawDestination : rawDestination.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? "" : rawDestination.slice(hashIndex + 1);
      const target =
        rawHref === ""
          ? absFile
          : rawHref.startsWith("/")
            ? path.join(root, rawHref.slice(1))
            : path.resolve(dir, rawHref);

      if (!(yield* fs.exists(target))) {
        errors.push(`${relativeFile}: broken link -> ${rawDestination}`);
        continue;
      }

      if (rawFragment !== "" && target.endsWith(".md")) {
        const targetInfo = yield* fs.stat(target);
        if (targetInfo.type === "File") {
          const anchors = yield* getAnchors(target);
          const normalizedFragment = decodeURIComponent(rawFragment).toLowerCase();
          if (!anchors.has(normalizedFragment)) {
            errors.push(`${relativeFile}: broken anchor -> ${rawDestination}`);
          }
        }
      }
    }
  }

  const docsReadmePath = path.join(root, "docs/README.md");
  if (yield* fs.exists(docsReadmePath)) {
    const readmeText = stripMarkdownCode(yield* fs.readFileString(docsReadmePath));
    const linkedTargets = new Set<string>();
    const docsDir = path.dirname(docsReadmePath);
    for (const match of readmeText.matchAll(MARKDOWN_LINK_RE)) {
      const rawDestination = (match[1] ?? match[2] ?? "").trim();
      if (!rawDestination || isExternalHref(rawDestination) || rawDestination.startsWith("#")) {
        continue;
      }
      const rawHref = rawDestination.split("#")[0] ?? "";
      const resolved = rawHref.startsWith("/")
        ? path.join(root, rawHref.slice(1))
        : path.resolve(docsDir, rawHref);
      linkedTargets.add(path.relative(root, resolved).replaceAll("\\", "/"));
    }

    for (const dirRel of INDEXED_DIRS) {
      const absDir = path.join(root, dirRel);
      if (!(yield* fs.exists(absDir))) continue;
      const entries = (yield* fs.readDirectory(absDir)).sort();
      for (const entry of entries) {
        if (!entry.endsWith(".md")) continue;
        const expectedRel = `${dirRel}/${entry}`;
        if (!linkedTargets.has(expectedRel)) {
          errors.push(`docs/README.md: missing index entry for ${expectedRel}`);
        }
      }
    }
  }

  return errors;
});

const docsCheckCommand = Command.make("docs-check", {}, () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = path.resolve(import.meta.dirname, "..");
    const errors = yield* checkDocs(root);
    if (errors.length === 0) {
      yield* Console.log("docs:check passed.");
      return;
    }
    for (const error of errors) yield* Console.error(error);
    process.exitCode = 1;
  }),
).pipe(
  Command.withDescription("Verify relative links, anchors, and docs/README.md index completeness."),
);

if (import.meta.main) {
  Command.run(docsCheckCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
