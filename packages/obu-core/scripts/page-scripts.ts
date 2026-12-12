// oxlint-disable effecttsgo/node-builtin-import -- build-time generator reading page-js assets and syntax-checking with node:vm.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";

const packageDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const pageJsDir = NodePath.join(packageDir, "src", "page-js");
const generatedPath = NodePath.join(packageDir, "src", "pageScripts.generated.ts");

const SITE_ADAPTER_KEYS = [
  "adaptersReddit",
  "adaptersX",
  "adaptersHn",
  "adaptersGithub",
  "adaptersYoutube",
  "adaptersSearch",
  "adaptersStackexchange",
  "adaptersWikipedia",
  "adaptersAmazon",
  "adaptersPackages",
] as const;

const PAGE_PREAMBLE_KEYS = [
  "pageVisFn",
  "pageLabelProxy",
  "pageStateFn",
  "pageEscFn",
  "pageRoleFn",
  "pageLabelCache",
  "pageNameFn",
  "pageLandmarkFn",
  "pageCtxFn",
  "pageDeepAll",
  "pageFnvFn",
  "pageNcFn",
] as const;

// Partial fragments (unbalanced IIFE head/tail or function-body returns) and
// placeholder templates only parse once assembled into their runtime wrapper.
const FRAGMENT_OR_TEMPLATE_KEYS = new Set<string>([
  "actionInspect",
  ...SITE_ADAPTER_KEYS,
  "pageContentText",
  "pageMarkdown",
  "stealthCore",
  "stealthLocaleOverride",
  "stealthTail",
  "toolsAutoExtract",
  "toolsTemplateExtract",
]);

const STANDALONE_EXPRESSION_KEYS = [
  "actionUploadReadback",
  "pageDetectBlock",
  "pageExtractBasic",
  "toolsDetectPager",
] as const;

const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const replaceLiteral = (source: string, token: string, value: string): string =>
  source.replaceAll(token, () => value);

const escapeAsciiString = (value: string): string =>
  JSON.stringify(value).replace(/[^\x20-\x7e]/gu, (char) => {
    let escaped = "";
    for (let i = 0; i < char.length; i++) {
      escaped += `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`;
    }
    return escaped;
  });

const pathToScriptKey = (relPath: string): string => {
  const withoutExt = relPath.replace(/\.js$/u, "");
  const rawWords = withoutExt
    .split("/")
    .flatMap((segment) => segment.split(/[_-]+/u))
    .filter((word) => word.length > 0);
  if (rawWords.length === 0) {
    throw new Error(`Cannot derive script key from path: ${relPath}`);
  }
  // Avoid redundant prefixes like `stealth/stealth_core.js` -> `stealthStealthCore`.
  const words = rawWords.length >= 2 && rawWords[0] === rawWords[1] ? rawWords.slice(1) : rawWords;
  const key = words
    .map((word, index) => (index === 0 ? word : `${word[0]!.toUpperCase()}${word.slice(1)}`))
    .join("");
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/u.test(key)) {
    throw new Error(`Derived invalid identifier "${key}" from path: ${relPath}`);
  }
  return key;
};

const collectJsPaths = (rootDir: string, currentDir = rootDir): ReadonlyArray<string> => {
  const results: Array<string> = [];
  const entries = NodeFS.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    compareAscii(a.name, b.name),
  );
  for (const entry of entries) {
    const fullPath = NodePath.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      for (const nested of collectJsPaths(rootDir, fullPath)) {
        results.push(nested);
      }
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      const relPath = NodePath.relative(rootDir, fullPath).split(NodePath.sep).join("/");
      results.push(relPath);
    }
  }
  return results;
};

const compileScript = (label: string, source: string): void => {
  try {
    void new NodeVM.Script(source, { filename: `${label}.js` });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JS syntax in ${label}: ${detail}`, { cause: error });
  }
};

// Matches `cdp/reader` wrapping (`return (\n<expr>\n);`) so expression scripts never fall back.
const compileExpression = (label: string, source: string): void => {
  compileScript(label, `(${source}\n)`);
};

const assertNoPlaceholders = (label: string, source: string): void => {
  const match = /__[A-Z0-9_]+__/u.exec(source);
  if (match !== null) {
    throw new Error(`Unresolved placeholder ${match[0]} in ${label}`);
  }
};

const requireScript = (scripts: Readonly<Record<string, string>>, key: string): string => {
  const source = scripts[key];
  if (source === undefined || source.length === 0) {
    throw new Error(`Missing or empty page script: ${key}`);
  }
  return source;
};

export const computePageScriptsSha256 = (scripts: Readonly<Record<string, string>>): string => {
  const hash = NodeCrypto.createHash("sha256");
  const keys = Object.keys(scripts).sort(compareAscii);
  for (const key of keys) {
    hash.update(key);
    hash.update("\0");
    hash.update(scripts[key] ?? "");
    hash.update("\0");
  }
  return hash.digest("hex");
};

export const assemblePagePreamble = (scripts: Readonly<Record<string, string>>): string => {
  let out = "const sel='a[href],button,input';";
  for (const key of PAGE_PREAMBLE_KEYS) {
    out += requireScript(scripts, key);
  }
  return out;
};

export const assembleStealthScript = (
  scripts: Readonly<Record<string, string>>,
  options: { readonly full: boolean },
): string => {
  const parts = [requireScript(scripts, "stealthCore")];
  if (options.full) {
    parts.push(
      requireScript(scripts, "stealthRtcPatch"),
      requireScript(scripts, "stealthMediaPatch"),
      requireScript(scripts, "stealthPermissionsPatch"),
      requireScript(scripts, "stealthLocaleOverride"),
      requireScript(scripts, "stealthNoise"),
    );
  }
  parts.push(requireScript(scripts, "stealthTail"));
  let assembled = parts.join("");
  assembled = replaceLiteral(assembled, "__SEED__", "7");
  assembled = replaceLiteral(
    assembled,
    "__PROXY_HELPERS__",
    requireScript(scripts, "stealthProxyHelpers"),
  );
  if (options.full) {
    assembled = replaceLiteral(assembled, "__LOCALE__", "en-US");
    assembled = replaceLiteral(assembled, "__LOCALE_BASE__", "en");
  }
  return assembled;
};

export const assembleAutoExtractScript = (
  scripts: Readonly<Record<string, string>>,
  postMarker: boolean,
): string => {
  const adapters = `${SITE_ADAPTER_KEYS.map((key) => requireScript(scripts, key)).join("\n")}\n`;
  let assembled = requireScript(scripts, "toolsAutoExtract");
  assembled = replaceLiteral(assembled, "__SITE_ADAPTERS__", adapters);
  assembled = replaceLiteral(
    assembled,
    "__JSONLD_FALLBACK__",
    requireScript(scripts, "adaptersJsonld"),
  );
  assembled = replaceLiteral(assembled, "__LIMIT__", "50");
  assembled = replaceLiteral(assembled, "__POST_MARKER__", postMarker ? "true" : "false");
  return assembled;
};

export const validatePageScripts = (scripts: Readonly<Record<string, string>>): void => {
  const keys = Object.keys(scripts).sort(compareAscii);
  if (keys.length === 0) {
    throw new Error("No page scripts found under src/page-js");
  }

  for (const key of keys) {
    const source = requireScript(scripts, key);
    if (!FRAGMENT_OR_TEMPLATE_KEYS.has(key)) {
      compileScript(key, source);
    }
  }

  for (const key of STANDALONE_EXPRESSION_KEYS) {
    compileExpression(key, requireScript(scripts, key));
  }

  const minimalStealth = assembleStealthScript(scripts, { full: false });
  assertNoPlaceholders("stealth:minimal", minimalStealth);
  compileScript("stealth:minimal", minimalStealth);

  const fullStealth = assembleStealthScript(scripts, { full: true });
  assertNoPlaceholders("stealth:full", fullStealth);
  compileScript("stealth:full", fullStealth);

  const workerStealth = [
    requireScript(scripts, "stealthProxyHelpers"),
    "try{if(typeof WorkerNavigator!=='undefined'){var _wl='en-US';}}catch(e){}",
  ].join("\n");
  compileScript("stealth:worker", workerStealth);

  const localeStandalone = replaceLiteral(
    replaceLiteral(requireScript(scripts, "stealthLocaleOverride"), "__LOCALE__", "en-US"),
    "__LOCALE_BASE__",
    "en",
  );
  assertNoPlaceholders("stealthLocaleOverride", localeStandalone);
  compileScript("stealthLocaleOverride", localeStandalone);

  const preamble = assemblePagePreamble(scripts);
  compileExpression("page:capture", `(()=>{${preamble}return deepAll(document,sel).length;})()`);
  compileExpression(
    "page:outline",
    `(()=>{${preamble}${requireScript(scripts, "pageReadTree")}return typeof walkReadTree;})()`,
  );

  const contentText = replaceLiteral(
    requireScript(scripts, "pageContentText"),
    "__BUDGET__",
    "8000",
  );
  assertNoPlaceholders("pageContentText", contentText);
  compileExpression("pageContentText", contentText);

  const markdownWhole = replaceLiteral(
    replaceLiteral(
      replaceLiteral(requireScript(scripts, "pageMarkdown"), "__BUDGET__", "8000"),
      "__SCOPE_FLAG__",
      "false",
    ),
    "__SCOPE_MAIN__",
    "findMain(document)",
  );
  assertNoPlaceholders("pageMarkdown:whole", markdownWhole);
  compileExpression("pageMarkdown:whole", markdownWhole);

  const markdownScoped = replaceLiteral(
    replaceLiteral(
      replaceLiteral(requireScript(scripts, "pageMarkdown"), "__BUDGET__", "3000"),
      "__SCOPE_FLAG__",
      "true",
    ),
    "__SCOPE_MAIN__",
    `(function(){${preamble}return deepAll(document,sel)[0]||null;})()`,
  );
  assertNoPlaceholders("pageMarkdown:scoped", markdownScoped);
  compileExpression("pageMarkdown:scoped", markdownScoped);

  compileExpression(
    "pageExtractBasic:call",
    `${requireScript(scripts, "pageExtractBasic")}("links", 50)`,
  );
  compileExpression(
    "actionInspect:wrapped",
    `(function(mode,n,lp){${requireScript(scripts, "actionInspect")}})`,
  );

  for (const key of SITE_ADAPTER_KEYS) {
    const adapter = replaceLiteral(
      replaceLiteral(requireScript(scripts, key), "__LIMIT__", "50"),
      "__POST_MARKER__",
      "true",
    );
    assertNoPlaceholders(key, adapter);
    compileExpression(`${key}:wrapped`, `(function(){${adapter}})`);
  }

  for (const postMarker of [true, false]) {
    const autoExtract = assembleAutoExtractScript(scripts, postMarker);
    const label = `toolsAutoExtract:postMarker=${String(postMarker)}`;
    assertNoPlaceholders(label, autoExtract);
    compileExpression(label, autoExtract);
  }

  const templateExtract = replaceLiteral(
    requireScript(scripts, "toolsTemplateExtract"),
    "__LISTS__",
    "__obu_meta:{cross:st.cross,budget:st.hit,omitted:st.om}",
  );
  assertNoPlaceholders("toolsTemplateExtract", templateExtract);
  compileExpression("toolsTemplateExtract", templateExtract);
};

export const buildPageScripts = (): {
  readonly scripts: Readonly<Record<string, string>>;
  readonly sha256: string;
} => {
  const relPaths = collectJsPaths(pageJsDir);
  const byKey = new Map<string, { readonly relPath: string; readonly source: string }>();

  for (const relPath of relPaths) {
    const key = pathToScriptKey(relPath);
    const existing = byKey.get(key);
    if (existing !== undefined) {
      throw new Error(`Duplicate page script key "${key}" from ${existing.relPath} and ${relPath}`);
    }
    const source = NodeFS.readFileSync(NodePath.join(pageJsDir, relPath), "utf8");
    byKey.set(key, { relPath, source });
  }

  const sortedKeys = [...byKey.keys()].sort(compareAscii);
  const scripts: Record<string, string> = {};
  for (const key of sortedKeys) {
    scripts[key] = byKey.get(key)!.source;
  }

  validatePageScripts(scripts);
  return { scripts, sha256: computePageScriptsSha256(scripts) };
};

export const renderGenerated = (bundle: {
  readonly scripts: Readonly<Record<string, string>>;
  readonly sha256: string;
}): string => {
  const keys = Object.keys(bundle.scripts).sort(compareAscii);
  const lines = [
    "// Generated by `vp run obu:scripts` from src/page-js/**/*.js. Do not edit.",
    "",
    "export const PAGE_SCRIPTS = {",
  ];
  for (const key of keys) {
    lines.push(`  ${key}: ${escapeAsciiString(bundle.scripts[key]!)},`);
  }
  lines.push(
    "} as const;",
    "",
    "export type PageScriptName = keyof typeof PAGE_SCRIPTS;",
    "",
    `export const PAGE_SCRIPTS_SHA256 = ${escapeAsciiString(bundle.sha256)};`,
    "",
  );
  return lines.join("\n");
};

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const unknown = args.filter((arg) => arg !== "--check");
  if (unknown.length > 0) {
    process.stderr.write(`Unknown argument(s): ${unknown.join(", ")}\n`);
    process.exitCode = 1;
  } else {
    const bundle = buildPageScripts();
    const rendered = renderGenerated(bundle);
    if (checkOnly) {
      const current = NodeFS.existsSync(generatedPath)
        ? NodeFS.readFileSync(generatedPath, "utf8")
        : undefined;
      if (current !== rendered) {
        process.stderr.write(
          `${generatedPath} is out of date; run \`vp run obu:scripts\` to regenerate.\n`,
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(
          `${generatedPath}: up to date (${Object.keys(bundle.scripts).length} scripts, sha256 ${bundle.sha256})\n`,
        );
      }
    } else {
      NodeFS.writeFileSync(generatedPath, rendered, "utf8");
      process.stdout.write(
        `${generatedPath}: ${Object.keys(bundle.scripts).length} scripts, sha256 ${bundle.sha256}\n`,
      );
    }
  }
}
