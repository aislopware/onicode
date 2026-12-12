#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Standalone Homebrew formula renderer runs outside the Effect runtime.
// oxlint-disable effecttsgo/global-console -- Standalone CLI renderer prints status to stdout/stderr.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface HomebrewFormulaParams {
  readonly tag: string;
  readonly repo?: string | undefined;
  readonly shaDarwinArm64: string;
  readonly shaDarwinX64: string;
  readonly shaLinuxArm64: string;
  readonly shaLinuxX64: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

const assertSha256 = (label: string, value: string): string => {
  const clean = value.trim().toLowerCase();
  if (!SHA256_RE.test(clean)) {
    throw new Error(`Invalid SHA-256 checksum for ${label}: '${value}'`);
  }
  return clean;
};

export const normalizeFormulaVersion = (tag: string): string => {
  const trimmed = tag.trim();
  const stripped = trimmed.replace(/^farm-v/, "").replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.+-]+)?$/.test(stripped)) {
    throw new Error(`Invalid release tag '${tag}' (expected e.g. farm-v0.5.0)`);
  }
  return stripped;
};

export const parseSha256Sums = (content: string): ReadonlyMap<string, string> => {
  const out = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match === null) continue;
    const sha = match[1]!.toLowerCase();
    const file = NodePath.basename(match[2]!.trim());
    out.set(file, sha);
  }
  return out;
};

export const renderHomebrewFormula = (template: string, params: HomebrewFormulaParams): string => {
  const version = normalizeFormulaVersion(params.tag);
  const repo = (params.repo ?? "aislopware/onicode").trim();
  if (repo.length === 0 || !repo.includes("/")) {
    throw new Error(`Invalid GitHub repository '${repo}' (expected owner/name)`);
  }

  const replacements: Readonly<Record<string, string>> = {
    "@REPO@": repo,
    "@VERSION@": version,
    "@TAG@": params.tag.trim(),
    "@SHA_DARWIN_ARM64@": assertSha256("darwin-arm64", params.shaDarwinArm64),
    "@SHA_DARWIN_X64@": assertSha256("darwin-x64", params.shaDarwinX64),
    "@SHA_LINUX_ARM64@": assertSha256("linux-arm64", params.shaLinuxArm64),
    "@SHA_LINUX_X64@": assertSha256("linux-x64", params.shaLinuxX64),
  };

  let rendered = template;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(token, value);
  }
  const leftover = rendered.match(/@[A-Z0-9_]+@/);
  if (leftover !== null) {
    throw new Error(`Unreplaced template placeholder: ${leftover[0]}`);
  }
  return rendered;
};

const runCliMain = (argv: ReadonlyArray<string>): void => {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  let tag: string | undefined;
  let repo = "aislopware/onicode";
  let sha256SumsPath: string | undefined;
  let templatePath = NodePath.join(here, "farm.rb.in");
  let outPath: string | undefined;
  let shaDarwinArm64: string | undefined;
  let shaDarwinX64: string | undefined;
  let shaLinuxArm64: string | undefined;
  let shaLinuxX64: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (flag: string): string => {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`Flag ${flag} requires a value`);
      i += 1;
      return val;
    };
    switch (arg) {
      case "--tag":
        tag = next(arg);
        break;
      case "--repo":
        repo = next(arg);
        break;
      case "--sha256sums":
        sha256SumsPath = next(arg);
        break;
      case "--template":
        templatePath = next(arg);
        break;
      case "--out":
        outPath = next(arg);
        break;
      case "--sha-darwin-arm64":
        shaDarwinArm64 = next(arg);
        break;
      case "--sha-darwin-x64":
        shaDarwinX64 = next(arg);
        break;
      case "--sha-linux-arm64":
        shaLinuxArm64 = next(arg);
        break;
      case "--sha-linux-x64":
        shaLinuxX64 = next(arg);
        break;
      default:
        throw new Error(`Unknown option '${arg}'`);
    }
  }

  if (tag === undefined) {
    throw new Error("Missing required flag --tag (e.g. --tag farm-v0.5.0)");
  }
  if (sha256SumsPath !== undefined) {
    const sums = parseSha256Sums(NodeFS.readFileSync(sha256SumsPath, "utf8"));
    shaDarwinArm64 ??= sums.get("farm-aarch64-apple-darwin.tar.gz");
    shaDarwinX64 ??= sums.get("farm-x86_64-apple-darwin.tar.gz");
    shaLinuxArm64 ??= sums.get("farm-aarch64-unknown-linux-gnu.tar.gz");
    shaLinuxX64 ??= sums.get("farm-x86_64-unknown-linux-gnu.tar.gz");
  }

  if (
    shaDarwinArm64 === undefined ||
    shaDarwinX64 === undefined ||
    shaLinuxArm64 === undefined ||
    shaLinuxX64 === undefined
  ) {
    throw new Error(
      "Missing one or more platform SHA-256 checksums (pass --sha256sums or --sha-<platform> flags)",
    );
  }

  const template = NodeFS.readFileSync(templatePath, "utf8");
  const rendered = renderHomebrewFormula(template, {
    tag,
    repo,
    shaDarwinArm64,
    shaDarwinX64,
    shaLinuxArm64,
    shaLinuxX64,
  });

  if (outPath !== undefined) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(outPath)), { recursive: true });
    NodeFS.writeFileSync(outPath, rendered, "utf8");
    console.error(`rendered Homebrew formula to ${outPath}`);
  } else {
    process.stdout.write(rendered);
  }
};

const isDirectEntry = (): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return NodePath.resolve(entry) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
};

if (isDirectEntry()) {
  try {
    runCliMain(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
