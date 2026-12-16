// oxlint-disable effecttsgo/node-builtin-import -- resolves Windows launcher shims with win32 path rules and synchronous reads on any host OS
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Node 20.12+ cannot spawn Windows launcher scripts without a shell; the SDK cannot use these as executables. */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);
const WINDOWS_NODE_SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs"]);

export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * The Claude Agent SDK treats only lowercase `.js`/`.mjs` (not `.cjs` or uppercase `.JS`) as Node
 * scripts. On Windows, spawning a JS script directly without a shell fails, so wrap `.js`/`.mjs`/`.cjs`
 * commands passed to `spawnClaudeCodeProcess` with `node`.
 */
export function normalizeWindowsClaudeSpawn(
  command: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  if (!WINDOWS_NODE_SCRIPT_EXTENSIONS.has(NodePath.win32.extname(command).toLowerCase())) {
    return { command, args };
  }
  return { command: "node", args: [command, ...args] };
}

/**
 * npm: new packages provide bin/claude.exe; older ones need a JavaScript runtime for cli.js.
 * WinGet: Links\claude.cmd forwards to the package's native executable under ..\Packages.
 */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

/**
 * pnpm installs global packages under a content-hashed directory, so only its launcher
 * records where the package lives: a line `@"%~dp0\..\global\v11\<hash>\node_modules\...\claude.exe"  %*`.
 */
const PNPM_LAUNCHER_TARGET = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/m;
const CLAUDE_PACKAGE_EXECUTABLE_SUFFIX =
  "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
/**
 * npm's cmd-shim for a package bin run by node ends `"%_prog%"  "%dp0%\\node_modules\\<pkg>\\<bin>.js" %*`.
 * Third-party wrappers around Claude Code install this way; Windows spawns such script entries through node.
 */
const NPM_NODE_LAUNCHER_TARGET = /"%_prog%"[ \t]+"%dp0%\\([^"%\r\n]+\.[cm]?js)"[ \t]+%\*/i;

function readLauncherTarget(shimPath: string): string | undefined {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const shimDirectory = NodePath.win32.dirname(shimPath);
  const pnpmTarget = PNPM_LAUNCHER_TARGET.exec(contents)?.[1];
  if (pnpmTarget !== undefined) {
    const executable = NodePath.win32.join(shimDirectory, pnpmTarget);
    return executable.toLowerCase().endsWith(CLAUDE_PACKAGE_EXECUTABLE_SUFFIX)
      ? executable
      : undefined;
  }
  const scriptTarget = NPM_NODE_LAUNCHER_TARGET.exec(contents)?.[1];
  return scriptTarget === undefined ? undefined : NodePath.win32.join(shimDirectory, scriptTarget);
}

export type ExecutableFileCheck = (filePath: string) => boolean;

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFile,
  },
);

/** On Windows the SDK skips shell and PATH/PATHEXT lookup: bare names and .cmd shims fail. */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      return binaryPath;
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    const isFile = yield* ClaudeExecutableFileCheck;
    const resolved =
      (yield* Effect.promise(async () => resolveExecutable(binaryPath, platform, environment))) ??
      binaryPath;
    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (!WINDOWS_SHIM_EXTENSIONS.has(extension)) {
      return resolved;
    }

    const launcherTarget = readLauncherTarget(resolved);
    if (launcherTarget !== undefined) {
      if (isFile(launcherTarget)) {
        return launcherTarget;
      }
    } else if (NodePath.win32.parse(resolved).name.toLowerCase() === "claude") {
      const shimDirectory = NodePath.win32.dirname(resolved);
      for (const entrySegments of PACKAGE_ENTRY_CANDIDATES) {
        const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
        if (isFile(candidate)) {
          return candidate;
        }
      }
    }

    yield* Effect.logWarning(
      "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
      { binaryPath, resolvedShimPath: resolved },
    );
    return binaryPath;
  },
);
