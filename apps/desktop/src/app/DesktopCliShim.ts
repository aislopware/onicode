import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

// AppImage mounts change each run; the launcher must mount the image itself.
const { logInfo, logWarning } = makeComponentLogger("desktop-cli-shim");

export const MARKER = "Written by Onicode: runs the desktop app's bundled onicode CLI.";
export const SECRET_SHIM_MARKER =
  "Written by Onicode: runs the desktop app's bundled oni-secret shim.";

const SERVER_ENTRY = "apps/server/dist/bin.mjs";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

const MOVED = "Onicode has moved or been removed. Open the app once to update this command.";

export type CliShimTarget =
  | { readonly kind: "appimage"; readonly appImage: string; readonly executableName: string }
  | { readonly kind: "direct"; readonly executable: string; readonly entry: string }
  | { readonly kind: "windows"; readonly executable: string; readonly entry: string };

const onDescriptor = (line: (fd: number) => string, none = ":") => [
  'case "$in" in',
  ...[9, 8, 7, 6, 5, 4, 3].map((fd) => `  ${fd}) ${line(fd)} ;;`),
  `  *) ${none} ;;`,
  "esac",
];

/** Embed this install's home and executable path so `sudo`, which clears the environment, uses the same install. */
export const renderCliShim = (input: {
  readonly target: CliShimTarget;
  readonly shimPath: string;
  readonly oniHome: string;
}) => {
  const { target } = input;
  if (target.kind === "windows") {
    const utf8 = [target.executable, target.entry, input.shimPath, input.oniHome].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    // By absolute path: cmd looks a bare name up in the working directory first.
    const chcp = String.raw`%SystemRoot%\System32\chcp.com`;
    const restore = utf8 ? [`${chcp} %oni_codepage% >nul`] : [];
    return [
      "@echo off",
      `rem ${MARKER}`,
      // Delayed expansion would rewrite `!name!` in paths and arguments.
      "setlocal EnableExtensions DisableDelayedExpansion",
      // Ctrl-C skips codepage restoration, so switch to UTF-8 only for non-ASCII install paths.
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('${chcp}') do set "oni_codepage=%%c"`,
            `${chcp} 65001 >nul`,
          ]
        : []),
      `set "ONICODE_CLI_PATH=${cmdText(input.shimPath)}"`,
      `if not defined ONICODE_HOME set "ONICODE_HOME=${cmdText(input.oniHome)}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      // Electron's Windows executable starts without stdin; this tells the CLI to reopen the console.
      'set "ONICODE_DESKTOP_CLI_LAUNCHER=1"',
      // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
      `if exist ${cmdWord(target.executable)} goto run`,
      ...restore,
      `echo ${MOVED} 1>&2`,
      "exit /b 127",
      ":run",
      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,
      'set "oni_exit=%ERRORLEVEL%"',
      ...restore,
      "exit /b %oni_exit%",
      "",
    ].join("\r\n");
  }
  const header = [
    "#!/bin/sh",
    `# ${MARKER}`,
    `export ONICODE_CLI_PATH=${shellWord(input.shimPath)}`,
    `home=${shellWord(input.oniHome)}`,
    'export ONICODE_HOME="${ONICODE_HOME:-$home}"',
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(target.kind === "appimage" ? target.appImage : target.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
  ];
  if (target.kind === "direct") {
    return [...header, `exec "$app" ${shellWord(target.entry)} "$@"`, ""].join("\n");
  }
  const run = (root: string) =>
    `"${root}/${target.executableName}" "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;
  return [
    ...header,
    // Clear ONICODE_SECRET_SHIM so `onicode secret` inside an AppImage resolves the bundled
    // native `oni-secret` inside the mounted image rather than recursing back into `~/.onicode/bin/oni-secret`.
    "unset ONICODE_SECRET_SHIM",
    // Extract-and-run would make the runtime start the app instead of mounting it.
    "unset APPIMAGE_EXTRACT_AND_RUN",
    // Its own session keeps a group signal (Ctrl-C, SSH hangup) from unmounting it under the
    // running server, and ignoring TERM survives a stop sent to every process (systemd's default).
    // Without setsid the extract fallback runs.
    "work=$(mktemp -d) || exit 1",
    "trap '' TERM",
    'setsid "$app" --appimage-mount >"$work/mount" 2>/dev/null &',
    "mounter=$!",
    "mount=",
    // It unmounts itself on TERM, which it now ignores, so the trap unmounts lazily (honoring
    // FUSERMOUNT_PROG) while children exit. Wrappers like AppImageLauncher's binfmt-bypass run
    // the runtime as a child and callers ignoring HUP pass it on, so signal the group with HUP,
    // then KILL if needed.
    "cleanup() {",
    "  trap '' INT TERM HUP",
    '  if [ -n "$mounter" ]; then',
    '    [ -z "$mount" ] || { [ -n "$FUSERMOUNT_PROG" ] && "$FUSERMOUNT_PROG" -uz "$mount"; } 2>/dev/null || fusermount3 -uz "$mount" 2>/dev/null || fusermount -uz "$mount" 2>/dev/null',
    '    kill -HUP -"$mounter" 2>/dev/null',
    "    i=0",
    '    while [ "$i" -lt 20 ] && kill -0 -"$mounter" 2>/dev/null; do',
    '      [ "$i" -ne 6 ] || kill -KILL -"$mounter" 2>/dev/null',
    "      sleep 0.05",
    "      i=$((i + 1))",
    "    done",
    // A killed runtime cannot remove its mount point; rmdir leaves it if anything is still in it.
    '    [ -z "$mount" ] || rmdir "$mount" 2>/dev/null',
    "  fi",
    '  rm -rf "$work"',
    "}",
    "trap cleanup EXIT",
    "trap 'exit 130' INT TERM HUP",
    'while kill -0 "$mounter" 2>/dev/null; do',
    '  mount=$(head -n 1 "$work/mount")',
    '  [ -d "$mount" ] && break',
    "  mount=",
    "  sleep 0.05",
    "done",
    // Without FUSE the runtime cannot mount (it prints why and exits); extracting the image still works.
    'if [ -z "$mount" ]; then',
    // The mounter has exited; reap it so its pid cannot be reused before the CLI ends.
    '  wait "$mounter" 2>/dev/null',
    "  mounter=",
    '  (cd "$work" && "$app" --appimage-extract >/dev/null) || { echo "Could not open $app." >&2; exit 1; }',
    '  mount="$work/squashfs-root"',
    "fi",
    // The runtime sets this when it launches the app; the CLI skips its path-keyed compile cache on it.
    'export APPIMAGE="$app"',
    // A background child reads /dev/null, so stdin goes to it on the highest free descriptor,
    // leaving the caller's own (`--bootstrap-fd`) to the CLI. With stdin closed, `exec N<&0`
    // would end the shell; `command` makes it a normal error. With 3 to 9 all taken, the CLI
    // reads /dev/null rather than lose one of them.
    "in=9",
    'while [ "$in" -ge 3 ] && { true <&"$in"; } 2>/dev/null; do in=$((in - 1)); done',
    // Descriptors in redirections must be literal: an eval'd `exec` ends bash 3.2's sh.
    ...onDescriptor((fd) => `{ command exec ${fd}<&0; } 2>/dev/null || exec ${fd}</dev/null`),
    // The shell must outlive the CLI to unmount, so it forwards TERM and HUP, trapped before the
    // CLI starts so neither ends the shell first. The terminal sends Ctrl-C to the CLI directly.
    "cli=",
    "early=",
    'forward() { sig=$1; if [ -n "$cli" ]; then kill -"$1" "$cli" 2>/dev/null; else early=$1; fi; }',
    "trap 'forward TERM' TERM",
    "trap 'forward HUP' HUP",
    "trap '' INT",
    ...onDescriptor((fd) => `${run("$mount")} <&${fd} ${fd}<&- &`, `${run("$mount")} &`),
    "cli=$!",
    ...onDescriptor((fd) => `exec ${fd}<&-`),
    '[ -z "$early" ] || kill -"$early" "$cli" 2>/dev/null',
    // A trapped signal interrupts wait, by when the CLI may have exited and been reaped; waiting
    // again gets its status, or 127 once an earlier wait already collected it.
    "status=",
    "while :; do",
    "  sig=",
    '  wait "$cli"',
    "  code=$?",
    '  [ "$code" -eq 127 ] && [ -n "$status" ] || status=$code',
    '  [ -n "$sig" ] || break',
    "done",
    'exit "$status"',
    "",
  ].join("\n");
};

export const launcherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  environment.path.join(
    environment.baseDir,
    "bin",
    environment.platform === "win32" ? "onicode.cmd" : "onicode",
  );

export const secretShimLauncherPath = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
) => environment.path.join(environment.baseDir, "bin", "oni-secret");

export const renderSecretShim = (input: {
  readonly target:
    | { readonly kind: "direct"; readonly secretShimBinary: string }
    | { readonly kind: "cli"; readonly cliShimPath: string };
  readonly oniHome: string;
}) => {
  const header = [
    "#!/bin/sh",
    `# ${SECRET_SHIM_MARKER}`,
    `home=${shellWord(input.oniHome)}`,
    'export ONICODE_HOME="${ONICODE_HOME:-$home}"',
  ];
  if (input.target.kind === "cli") {
    return [
      ...header,
      // Prevent infinite recursion if a parent environment exported ONICODE_SECRET_SHIM pointing at this wrapper.
      "unset ONICODE_SECRET_SHIM",
      `cli=${shellWord(input.target.cliShimPath)}`,
      'if [ ! -x "$cli" ]; then',
      `  echo "${MOVED}" >&2`,
      "  exit 127",
      "fi",
      'exec "$cli" secret "$@"',
      "",
    ].join("\n");
  }
  return [
    ...header,
    `bin=${shellWord(input.target.secretShimBinary)}`,
    'if [ ! -x "$bin" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
    'exec "$bin" "$@"',
    "",
  ].join("\n");
};

const installSecretShim = Effect.fn("desktop.cliShim.installSecretShim")(function* (input: {
  readonly cliShimPath: string;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged || environment.platform === "win32") {
    return Option.none<string>();
  }
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const shimPath = secretShimLauncherPath(environment);
  const bundledBinary = path.join(environment.resourcesPath, "secret-broker", "oni-secret");
  const isAppImage = Option.isSome(environment.appImagePath);
  const hasDirectBinary =
    !isAppImage && (yield* fs.exists(bundledBinary).pipe(Effect.orElseSucceed(() => false)));
  if (!isAppImage && !hasDirectBinary) {
    return Option.none<string>();
  }
  const content = renderSecretShim({
    target: hasDirectBinary
      ? { kind: "direct", secretShimBinary: bundledBinary }
      : { kind: "cli", cliShimPath: input.cliShimPath },
    oniHome: environment.baseDir,
  });
  const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
  if (Option.isSome(existing) && !existing.value.includes(SECRET_SHIM_MARKER)) {
    yield* logWarning("leaving an oni-secret launcher the app did not write", { shimPath });
    return Option.none<string>();
  }
  if (Option.getOrUndefined(existing) !== content) {
    yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
    const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
    yield* fs.writeFileString(staging, content, { mode: 0o755 });
    yield* fs.rename(staging, shimPath);
    yield* logInfo("installed oni-secret launcher", { shimPath });
  }
  return Option.some(shimPath);
});

export const install = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = launcherPath(environment);
  const entry = path.join(environment.serverRoot, SERVER_ENTRY);
  const target: CliShimTarget = windows
    ? { kind: "windows", executable: process.execPath, entry }
    : Option.match(environment.appImagePath, {
        onSome: (appImage) => ({
          kind: "appimage" as const,
          appImage,
          executableName: path.basename(process.execPath),
        }),
        onNone: () => ({ kind: "direct" as const, executable: process.execPath, entry }),
      });
  const content = renderCliShim({ target, shimPath, oniHome: environment.baseDir });

  return yield* Effect.gen(function* () {
    const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
    const cliOwnedByOther = Option.isSome(existing) && !existing.value.includes(MARKER);
    if (cliOwnedByOther) {
      yield* logWarning("leaving a onicode launcher the app did not write", { shimPath });
    } else if (Option.getOrUndefined(existing) !== content) {
      yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
      // Unique per call: backend startup and the first-launch command install can race here.
      const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      yield* fs.writeFileString(staging, content, { mode: 0o755 });
      yield* fs.rename(staging, shimPath);
      yield* logInfo("installed onicode launcher", { shimPath });
    }
    // Always attempt installing the direct `oni-secret` launcher even when the user manages `onicode`
    // themselves; on AppImage (`cli` delegation) only install when we own the `onicode` shim.
    if (!cliOwnedByOther || Option.isNone(environment.appImagePath)) {
      yield* installSecretShim({ cliShimPath: shimPath }).pipe(
        Effect.catchCause((cause) =>
          logWarning("could not install oni-secret launcher", {
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(Option.none<string>())),
        ),
      );
    }
    return cliOwnedByOther ? Option.none<string>() : Option.some(shimPath);
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not install onicode launcher", {
        shimPath,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(Option.none<string>())),
    ),
    Effect.withSpan("desktop.cliShim.install"),
  );
});
