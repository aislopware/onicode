#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node build script runs outside the Effect runtime.
// oxlint-disable effecttsgo/global-console -- Standalone build script logs build metadata to stdout/stderr.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const SUPPORTED_TARGETS = [
  "bun-darwin-arm64",
  "bun-darwin-x64",
  "bun-linux-x64",
  "bun-linux-x64-baseline",
  "bun-linux-x64-musl",
  "bun-linux-arm64",
  "bun-windows-x64",
] as const;

type SupportedTarget = (typeof SUPPORTED_TARGETS)[number];

const TARGET_SET = new Set<string>(SUPPORTED_TARGETS);

interface BuildCliOptions {
  readonly target?: SupportedTarget | undefined;
  readonly out?: string | undefined;
  readonly version?: string | undefined;
  readonly sha?: string | undefined;
}

const usage = (): string =>
  [
    "Usage: node scripts/build-farm.ts [options]",
    "",
    "Options:",
    `  --target <target>    Cross-compile target (${SUPPORTED_TARGETS.join(", ")})`,
    "  --out <path>         Output binary path (default: apps/farm/dist/farm[-<target>])",
    "  --version <ver>      Inject FARM_VERSION (default: apps/farm/package.json version)",
    "  --sha <sha>          Inject FARM_GIT_SHA (default: git rev-parse --short=12 HEAD)",
    "  -h, --help           Show this help",
  ].join("\n");

const parseArgs = (argv: ReadonlyArray<string>): BuildCliOptions => {
  let target: SupportedTarget | undefined;
  let out: string | undefined;
  let version: string | undefined;
  let sha: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    }
    const readNext = (flag: string): string => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`Flag ${flag} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--target") {
      const raw = readNext("--target");
      if (!TARGET_SET.has(raw)) {
        throw new Error(
          `Unsupported target '${raw}'. Supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
        );
      }
      target = raw as SupportedTarget;
    } else if (arg.startsWith("--target=")) {
      const raw = arg.slice("--target=".length);
      if (!TARGET_SET.has(raw)) {
        throw new Error(
          `Unsupported target '${raw}'. Supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
        );
      }
      target = raw as SupportedTarget;
    } else if (arg === "--out") {
      out = readNext("--out");
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--version") {
      version = readNext("--version");
    } else if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
    } else if (arg === "--sha") {
      sha = readNext("--sha");
    } else if (arg.startsWith("--sha=")) {
      sha = arg.slice("--sha=".length);
    } else {
      throw new Error(`Unknown argument '${arg}'`);
    }
  }

  return { target, out, version, sha };
};

const readFarmPackageVersion = (repoRoot: string): string => {
  try {
    const raw = NodeFS.readFileSync(
      NodePath.join(repoRoot, "apps", "farm", "package.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { readonly version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to default version when package.json cannot be read.
  }
  return "0.5.0";
};

const readGitSha = (repoRoot: string): string => {
  const res = NodeChildProcess.spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }
  return "dev";
};

const resolveBunBinary = (repoRoot: string): string => {
  // oxlint-disable-next-line onicode/no-global-process-runtime -- Build script detects Windows executable suffix for local bun binary.
  const exe = process.platform === "win32" ? "bun.exe" : "bun";
  const candidates = [
    NodePath.join(repoRoot, "apps", "farm", "node_modules", ".bin", exe),
    NodePath.join(repoRoot, "node_modules", ".bin", exe),
  ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return "bun";
};

const sha256File = (filePath: string): string => {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
};

const formatSizeMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

function main(): void {
  const scriptDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const repoRoot = NodePath.resolve(scriptDir, "..");
  const opts = parseArgs(process.argv.slice(2));

  const version = (opts.version ?? readFarmPackageVersion(repoRoot))
    .replace(/^farm-v/, "")
    .replace(/^v/, "");
  const sha = opts.sha ?? readGitSha(repoRoot);
  const entryPath = NodePath.join(repoRoot, "apps", "farm", "src", "bin.ts");

  const isWindowsOut =
    opts.target === "bun-windows-x64" ||
    // oxlint-disable-next-line onicode/no-global-process-runtime -- Default output extension depends on host OS when --target is omitted.
    (opts.target === undefined && process.platform === "win32");
  const defaultName = opts.target !== undefined ? `farm-${opts.target}` : "farm";
  const rawOutPath =
    opts.out !== undefined
      ? NodePath.resolve(opts.out)
      : NodePath.join(
          repoRoot,
          "apps",
          "farm",
          "dist",
          isWindowsOut && !defaultName.endsWith(".exe") ? `${defaultName}.exe` : defaultName,
        );

  NodeFS.mkdirSync(NodePath.dirname(rawOutPath), { recursive: true });

  const bunBin = resolveBunBinary(repoRoot);
  const buildArgs: Array<string> = [
    "build",
    "--compile",
    "--minify",
    "--bytecode",
    "--format=esm",
    "--define",
    `__FARM_VERSION__=${JSON.stringify(version)}`,
    "--define",
    `__FARM_GIT_SHA__=${JSON.stringify(sha)}`,
  ];
  if (opts.target !== undefined) {
    buildArgs.push(`--target=${opts.target}`);
  }
  buildArgs.push(entryPath, "--outfile", rawOutPath);

  console.error(
    `[build-farm] compiling ${opts.target ?? "host"} (version=${version}, sha=${sha}) via ${bunBin}`,
  );
  const res = NodeChildProcess.spawnSync(bunBin, buildArgs, {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (res.error !== undefined) {
    throw new Error(`Failed to spawn '${bunBin}': ${res.error.message}`);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  const stat = NodeFS.statSync(rawOutPath);
  const checksum = sha256File(rawOutPath);
  console.log(`path:   ${rawOutPath}`);
  console.log(`size:   ${stat.size} bytes (${formatSizeMiB(stat.size)})`);
  console.log(`sha256: ${checksum}`);
}

try {
  main();
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
