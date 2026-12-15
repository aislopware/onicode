import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import { CommandAvailability, WindowsShellEnvironment } from "@onicode/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Observe the existing synchronous shell probe without launching the user's login shell.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fake login shell is a script the real probe spawns.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fake login shell is a script the real probe spawns.
import * as NodePath from "node:path";
import { assert, vi } from "vite-plus/test";

import { fixPath, refreshPathFromLoginShell, refreshWindowsPath } from "./os-jank.ts";

vi.mock("node:child_process", { spy: true });

effectIt.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue("__ONICODE_ENV_PATH_START__\n/opt/tools/bin\n__ONICODE_ENV_PATH_END__\n"),
    ),
    (probe) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(probe.mock.calls.length, 1);
        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

// The inherited PATH already holds the absolute fallback dirs, so each case only
// depends on whether the fixture HOME has ~/.local/bin, not on this host.
effectIt.effect("falls back to existing CLI dirs when probes return no PATH", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cases = [
      {
        localBin: true,
        inherited: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:/usr/bin`,
        probe: "",
        expected: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:${home}/.local/bin`,
      },
      {
        localBin: false,
        inherited: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        probe: "",
        expected: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
      },
      {
        localBin: true,
        inherited: () => "/usr/bin",
        probe: "__ONICODE_ENV_PATH_START__\n/opt/tools/bin\n__ONICODE_ENV_PATH_END__\n",
        expected: () => "/opt/tools/bin:/usr/bin",
      },
    ];

    for (const testCase of cases) {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      if (testCase.localBin) {
        yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
      }
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        SHELL: "/bin/zsh",
        PATH: testCase.inherited(home),
      };

      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.spyOn(NodeChildProcess, "execFileSync").mockReturnValue(testCase.probe),
        ),
        () =>
          fixPath().pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, env),
          ),
        (probe) => Effect.sync(() => probe.mockRestore()),
      );

      assert.equal(env.PATH, testCase.expected(home));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const timedOut = (file: string) =>
  Object.assign(new Error(`spawnSync ${file} ETIMEDOUT`), { code: "ETIMEDOUT" });

effectIt.effect("waits longer for a login shell that times out at startup", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.spyOn(NodeChildProcess, "execFileSync").mockImplementation((file, _args, options) => {
        // This profile takes 8 seconds while the machine is under load.
        if ((options?.timeout ?? 0) < 8_000) throw timedOut(String(file));
        return "__ONICODE_ENV_PATH_START__\n/opt/tools/bin\n__ONICODE_ENV_PATH_END__\n";
      }),
    ),
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("waits longer for only one hung login shell", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.spyOn(NodeChildProcess, "execFileSync").mockImplementation((file) => {
        throw timedOut(String(file));
      }),
    ),
    (probe) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        const timeouts = probe.mock.calls.map(([, , options]) => options?.timeout);
        assert.equal(timeouts.filter((timeout) => (timeout ?? 0) > 5_000).length, 1);
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("keeps mise's PATH record with the login shell PATH", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue(
          [
            "__ONICODE_ENV_PATH_START__",
            "/home/me/.local/bin:/mise/installs/claude/latest:/mise/shims",
            "__ONICODE_ENV_PATH_END__",
            "__ONICODE_ENV___MISE_DIFF_START__",
            "mise-diff",
            "__ONICODE_ENV___MISE_DIFF_END__",
          ].join("\n"),
        ),
    ),
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(env.__MISE_DIFF, "mise-diff");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect(
  "hydrates missing JAVA_HOME, PNPM_HOME, CLI config dirs and feature flags from the login shell and keeps explicit ones",
  () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        vi
          .spyOn(NodeChildProcess, "execFileSync")
          .mockReturnValue(
            [
              "__ONICODE_ENV_PATH_START__",
              "/opt/homebrew/bin",
              "__ONICODE_ENV_PATH_END__",
              "__ONICODE_ENV_JAVA_HOME_START__",
              "/opt/homebrew/opt/openjdk@17",
              "__ONICODE_ENV_JAVA_HOME_END__",
              "__ONICODE_ENV_PNPM_HOME_START__",
              "/home/user/.local/share/pnpm",
              "__ONICODE_ENV_PNPM_HOME_END__",
              "__ONICODE_ENV_AZURE_CONFIG_DIR_START__",
              "/home/user/.config/azure",
              "__ONICODE_ENV_AZURE_CONFIG_DIR_END__",
              "__ONICODE_ENV_GH_CONFIG_DIR_START__",
              "/home/user/.config/gh-work",
              "__ONICODE_ENV_GH_CONFIG_DIR_END__",
              "__ONICODE_ENV_GLAB_CONFIG_DIR_START__",
              "/home/user/.config/glab-work",
              "__ONICODE_ENV_GLAB_CONFIG_DIR_END__",
              "__ONICODE_ENV_ONICODE_FEATURE_FLAGS_START__",
              "tanstack_source",
              "__ONICODE_ENV_ONICODE_FEATURE_FLAGS_END__",
            ].join("\n"),
          ),
      ),
      () =>
        Effect.gen(function* () {
          const missing: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
          const explicit: NodeJS.ProcessEnv = {
            SHELL: "/bin/zsh",
            PATH: "/usr/bin",
            JAVA_HOME: "/custom/jdk",
            PNPM_HOME: "/custom/pnpm",
            AZURE_CONFIG_DIR: "/custom/azure",
            GH_CONFIG_DIR: "/custom/gh",
            GLAB_CONFIG_DIR: "/custom/glab",
            ONICODE_FEATURE_FLAGS: "",
          };

          for (const env of [missing, explicit]) {
            yield* fixPath().pipe(
              Effect.provideService(HostProcess.Platform, "darwin"),
              Effect.provideService(HostProcess.Environment, env),
              Effect.provide(NodeServices.layer),
            );
          }

          assert.equal(missing.JAVA_HOME, "/opt/homebrew/opt/openjdk@17");
          assert.equal(explicit.JAVA_HOME, "/custom/jdk");
          assert.equal(missing.PNPM_HOME, "/home/user/.local/share/pnpm");
          assert.equal(explicit.PNPM_HOME, "/custom/pnpm");
          assert.equal(missing.AZURE_CONFIG_DIR, "/home/user/.config/azure");
          assert.equal(explicit.AZURE_CONFIG_DIR, "/custom/azure");
          assert.equal(missing.GH_CONFIG_DIR, "/home/user/.config/gh-work");
          assert.equal(explicit.GH_CONFIG_DIR, "/custom/gh");
          assert.equal(missing.GLAB_CONFIG_DIR, "/home/user/.config/glab-work");
          assert.equal(explicit.GLAB_CONFIG_DIR, "/custom/glab");
          assert.equal(missing.ONICODE_FEATURE_FLAGS, "tanstack_source");
          assert.equal(explicit.ONICODE_FEATURE_FLAGS, "");
        }),
      (probe) => Effect.sync(() => probe.mockRestore()),
    ),
);

// Like a profile running `eval "$(fnm env)"`: each login shell gets a new multishell folder.
const fnmLoginShell = (dir: string) => {
  const shell = NodePath.join(dir, "bash");
  NodeFS.writeFileSync(
    shell,
    [
      "#!/bin/sh",
      `n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/count"`,
      `multishell="/run/user/1000/fnm_multishells/$((1000 + n))_17956/bin"`,
      // `fnm env` prepends to the server's PATH the shell inherited (handed over in `path`).
      `path="$multishell:/home/me/.local/share/fnm:$(cat "${dir}/path")"`,
      'printf "__ONICODE_ENV_PATH_START__\\n%s\\n__ONICODE_ENV_PATH_END__\\n" "$path"',
      'printf "__ONICODE_ENV_FNM_MULTISHELL_PATH_START__\\n%s\\n__ONICODE_ENV_FNM_MULTISHELL_PATH_END__\\n" "${multishell%/bin}"',
    ].join("\n"),
    { mode: 0o755 },
  );
  return shell;
};

effectIt.effect("re-reading an fnm login shell does not pile up its multishell folders", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-fnm-"));
    const env: NodeJS.ProcessEnv = { SHELL: fnmLoginShell(dir), PATH: "/usr/bin" };

    for (let read = 0; read < 3; read++) {
      NodeFS.writeFileSync(NodePath.join(dir, "path"), env.PATH ?? "");
      yield* refreshPathFromLoginShell().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provide(NodeServices.layer),
      );
    }
    NodeFS.rmSync(dir, { recursive: true, force: true });

    const multishells = (env.PATH ?? "")
      .split(":")
      .filter((entry) => entry.includes("fnm_multishells"));
    assert.isAtMost(multishells.length, 1, env.PATH);
  }),
);

effectIt.effect("keeps ONICODE_PREPEND_PATH ahead of login-shell PATH on refresh", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-prepend-"));
    const shell = NodePath.join(dir, "bash");
    NodeFS.writeFileSync(
      shell,
      [
        "#!/bin/sh",
        'printf "__ONICODE_ENV_PATH_START__\\n/opt/homebrew/bin:/usr/bin\\n__ONICODE_ENV_PATH_END__\\n"',
      ].join("\n"),
      { mode: 0o755 },
    );
    const env: NodeJS.ProcessEnv = {
      SHELL: shell,
      PATH: "/shims/bin:/usr/bin",
      ONICODE_PREPEND_PATH: "/shims/bin",
    };

    try {
      yield* refreshPathFromLoginShell().pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provide(NodeServices.layer),
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }

    assert.equal(env.PATH, "/shims/bin:/opt/homebrew/bin:/usr/bin");
  }),
);

effectIt.effect(
  "applies ONICODE_PREPEND_PATH even when desktop already prepared the shell environment",
  () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        HOME: "/Users/tester",
        PATH: "/opt/homebrew/bin:/usr/bin",
        ONICODE_PREPEND_PATH: "/Applications/Onicode.app/Contents/Resources/secret-broker",
      };

      yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provide(NodeServices.layer),
      );

      assert.equal(
        env.PATH,
        "/Applications/Onicode.app/Contents/Resources/secret-broker:/opt/homebrew/bin:/usr/bin",
      );
    }),
);

effectIt.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, () => Effect.succeed(true)),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(env, { PATH: "C:\\Tools;C:\\Windows" });
  }),
);

effectIt.effect("adds a directory an installer wrote to the registry after launch", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Tools;C:\\Windows" };
    const installed = "C:\\Users\\me\\AppData\\Local\\cursor-agent";

    yield* refreshWindowsPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () =>
        Effect.succeed({ PATH: `C:\\Windows;${installed}` }),
      ),
    );

    assert.deepEqual(env, { PATH: `C:\\Tools;C:\\Windows;${installed}` });
  }),
);
