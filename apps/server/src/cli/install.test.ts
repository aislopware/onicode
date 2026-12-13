import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript } from "../service/pinnedRuntime.ts";
import {
  installCli,
  installCommand,
  isForegroundProcStat,
  isForegroundPs,
  offerCliInstall,
} from "./install.ts";

const VERSION = packageJson.version;
// These run as Linux, whose PATH splits on ":" and needs exec bits that a Windows host's files lack.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

/** A standalone runtime in a temp Onicode home, started by the npm launcher from an npx cache. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-install-" });
  const runtimeDir = path.join(root, ".onicode/runtime");
  const executable = path.join(runtimeDir, "versions", VERSION, "onicode");
  yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
  yield* fs.writeFileString(executable, "");
  const npmPackage = path.join(root, ".npm/_npx/abc/node_modules/onicode");
  yield* fs.makeDirectory(path.join(npmPackage, "bin"), { recursive: true });
  yield* fs.writeFileString(
    path.join(npmPackage, "package.json"),
    JSON.stringify({ name: "onicode", version: VERSION }),
  );
  const binDir = path.join(root, "bin");
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: NodeJS.ProcessEnv = {}) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, executable),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/usr/bin",
        SHELL: "/bin/zsh",
        ONICODE_INSTALL_BIN_DIR: binDir,
        ONICODE_NPM_LAUNCHER_PATH: path.join(npmPackage, "bin/onicode.mjs"),
        ...env,
      }),
    );
  return { root, npmPackage, runtimeDir, executable, link: path.join(binDir, "onicode"), provide };
});

it.layer(NodeServices.layer)("onicode install", (it) => {
  it.effect.skipIf(windowsHost)(
    "installs the running runtime, records it, and never replaces another onicode",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, runtimeDir, executable, link, provide } = yield* setup;

        const older = path.join(runtimeDir, "versions/0.0.1/onicode");
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.symlink(older, link);
        const installed = yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
        assert.isFalse(installed.onPath);
        assert.include(installed.pathCommand, "$HOME/bin");

        // A link written through a symlinked Onicode home is still ours.
        const alias = path.join(root, "alias");
        yield* fs.symlink(path.join(root, ".onicode"), alias);
        yield* fs.remove(link);
        yield* fs.symlink(path.join(alias, "runtime/versions", VERSION, "onicode"), link);
        const onPath = yield* provide(installCli(), {
          PATH: `/usr/bin:${path.join(root, "bin")}/`,
        });
        assert.isTrue(onPath.onPath);
        // Another onicode earlier on PATH still runs first, so `onicode` would not run this one.
        const binDir = path.join(root, "bin");
        const otherBin = path.join(root, "other-bin");
        yield* fs.makeDirectory(otherBin);
        yield* fs.writeFileString(path.join(otherBin, "onicode"), "", { mode: 0o755 });
        const installIn = (cwd: string, PATH: string) =>
          provide(installCli().pipe(Effect.provideService(HostProcess.WorkingDirectory, cwd)), {
            PATH,
          });
        const assertShadowed = (result: Effect.Success<ReturnType<typeof installCli>>) => {
          assert.isFalse(result.onPath);
          assert.equal(result.shadowedBy, path.join(otherBin, "onicode"));
          assert.isUndefined(result.pathCommand);
        };
        assertShadowed(yield* provide(installCli(), { PATH: `${otherBin}:${binDir}` }));
        // Relative and empty entries resolve against the working directory.
        assertShadowed(yield* installIn(root, `other-bin:${binDir}`));
        assertShadowed(yield* installIn(otherBin, `:${binDir}`));
        // An empty PATH is not the working directory.
        const offPath = yield* installIn(otherBin, "");
        assert.isUndefined(offPath.shadowedBy);
        assert.isDefined(offPath.pathCommand);
        // A symlink to binDir, or a relative entry to it that wins first, is this install.
        yield* fs.remove(alias);
        yield* fs.symlink(binDir, alias);
        for (const pathEnv of [`${alias}:${otherBin}`, `bin:other-bin:${binDir}`]) {
          const installedOnPath = yield* installIn(root, pathEnv);
          assert.isTrue(installedOnPath.onPath);
          assert.isUndefined(installedOnPath.shadowedBy);
        }
        yield* fs.remove(alias);
        yield* fs.remove(path.join(otherBin, "onicode"));
        yield* fs.makeDirectory(path.join(otherBin, "onicode"));
        const directory = yield* provide(installCli(), {
          PATH: `${otherBin}:${path.join(root, "bin")}`,
        });
        assert.isTrue(directory.onPath);
        assert.isUndefined(directory.shadowedBy);
        const recorded = yield* fs.readFileString(path.join(runtimeDir, "launchers"));
        assert.equal(recorded, `\n${yield* fs.realPath(path.join(root, "bin"))}/onicode\n`);

        yield* fs.remove(link);
        yield* fs.writeFileString(link, "#!/bin/sh\n");
        const error = yield* provide(installCli()).pipe(Effect.flip);
        assert.include(error.message, "Another onicode is already at");
        assert.equal(yield* fs.readFileString(link), "#!/bin/sh\n");

        // Only `<version>/onicode` is ours, not another program inside a version.
        yield* fs.remove(link);
        yield* fs.symlink(path.join(runtimeDir, "versions/0.0.1/node"), link);
        const sibling = yield* provide(installCli()).pipe(Effect.flip);
        assert.include(sibling.message, "Another onicode is already at");
        // This home's desktop launcher is replaced, as install.sh does.
        yield* fs.remove(link);
        yield* fs.symlink(path.join(root, ".onicode/bin/onicode"), link);
        yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

        // A script an earlier install wrote is ours too, even through a symlinked Onicode home.
        yield* fs.writeFileString(link, posixLauncherScript(older));
        yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
        yield* fs.symlink(path.join(root, ".onicode"), path.join(root, "home-alias"));
        yield* fs.writeFileString(
          link,
          posixLauncherScript(path.join(root, "home-alias/runtime/versions", VERSION, "onicode")),
        );
        yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

        // This home's desktop launcher is also ours through a symlinked Onicode home (existing or dangling).
        const aliasedDesktopLauncher = path.join(root, "home-alias/bin/onicode");
        const realDesktopLauncher = path.join(root, ".onicode/bin/onicode");
        const aliasedExecutable = path.join(
          root,
          "home-alias/runtime/versions",
          VERSION,
          "onicode",
        );
        yield* fs.makeDirectory(path.dirname(realDesktopLauncher), { recursive: true });
        yield* fs.writeFileString(realDesktopLauncher, "#!/bin/sh\n");
        yield* fs.remove(link);
        yield* fs.symlink(aliasedDesktopLauncher, link);
        yield* provide(
          installCli().pipe(Effect.provideService(HostProcess.ExecutablePath, aliasedExecutable)),
        );
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(aliasedExecutable));
        yield* fs.remove(realDesktopLauncher);
        yield* fs.remove(link);
        yield* fs.symlink(aliasedDesktopLauncher, link);
        yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
        yield* fs.writeFileString(link, posixLauncherScript(aliasedDesktopLauncher));
        yield* provide(installCli());
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

        // If ONICODE_INSTALL_BIN_DIR is this home's bin dir, a symlink to a foreign binary there
        // must not establish ownership of itself as the desktop launcher.
        const foreignTarget = path.join(root, "foreign-onicode");
        yield* fs.writeFileString(foreignTarget, "#!/bin/sh\necho foreign\n", { mode: 0o755 });
        yield* fs.makeDirectory(path.dirname(realDesktopLauncher), { recursive: true });
        yield* fs.symlink(foreignTarget, realDesktopLauncher);
        const selfLinkError = yield* provide(installCli(), {
          ONICODE_INSTALL_BIN_DIR: path.dirname(realDesktopLauncher),
        }).pipe(Effect.flip);
        assert.include(selfLinkError.message, "Another onicode is already at");
        assert.equal(yield* fs.readLink(realDesktopLauncher), foreignTarget);
        yield* fs.remove(realDesktopLauncher);

        // An empty spot is created exclusively: a file that appears first is kept.
        yield* fs.remove(link);
        const racing = installCli().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            link: (from, to) =>
              fs
                .writeFileString(to, "#!/bin/sh\necho raced\n")
                .pipe(Effect.andThen(fs.link(from, to))),
          }),
        );
        assert.include((yield* provide(racing).pipe(Effect.flip)).message, "Could not write");
        assert.equal(yield* fs.readFileString(link), "#!/bin/sh\necho raced\n");
        yield* fs.remove(link);
      }),
  );

  it.effect(
    "on Windows writes a onicode.cmd only over its own, and only for paths cmd can run",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, runtimeDir, executable, link, provide } = yield* setup;
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        const shim = path.join(root, "bin", "onicode.cmd");
        const windows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          provide(effect.pipe(Effect.provideService(HostProcess.Platform, "win32")), { PATH: "" });
        const desktopShim =
          '@echo off\r\nrem Written by Onicode\r\n"C:\\Onicode\\Onicode.exe" "x" %*\r\n';
        yield* fs.writeFileString(shim, desktopShim);
        const foreignShim = yield* windows(installCli()).pipe(Effect.flip);
        assert.include(foreignShim.message, "Another onicode is already at");
        assert.equal(yield* fs.readFileString(shim), desktopShim);
        // A user's wrapper that also runs a managed onicode.exe is still theirs.
        const wrapper = `@echo off\r\nset FOO=1\r\n"${path.join(runtimeDir, "versions/0.0.1/onicode.exe")}" %*`;
        yield* fs.writeFileString(shim, wrapper);
        yield* windows(installCli()).pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(shim), wrapper);
        // A dangling symlink is not free; writing through it would land outside the bin folder.
        if (symlinksSupported) {
          const elsewhere = path.join(root, "elsewhere.cmd");
          yield* fs.remove(shim);
          yield* fs.symlink(elsewhere, shim);
          yield* windows(installCli()).pipe(Effect.flip);
          assert.isFalse(yield* fs.exists(elsewhere));
        }
        yield* fs.remove(shim);
        yield* fs.writeFileString(
          shim,
          `@echo off\r\n"${path.join(runtimeDir, "versions/0.0.1/onicode.exe")}" %*`,
        );
        const windowsInstalled = yield* windows(installCli());
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${executable}" %*`);
        // A PowerShell command for this window; the saved PATH is left to the user.
        assert.equal(windowsInstalled.pathCommand, `$env:Path += ';${path.join(root, "bin")}'`);
        // A shim written through a junctioned Onicode home is still ours (even if pruned).
        if (symlinksSupported) {
          const olderExe = path.join(runtimeDir, "versions/0.0.1/onicode.exe");
          yield* fs.makeDirectory(path.dirname(olderExe), { recursive: true });
          yield* fs.writeFileString(olderExe, "");
          const junction = path.join(root, "junction");
          yield* fs.symlink(path.join(root, ".onicode"), junction);
          yield* fs.writeFileString(
            shim,
            `@echo off\r\n"${path.join(junction, "runtime/versions/0.0.1/onicode.exe")}" %*`,
          );
          yield* windows(installCli());
          assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${executable}" %*`);
          yield* fs.remove(olderExe);
          yield* fs.writeFileString(
            shim,
            `@echo off\r\n"${path.join(junction, "runtime/versions/0.0.1/onicode.exe")}" %*`,
          );
          yield* windows(installCli());
          assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${executable}" %*`);

          // A desktop launcher shim under a junctioned Onicode home is ours too (existing or dangling).
          const junctionDesktopShim = path.join(junction, "bin/onicode.cmd");
          const realDesktopShim = path.join(root, ".onicode/bin/onicode.cmd");
          const junctionExecutable = path.join(junction, "runtime/versions", VERSION, "onicode");
          yield* fs.makeDirectory(path.dirname(realDesktopShim), { recursive: true });
          yield* fs.writeFileString(realDesktopShim, "@echo off\r\n");
          yield* fs.writeFileString(shim, `@echo off\r\n"${junctionDesktopShim}" %*`);
          yield* windows(
            installCli().pipe(
              Effect.provideService(HostProcess.ExecutablePath, junctionExecutable),
            ),
          );
          assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${junctionExecutable}" %*`);
          yield* fs.remove(realDesktopShim);
          yield* fs.writeFileString(shim, `@echo off\r\n"${junctionDesktopShim}" %*`);
          yield* windows(
            installCli().pipe(
              Effect.provideService(HostProcess.ExecutablePath, junctionExecutable),
            ),
          );
          assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${junctionExecutable}" %*`);

          // On Windows, an occupied symlink at the destination shim must never be written through,
          // even when its target contains an Onicode shim command.
          const outsideShim = path.join(root, "outside-shim.cmd");
          const outsideShimContent = `@echo off\r\n"${junctionDesktopShim}" %*`;
          yield* fs.writeFileString(outsideShim, outsideShimContent);
          yield* fs.remove(shim);
          yield* fs.symlink(outsideShim, shim);
          const symlinkShimError = yield* windows(installCli()).pipe(Effect.flip);
          assert.include(symlinkShimError.message, "Another onicode is already at");
          assert.equal(yield* fs.readFileString(outsideShim), outsideShimContent);
          yield* fs.remove(shim);
          yield* fs.writeFileString(shim, `@echo off\r\n"${junctionDesktopShim}" %*`);
        }
        // Relative Path entries resolve against cwd, so they must not report binDir as onPath.
        const relativeBinDir = path.relative(process.cwd(), path.join(root, "bin"));
        if (!path.isAbsolute(relativeBinDir)) {
          const fromRelativePath = yield* provide(
            installCli().pipe(Effect.provideService(HostProcess.Platform, "win32")),
            { PATH: relativeBinDir },
          );
          assert.isFalse(fromRelativePath.onPath);
          assert.equal(fromRelativePath.pathCommand, `$env:Path += ';${path.join(root, "bin")}'`);
        }
        const fromAbsolutePath = yield* provide(
          installCli().pipe(Effect.provideService(HostProcess.Platform, "win32")),
          { PATH: `${path.join(root, "bin").toUpperCase()}/` },
        );
        assert.isTrue(fromAbsolutePath.onPath);
        assert.isUndefined(fromAbsolutePath.pathCommand);
        const unrunnable = yield* windows(
          installCli().pipe(
            Effect.provideService(
              HostProcess.ExecutablePath,
              path.join(runtimeDir, "versions/100%/onicode"),
            ),
          ),
        ).pipe(Effect.flip);
        assert.include(unrunnable.message, "has % or non-ASCII characters");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "prints a shell-ready launcher command when another onicode runs first",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, provide } = yield* setup;
        const otherBin = path.join(root, "other-bin");
        const newBin = path.join(root, "new bin");
        yield* fs.makeDirectory(otherBin);
        yield* fs.writeFileString(path.join(otherBin, "onicode"), "", { mode: 0o755 });
        const output: Array<string> = [];
        yield* provide(Command.runWith(installCommand, { version: VERSION })([]), {
          PATH: `${otherBin}:${newBin}`,
          ONICODE_INSTALL_BIN_DIR: newBin,
        }).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              output.push(args.join(" "));
            },
          }),
        );
        assert.include(
          output.join("\n"),
          `so run '${path.join(newBin, "onicode")}' to use this one.`,
        );
      }),
  );

  it.effect.skipIf(windowsHost)(
    "asks npx users without a onicode command once per minor release and installs on yes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, npmPackage, runtimeDir, executable, link, provide } = yield* setup;
        let asked = 0;
        const offer = (
          answer: boolean | undefined | Effect.Effect<boolean>,
          options: {
            readonly args?: ReadonlyArray<string>;
            readonly env?: NodeJS.ProcessEnv;
            readonly interactive?: boolean;
            readonly foreground?: boolean;
          } = {},
        ) =>
          provide(
            offerCliInstall({
              args: options.args ?? ["connect"],
              interactive: options.interactive ?? true,
              foreground: Effect.succeed(options.foreground ?? true),
              confirm: Effect.andThen(
                Effect.sync(() => (asked += 1)),
                Effect.isEffect(answer) ? answer : Effect.succeed(answer),
              ),
            }),
            options.env,
          );

        // Scripts, CI, sudo, dumb terminals, background jobs, and help never ask.
        yield* offer(false, { interactive: false });
        yield* offer(false, { env: { CI: "true" } });
        yield* offer(false, { env: { SUDO_USER: "theo" } });
        yield* offer(false, { env: { TERM: "dumb" } });
        yield* offer(false, { env: { npm_config_yes: "true" } });
        yield* offer(false, { args: ["--completions", "zsh"] });
        yield* offer(false, { foreground: false });
        yield* offer(false, { args: ["connect", "--help"] });
        yield* offer(false, { args: ["--log-level", "debug", "install"] });
        yield* offer(false, { args: ["status", "--json"] });
        yield* offer(false, { args: ["up", "--yes"] });
        yield* offer(false, { args: ["status", "--json=true"] });
        yield* offer(false, { args: ["auth", "session", "issue", "--token-only"] });
        const globalBin = path.join(root, "global-bin");
        yield* fs.makeDirectory(globalBin);
        yield* fs.writeFileString(path.join(globalBin, "onicode"), "");
        yield* fs.chmod(path.join(globalBin, "onicode"), 0o755);
        yield* offer(false, { env: { PATH: globalBin } });
        assert.equal(asked, 0);
        assert.isFalse(yield* fs.exists(link));

        // A directory or non-executable file named `onicode` on PATH is not an installed onicode.
        const dirBin = path.join(root, "dir-bin");
        yield* fs.makeDirectory(path.join(dirBin, "onicode"), { recursive: true });
        const nonExecBin = path.join(root, "non-exec-bin");
        yield* fs.makeDirectory(nonExecBin);
        yield* fs.writeFileString(path.join(nonExecBin, "onicode"), "");
        assert.isFalse(yield* offer(undefined, { env: { PATH: dirBin } }));
        assert.equal(asked, 1);
        assert.isFalse(yield* offer(undefined, { env: { PATH: nonExecBin } }));
        assert.equal(asked, 2);
        asked = 0;

        // A runner's own .bin on PATH, even found through a bare launcher record, is not an installed onicode.
        const npxBin = path.join(npmPackage, "../.bin");
        const pnpmBin = path.join(root, ".cache/pnpm/dlx/abc/node_modules/.bin");
        for (const bin of [npxBin, pnpmBin]) {
          yield* fs.makeDirectory(bin, { recursive: true });
          yield* fs.writeFileString(path.join(bin, "onicode"), "");
          yield* fs.chmod(path.join(bin, "onicode"), 0o755);
        }
        yield* fs.writeFileString(path.join(runtimeDir, "launchers"), "onicode\n");
        assert.isFalse(yield* offer(undefined, { env: { PATH: `${npxBin}:${pnpmBin}` } }));
        assert.equal(asked, 1);
        assert.isFalse(yield* fs.exists(path.join(runtimeDir, "install-prompt-declined")));
        asked = 0;

        // `service install` is not `onicode install`; it still leaves the command unlinked.
        yield* offer(false, { args: ["service", "install"] });
        assert.equal(asked, 1);
        yield* offer(false);
        assert.equal(asked, 1);
        assert.isFalse(yield* fs.exists(link));

        yield* fs.writeFileString(path.join(runtimeDir, "install-prompt-declined"), "0.0\n");
        yield* offer(true);
        assert.equal(asked, 2);
        assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

        yield* fs.remove(path.join(runtimeDir, "install-prompt-declined"));
        yield* offer(true);
        assert.equal(asked, 2);

        // A yes that cannot install, and no answer at all, also wait for the next minor release.
        const declined = path.join(runtimeDir, "install-prompt-declined");
        yield* fs.remove(link);
        yield* fs.remove(path.join(runtimeDir, "launchers"));
        yield* fs.writeFileString(link, "#!/bin/sh\necho mine\n");
        asked = 0;
        assert.isTrue(yield* offer(true));
        assert.equal(yield* fs.readFileString(link), "#!/bin/sh\necho mine\n");
        assert.equal(
          (yield* fs.readFileString(declined)).trim(),
          VERSION.split(".").slice(0, 2).join("."),
        );
        yield* offer(true);
        assert.equal(asked, 1);

        yield* fs.remove(declined);
        yield* fs.remove(link);
        const waiting = yield* Deferred.make<void>();
        const unanswered = yield* offer(
          Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(yield* Fiber.join(unanswered));
        assert.isTrue(yield* fs.exists(declined));
        assert.isFalse(yield* fs.exists(link));
      }),
  );

  it.effect("reads the terminal's foreground group from /proc and ps", () =>
    Effect.sync(() => {
      // The command name can hold spaces and parentheses.
      const stat = (pgrp: number, tpgid: number) =>
        `4242 (onicode (serve) x) S 100 ${pgrp} 100 34816 ${tpgid} 4194560 0 0`;
      assert.isTrue(isForegroundProcStat(stat(4242, 4242)));
      assert.isFalse(isForegroundProcStat(stat(4242, 4300)));
      assert.isFalse(isForegroundProcStat(stat(4242, -1)));
      assert.isFalse(isForegroundProcStat(""));
      assert.isTrue(isForegroundPs("  4242  4242\n"));
      assert.isFalse(isForegroundPs(" 4300  4242\n"));
      assert.isFalse(isForegroundPs("   -1  4242\n"));
      assert.isFalse(isForegroundPs(""));
    }),
  );
});
