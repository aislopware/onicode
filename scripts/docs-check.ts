import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

const LINK_CHECK_FILES = ["AGENTS.md", "docs/README.md", "SECURITY.md"] as const;
const LINK_CHECK_DIRS = ["docs/operations"] as const;
const INDEXED_DIRS = ["docs/operations"] as const;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g;

const isExternalHref = (href: string) =>
  /^(?:https?:|mailto:|sidecar:|conversation:|file:)/i.test(href);

export const checkDocs = Effect.fn("docsCheck.checkDocs")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const errors: Array<string> = [];

  const filesToCheck: Array<string> = [...LINK_CHECK_FILES];
  for (const dirRel of LINK_CHECK_DIRS) {
    const absDir = path.join(root, dirRel);
    if (!(yield* fs.exists(absDir))) continue;
    const entries = yield* fs.readDirectory(absDir);
    for (const entry of entries.sort()) {
      if (entry.endsWith(".md")) filesToCheck.push(`${dirRel}/${entry}`);
    }
  }

  for (const relativeFile of filesToCheck) {
    const absFile = path.join(root, relativeFile);
    if (!(yield* fs.exists(absFile))) continue;
    const text = yield* fs.readFileString(absFile);
    const dir = path.dirname(absFile);
    for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
      const rawHref = match[1];
      if (!rawHref || isExternalHref(rawHref) || rawHref.startsWith("#")) continue;
      const target = rawHref.startsWith("/")
        ? path.join(root, rawHref.slice(1))
        : path.resolve(dir, rawHref);
      if (!(yield* fs.exists(target))) {
        errors.push(`${relativeFile}: broken link -> ${rawHref}`);
      }
    }
  }

  const docsReadmePath = path.join(root, "docs/README.md");
  if (yield* fs.exists(docsReadmePath)) {
    const readmeText = yield* fs.readFileString(docsReadmePath);
    for (const dirRel of INDEXED_DIRS) {
      const absDir = path.join(root, dirRel);
      if (!(yield* fs.exists(absDir))) continue;
      const entries = yield* fs.readDirectory(absDir);
      const subDir = path.basename(dirRel);
      for (const entry of entries.sort()) {
        if (!entry.endsWith(".md")) continue;
        const expectedHref = `${subDir}/${entry}`;
        if (!readmeText.includes(`(${expectedHref})`)) {
          errors.push(`docs/README.md: missing index entry for docs/${expectedHref}`);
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
).pipe(Command.withDescription("Verify relative links and docs/README.md index completeness."));

if (import.meta.main) {
  Command.run(docsCheckCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
