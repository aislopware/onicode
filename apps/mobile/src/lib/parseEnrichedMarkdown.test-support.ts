import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface EnrichedMarkdownAstNode {
  type: string;
  content?: string;
  attributes?: Record<string, string>;
  children?: EnrichedMarkdownAstNode[];
}

const require = NodeModule.createRequire(import.meta.url);
const packageJsonPath = require.resolve("react-native-enriched-markdown/package.json");
const packageRoot = NodePath.dirname(packageJsonPath);
const packageJson = require(packageJsonPath) as { readonly exports?: unknown };
// Upstream v1.2+ restricts package exports to the public entry and emits ESM .js specifiers;
// earlier tarballs (1.2.0-oni.34) omit `exports` and emit extensionless `./wasm/md4c`, so Vitest resolves src/.
const parserModuleSpecifier = packageJson.exports
  ? NodeURL.pathToFileURL(NodePath.join(packageRoot, "lib/module/web/parseMarkdown.js")).href
  : NodePath.join(packageRoot, "src/web/parseMarkdown.ts");

let parserModulePromise: Promise<{
  parseMarkdown: (
    markdown: string,
    flags?: Record<string, boolean>,
  ) => Promise<EnrichedMarkdownAstNode>;
}> | null = null;

export async function parseEnrichedMarkdown(
  markdown: string,
  flags?: Record<string, boolean>,
): Promise<EnrichedMarkdownAstNode> {
  parserModulePromise ??= import(parserModuleSpecifier);
  return (await parserModulePromise).parseMarkdown(markdown, flags);
}
