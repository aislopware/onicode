// oxlint-disable effecttsgo/node-builtin-import -- Build-time bundler script over files and temp directories.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { build } from "vite-plus/pack";

const packageDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const defaultOutPath = NodePath.join(packageDir, "dist", "obu-worker.mjs");
const BUILTIN_MODULES = new Set<string>(NodeModule.builtinModules);

const isNodeBuiltin = (id: string): boolean => id.startsWith("node:") || BUILTIN_MODULES.has(id);

/** Fails if any character lies outside printable ASCII / whitespace (V8 Latin-1 fast path). */
export const assertAsciiSafe = (source: string): void => {
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code > 0x7f) {
      const snippet = source.slice(Math.max(0, i - 20), Math.min(source.length, i + 20));
      throw new Error(
        `Worker bundle contains non-ASCII character U+${code.toString(16).padStart(4, "0")} at offset ${i}: ${JSON.stringify(snippet)}`,
      );
    }
  }
};

const BUN_IMPORT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bfrom\s*["']bun:/u,
  /\bimport\s*\(\s*["']bun:/u,
  /\bimport\s*["']bun:/u,
  /\brequire\s*\(\s*["']bun:/u,
];

/** Fails if the emitted bundle references `bun:` (breaks Node SEA asset import scanning). */
export const assertNoBunImports = (source: string): void => {
  for (const pattern of BUN_IMPORT_PATTERNS) {
    const match = pattern.exec(source);
    if (match !== null) {
      throw new Error(`Worker bundle contains forbidden bun: import: ${match[0]}`);
    }
  }
};

/**
 * Extracts leading static ESM import specifiers emitted by Rolldown at the top of the bundle
 * and verifies every external import is a Node.js builtin.
 */
export const assertOnlyNodeImports = (source: string): void => {
  const leadingImportRe = /^(?:\s*(?:import\s+(?:[\s\S]*?\s+from\s+)?(["'])([^"']+)\1\s*;?))+/u;
  const header = leadingImportRe.exec(source)?.[0] ?? "";
  const specRe = /import\s+(?:[\s\S]*?\s+from\s+)?(["'])([^"']+)\1/gu;
  for (const match of header.matchAll(specRe)) {
    const specifier = match[2];
    if (specifier !== undefined && !isNodeBuiltin(specifier)) {
      throw new Error(
        `Worker bundle left non-builtin external import ${JSON.stringify(specifier)}; expected self-contained bundle`,
      );
    }
  }
};

export interface WorkerBundleResult {
  readonly outPath: string;
  readonly source: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Bundles `src/worker/main.ts` into one self-contained, minified, ASCII-safe ES2023 ESM file
 * with only `node:*` builtins external and zero `bun:` imports.
 */
export async function buildWorkerBundle(options?: {
  readonly outPath?: string;
}): Promise<WorkerBundleResult> {
  const outPath = NodePath.resolve(options?.outPath ?? defaultOutPath);
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-obu-worker-bundle-"));
  try {
    await build({
      config: false,
      cwd: packageDir,
      entry: { "obu-worker": "src/worker/main.ts" },
      outDir: tempDir,
      format: "esm",
      platform: "node",
      target: "es2023",
      minify: {
        compress: true,
        mangle: true,
        codegen: { asciiOnly: true, legalComments: "none" },
      },
      sourcemap: false,
      dts: false,
      clean: true,
      fixedExtension: true,
      hash: false,
      report: false,
      logLevel: "error",
      outputOptions: {
        charset: "ascii",
        codeSplitting: false,
      },
      deps: {
        alwaysBundle: (id: string) => !isNodeBuiltin(id),
        neverBundle: (id: string) => isNodeBuiltin(id),
        onlyBundle: false,
      },
    });

    const emitted = NodeFS.readdirSync(tempDir).filter(
      (name) => name.endsWith(".mjs") || name.endsWith(".js"),
    );
    if (emitted.length !== 1) {
      throw new Error(
        `Expected exactly 1 bundled worker file (no code splitting), found ${emitted.length}: ${emitted.join(", ")}`,
      );
    }

    const builtPath = NodePath.join(tempDir, emitted[0]!);
    const source = NodeFS.readFileSync(builtPath, "utf8");
    assertAsciiSafe(source);
    assertNoBunImports(source);
    assertOnlyNodeImports(source);

    const outDir = NodePath.dirname(outPath);
    NodeFS.mkdirSync(outDir, { recursive: true });
    const stagePath = NodePath.join(outDir, `.${NodePath.basename(outPath)}.${process.pid}.tmp`);
    try {
      NodeFS.writeFileSync(stagePath, source, "utf8");
      NodeFS.renameSync(stagePath, outPath);
    } catch (error) {
      NodeFS.rmSync(stagePath, { force: true });
      throw error;
    }

    const bytes = NodeBuffer.Buffer.byteLength(source, "utf8");
    const sha256 = NodeCrypto.createHash("sha256").update(source, "utf8").digest("hex");
    return { outPath, source, bytes, sha256 };
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

const parseCliArgs = (
  argv: ReadonlyArray<string>,
): { readonly outPath: string; readonly quiet: boolean } => {
  let outPath = defaultOutPath;
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value.length === 0) {
        throw new Error("--out requires a file path");
      }
      outPath = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (value.length === 0) throw new Error("--out requires a file path");
      outPath = value;
    } else if (arg === "--quiet") {
      quiet = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outPath, quiet };
};

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  void (async () => {
    try {
      const { outPath, quiet } = parseCliArgs(process.argv.slice(2));
      const result = await buildWorkerBundle({ outPath });
      if (!quiet) {
        process.stdout.write(`${result.outPath}: ${result.bytes} bytes, sha256 ${result.sha256}\n`);
      }
      process.exitCode = 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    }
  })();
}
