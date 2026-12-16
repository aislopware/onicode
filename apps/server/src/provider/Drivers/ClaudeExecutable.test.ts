// oxlint-disable-next-line effecttsgo/node-builtin-import -- Tests Windows path resolution on POSIX hosts.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ClaudeExecutableFileCheck,
  normalizeWindowsClaudeSpawn,
  resolveClaudeSdkExecutablePath,
} from "./ClaudeExecutable.ts";

const NPM_DIR = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const NPM_SHIM = `${NPM_DIR}\\claude.cmd`;
const NPM_PACKAGE_EXE = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NPM_PACKAGE_CLI = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const WINGET_DIR = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet";
const WINGET_SHIM = `${WINGET_DIR}\\Links\\claude.cmd`;
const WINGET_EXE = `${WINGET_DIR}\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe`;

function withWindowsResolution(input: {
  readonly resolvedCommand: string | undefined;
  readonly existingFiles?: ReadonlyArray<string>;
}) {
  const existing = new Set(input.existingFiles ?? []);
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, async () => input.resolvedCommand),
      Effect.provideService(ClaudeExecutableFileCheck, (filePath) => existing.has(filePath)),
    );
}

describe("resolveClaudeSdkExecutablePath", () => {
  it.effect("follows an npm launcher shim to the packaged native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({
            resolvedCommand: NPM_SHIM,
            existingFiles: [NPM_PACKAGE_EXE, NPM_PACKAGE_CLI],
          }),
        ),
      ).toBe(NPM_PACKAGE_EXE);
    }),
  );

  it.effect("follows the WinGet launcher to the package's native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({ resolvedCommand: WINGET_SHIM, existingFiles: [WINGET_EXE] }),
        ),
      ).toBe(WINGET_EXE);
    }),
  );

  it.effect("follows a pnpm global launcher to the hashed package's native binary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pnpmHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "pnpm-home-" });
        const binDir = path.join(pnpmHome, "bin");
        const shim = path.join(binDir, "claude.CMD");
        const target =
          "global\\v11\\7674-1a16f3bff9d-6efed413fb25d243\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        yield* fileSystem.makeDirectory(binDir);
        yield* fileSystem.writeFileString(
          shim,
          [
            "@SETLOCAL",
            "@IF NOT DEFINED NODE_PATH (",
            '  @SET "NODE_PATH=C:\\pnpm\\global\\v11\\hash\\node_modules\\.pnpm\\node_modules"',
            ")",
            `@"%~dp0\\..\\${target}"  %*`,
            "",
          ].join("\r\n"),
        );
        const packageExe = NodePath.win32.join(binDir, "..", target);

        expect(
          yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
            withWindowsResolution({ resolvedCommand: shim, existingFiles: [packageExe] }),
          ),
        ).toBe(packageExe);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows an npm launcher for a third-party Claude wrapper to its script entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
        const shim = NodePath.join(npmDir, "codemie-claude.cmd");
        yield* fileSystem.writeFileString(
          shim,
          [
            "@ECHO off",
            "GOTO start",
            ":find_dp0",
            "SET dp0=%~dp0",
            "EXIT /b",
            ":start",
            "SETLOCAL",
            "CALL :find_dp0",
            "",
            'IF EXIST "%dp0%\\node.exe" (',
            '  SET "_prog=%dp0%\\node.exe"',
            ") ELSE (",
            '  SET "_prog=node"',
            "  SET PATHEXT=%PATHEXT:;.JS;=;%",
            ")",
            "",
            'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@codemieai\\code\\bin\\codemie-claude.js" %*',
            "",
          ].join("\r\n"),
        );
        const scriptEntry = NodePath.win32.join(
          npmDir,
          "node_modules\\@codemieai\\code\\bin\\codemie-claude.js",
        );

        expect(
          yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
            withWindowsResolution({ resolvedCommand: shim, existingFiles: [scriptEntry] }),
          ),
        ).toBe(scriptEntry);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves a third-party npm wrapper instead of global @anthropic-ai/claude-code in the same npm prefix",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
          const shim = NodePath.join(npmDir, "codemie-claude.cmd");
          yield* fileSystem.writeFileString(
            shim,
            [
              "@ECHO off",
              'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@codemieai\\code\\bin\\codemie-claude.js" %*',
              "",
            ].join("\r\n"),
          );
          const wrapperEntry = NodePath.win32.join(
            npmDir,
            "node_modules\\@codemieai\\code\\bin\\codemie-claude.js",
          );
          const officialExe = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          );
          const officialCli = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\cli.js",
          );

          expect(
            yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
              withWindowsResolution({
                resolvedCommand: shim,
                existingFiles: [officialExe, officialCli, wrapperEntry],
              }),
            ),
          ).toBe(wrapperEntry);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not hijack an unrecognized non-claude shim to global @anthropic-ai/claude-code in the same directory",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
          const shim = NodePath.join(npmDir, "custom-claude.cmd");
          yield* fileSystem.writeFileString(shim, "@ECHO off\r\nC:\\Tools\\custom.exe %*\r\n");
          const officialExe = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          );

          expect(
            yield* resolveClaudeSdkExecutablePath("custom-claude", {}).pipe(
              withWindowsResolution({
                resolvedCommand: shim,
                existingFiles: [officialExe],
              }),
            ),
          ).toBe("custom-claude");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not fall back to @anthropic-ai/claude-code when an explicit shim target file is missing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
          const shim = NodePath.join(npmDir, "claude.cmd");
          yield* fileSystem.writeFileString(
            shim,
            '"%_prog%"  "%dp0%\\node_modules\\@company\\wrapper\\bin\\claude.js" %*\r\n',
          );
          const officialExe = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          );

          expect(
            yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
              withWindowsResolution({
                resolvedCommand: shim,
                existingFiles: [officialExe],
              }),
            ),
          ).toBe("claude");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { label: ".cjs", relativePath: "node_modules\\@wrapper\\cli\\bin\\claude.cjs" },
    { label: "uppercase .JS", relativePath: "node_modules\\@wrapper\\cli\\bin\\CLAUDE.JS" },
    { label: "uppercase .MJS", relativePath: "node_modules\\@wrapper\\cli\\bin\\CLAUDE.MJS" },
    { label: "uppercase .CJS", relativePath: "node_modules\\@wrapper\\cli\\bin\\CLAUDE.CJS" },
  ] as const)("follows an npm launcher targeting $label script entries", ({ relativePath }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
        const shim = NodePath.join(npmDir, "wrapper-claude.cmd");
        yield* fileSystem.writeFileString(shim, `"%_prog%"  "%dp0%\\${relativePath}" %*\r\n`);
        const scriptEntry = NodePath.win32.join(npmDir, relativePath);

        expect(
          yield* resolveClaudeSdkExecutablePath("wrapper-claude", {}).pipe(
            withWindowsResolution({ resolvedCommand: shim, existingFiles: [scriptEntry] }),
          ),
        ).toBe(scriptEntry);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("normalizeWindowsClaudeSpawn", () => {
  it.each([
    "C:\\npm\\node_modules\\pkg\\bin\\wrapper.cjs",
    "C:\\npm\\node_modules\\pkg\\bin\\WRAPPER.JS",
    "C:\\npm\\node_modules\\pkg\\bin\\WRAPPER.MJS",
    "C:\\npm\\node_modules\\pkg\\bin\\WRAPPER.CJS",
  ])("wraps %s with node so Windows can spawn scripts the SDK treats as native", (scriptPath) => {
    expect(normalizeWindowsClaudeSpawn(scriptPath, ["--output-format", "stream-json"])).toEqual({
      command: "node",
      args: [scriptPath, "--output-format", "stream-json"],
    });
  });

  it.each([
    { command: "node", args: ["C:\\npm\\node_modules\\pkg\\bin\\wrapper.js", "--verbose"] },
    { command: NPM_PACKAGE_EXE, args: ["--output-format", "stream-json"] },
  ])("leaves $command untouched", ({ command, args }) => {
    expect(normalizeWindowsClaudeSpawn(command, args)).toEqual({ command, args });
  });
});
