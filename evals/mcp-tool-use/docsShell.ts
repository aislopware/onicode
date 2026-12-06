// @effect-diagnostics nodeBuiltinImport:off - Runs allowlisted read-only commands over real typings files.
/**
 * Shell reads of run_code's typings get the real files, not the simulator's guess: a command that
 * only reads under the typings directory runs on a private copy of it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const READERS = new Set(["cat", "head", "tail", "sed", "grep", "ls", "wc", "echo"]);
// sed is read-only only with -n and a line-range print script.
const SED_ARG = /^(?:-n|'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)$/;

const words = (segment: string) => segment.trim().match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/, "$2");
const inside = (path: string, root: string) => {
  const normal = NodePath.normalize(path);
  return normal === root || normal.startsWith(`${root}/`);
};

/**
 * Whether `command` only reads files under `root`: a chain of known readers, no redirects, command
 * substitution or variables, every absolute path under `root`, and relative paths only after a
 * leading `cd` into it.
 */
export const isTypingsRead = (command: string, root: string) => {
  // Silencing or merging stderr writes nothing.
  const checked = command.replace(/\s2>(?:\/dev\/null|&1)(?=\s|$|[;&|])/g, "");
  if (!checked.includes(root) || /[`<>$\\]/.test(checked)) return false;
  const segments = checked.split(/&&|\|\||;|\||\n/);
  // A quoted `|` or `;` splits a word in two; the halves then fail the checks below.
  let relativeOk = false;
  return segments.every((segment, index) => {
    const [head, ...args] = words(segment);
    if (head === undefined) return true;
    if (head === "cd") {
      const target = unquote(args[0] ?? "");
      if (args.length !== 1 || !inside(target, root)) return false;
      relativeOk = index === 0;
      return true;
    }
    if (!READERS.has(head)) return false;
    if (head === "sed" && !args.every((arg) => SED_ARG.test(arg) || unquote(arg).startsWith("/")))
      return false;
    return args.every((arg) => {
      if (head === "sed" && SED_ARG.test(arg)) return true;
      const value = unquote(arg);
      if (value.startsWith("/")) return inside(value, root);
      if (value.startsWith("~") || value.includes("..")) return false;
      if (value.startsWith("-") || /^\d+$/.test(value) || head === "grep" || head === "echo")
        return true;
      return relativeOk;
    });
  });
};

const copies = new Map<string, string>();

/** The real output of a typings read, or undefined for any other command. */
export const typingsRead = (
  command: string,
  root: string,
  files: Readonly<Record<string, string>>,
): { readonly output: string; readonly exitCode: number } | undefined => {
  if (!isTypingsRead(command, root)) return undefined;
  let dir = copies.get(root);
  if (dir === undefined) {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-eval-typings-"));
    for (const [name, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, name)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, name), text);
    }
    const made = dir;
    process.once("exit", () => NodeFS.rmSync(made, { recursive: true, force: true }));
    copies.set(root, dir);
  }
  const run = NodeChildProcess.spawnSync("/bin/bash", ["-c", command.replaceAll(root, dir)], {
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    encoding: "utf8",
    timeout: 5_000,
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.replaceAll(dir, root);
  return { output, exitCode: run.status ?? 1 };
};
