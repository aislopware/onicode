// @effect-diagnostics nodeBuiltinImport:off
/**
 * A per-sample directory that stands in for the case's machine when a real CLI runs the agent.
 * Case paths under the fake homes become real paths inside it, and everything the agent did is
 * mapped back before grading, so cases and graders stay the ones the API runner uses.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The homes and system directories cases use. Whole path segments only, never inside a longer name.
const FAKE_ROOTS = /(?<![\w./-])\/(?:home\/[\w.-]+|Users\/(?:user|dev)|etc)(?=\/|\b|$)/g;

export interface Sandbox {
  /** `/private/tmp/oni-eval-…` on macOS, which resolves `/tmp` there, so CLIs report this spelling. */
  readonly root: string;
  readonly toSandbox: (value: string) => string;
  readonly fromSandbox: (value: string) => string;
  /** Whether an absolute path stays inside the sandbox. */
  readonly contains: (path: string) => boolean;
}

const TMP_BASE = NodeFS.existsSync("/private/tmp")
  ? "/private/tmp"
  : NodeFS.realpathSync(NodeOS.tmpdir());

export const makeSandbox = (base = TMP_BASE): Sandbox => {
  const root = NodePath.join(base, `oni-eval-${NodeCrypto.randomBytes(5).toString("hex")}`);
  NodeFS.mkdirSync(root, { recursive: true });
  const aliases = [root, root.replace(/^\/private\/tmp\//, "/tmp/")];
  return {
    root,
    toSandbox: (value) => value.replaceAll(FAKE_ROOTS, (fake) => `${root}${fake}`),
    fromSandbox: (value) => aliases.reduce((text, alias) => text.replaceAll(alias, ""), value),
    contains: (path) => {
      const resolved = NodePath.resolve(path);
      return aliases.some((alias) => resolved === alias || resolved.startsWith(`${alias}/`));
    },
  };
};

/** Maps every string inside a JSON-like value. */
export const mapStrings = (value: unknown, map: (text: string) => string): unknown => {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]),
    );
  }
  return value;
};

/** Writes files given by (already sandboxed) absolute path or a path relative to `cwd`. */
export const writeFiles = (cwd: string, files: Readonly<Record<string, string>>) => {
  for (const [path, contents] of Object.entries(files)) {
    if (path.startsWith("~")) continue;
    const target = NodePath.resolve(cwd, path);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, contents);
  }
};

/** Claude Code's Read numbering (`cat -n`), removed to get the file's own text back. */
export const stripLineNumbers = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*\d+\t/, ""))
    .join("\n");

export const removeSandbox = (sandbox: Sandbox) =>
  NodeFS.rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
