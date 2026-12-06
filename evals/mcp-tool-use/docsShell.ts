// @effect-diagnostics nodeBuiltinImport:off - Runs allowlisted read-only commands over real typings files.
/**
 * Shell reads of run_code's typings get the real files, not the simulator's guess: a command that
 * only reads under the typings directory runs on a private copy of it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const READERS = new Set(["cat", "head", "tail", "sed", "grep", "awk", "ls", "wc", "echo"]);
// sed is read-only only with -n and a line-range print script.
const SED_ARG = /^(?:-n|'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)$/;
// What lets an awk program write, pipe or run a command.
const AWK_EFFECTS = /[>|]|\b(?:system|getline|close|fflush)\b/;

const words = (segment: string) => segment.trim().match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/, "$2");
const inside = (path: string, root: string) => {
  const normal = NodePath.normalize(path);
  return normal === root || normal.startsWith(`${root}/`);
};

/**
 * A command's parts between `&&`, `||`, `;`, `|` and newlines, split outside quotes only, and its
 * text outside quotes. Undefined when a quote is left open or a double quote expands `$` or `\``.
 */
const scan = (command: string) => {
  const segments: Array<string> = [];
  let current = "";
  let bare = "";
  let quote: string | undefined;
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && "$`".includes(char)) return undefined;
      current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (";\n|".includes(char) || (char === "&" && command[at + 1] === "&")) {
      if ("|&".includes(char) && command[at + 1] === char) at++;
      segments.push(current);
      current = "";
    } else {
      current += char;
      bare += char;
    }
  }
  return quote === undefined ? { segments: [...segments, current], bare } : undefined;
};

/**
 * Whether `command` only reads files under `root`: a chain of known readers, no redirects, command
 * substitution or variables, every absolute path under `root`, and relative paths only after a
 * leading `cd` into it.
 */
export const isTypingsRead = (command: string, root: string) => {
  // Silencing or merging stderr writes nothing.
  const checked = command.replace(/\s2>(?:\/dev\/null|&1)(?=\s|$|[;&|])/g, "");
  const scanned = scan(checked);
  if (scanned === undefined || !checked.includes(root) || /[`<>$\\&]/.test(scanned.bare))
    return false;
  let relativeOk = false;
  return scanned.segments.every((segment, index) => {
    const [head, ...args] = words(segment);
    if (head === undefined) return true;
    if (head === "cd") {
      const target = unquote(args[0] ?? "");
      if (args.length !== 1 || !inside(target, root)) return false;
      relativeOk = index === 0;
      return true;
    }
    if (!READERS.has(head)) return false;
    // awk's program is its first argument; it must not write, pipe or run anything.
    const program = head === "awk" ? args[0] : undefined;
    if (program !== undefined && (program.startsWith("-") || AWK_EFFECTS.test(program)))
      return false;
    if (head === "sed" && !args.every((arg) => SED_ARG.test(arg) || unquote(arg).startsWith("/")))
      return false;
    return args.every((arg) => {
      if (arg === program || (head === "sed" && SED_ARG.test(arg))) return true;
      const value = unquote(arg);
      if (value.startsWith("/")) return inside(value, root);
      if (value.startsWith("~") || value.includes("..")) return false;
      if (value.startsWith("-") || /^\d+$/.test(value) || head === "grep" || head === "echo")
        return true;
      return relativeOk;
    });
  });
};

/**
 * The typings files a read-only `command` names, as absolute paths: Claude Code's Read of each
 * would have shown the agent the same text, so graders count the command as those Reads.
 */
export const typingsFilesRead = (command: string, root: string): ReadonlyArray<string> => {
  if (!isTypingsRead(command, root)) return [];
  let dir: string | undefined;
  const files = new Set<string>();
  for (const segment of scan(command)?.segments ?? []) {
    const [head, ...args] = words(segment);
    if (head === "cd") dir = unquote(args[0] ?? "");
    for (const arg of args.map(unquote)) {
      if (!arg.endsWith(".d.ts")) continue;
      const path = arg.startsWith("/") ? arg : dir === undefined ? undefined : `${dir}/${arg}`;
      if (path !== undefined && inside(path, root)) files.add(NodePath.normalize(path));
    }
  }
  return [...files];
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
