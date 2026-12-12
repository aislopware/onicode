// oxlint-disable effecttsgo/node-builtin-import -- prepares isolated temp sandbox directories and spawns eval CLIs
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
// `/tmp` too, so concurrent samples and later runs never share a world's temp files; a sandbox's
// own `/tmp/oni-eval-…` spelling is already mapped.
const FAKE_ROOTS =
  /(?<![\w./-])\/(?:home\/[\w.-]+|Users\/(?:user|dev)|etc|tmp(?!\/oni-eval-))(?=\/|\b|$)/g;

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

// Onicode's typings folder is the same for every thread of an install, and run_code's description
// names it: one folder per eval process keeps that description, and the prompt cache, the same
// across its samples, and holds only this build's typings, as Onicode's own folder does.
const SHARED_DOCS = "/home/user/.onicode/userdata/code-mode-docs";
const sharedRoots = new Set<string>();
const sharedRoot = (base: string) => {
  const shared = NodePath.join(base, `oni-eval-shared-${process.pid}`);
  if (!sharedRoots.has(shared)) {
    sharedRoots.add(shared);
    process.once("exit", () => NodeFS.rmSync(shared, { recursive: true, force: true }));
  }
  return shared;
};

export const makeSandbox = (base = TMP_BASE): Sandbox => {
  const root = NodePath.join(base, `oni-eval-${NodeCrypto.randomBytes(5).toString("hex")}`);
  const shared = sharedRoot(base);
  NodeFS.mkdirSync(root, { recursive: true });
  const aliases = [root, shared].flatMap((dir) => [dir, dir.replace(/^\/private\/tmp\//, "/tmp/")]);
  return {
    root,
    toSandbox: (value) =>
      value.replaceAll(
        FAKE_ROOTS,
        (fake, at: number, text: string) =>
          `${text.startsWith(SHARED_DOCS, at) ? shared : root}${fake}`,
      ),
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
export const writeFiles = (cwd: string, files: Readonly<Record<string, string | Uint8Array>>) => {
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
