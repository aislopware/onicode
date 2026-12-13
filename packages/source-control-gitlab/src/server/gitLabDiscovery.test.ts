import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@onicode/source-control-core/shared/definition";
import {
  probeSourceControlProvider,
  refineUnknownRemoteProvider,
} from "@onicode/source-control-core/server/discovery";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import * as TestSourceControlHost from "@onicode/source-control-testing/TestSourceControlHost";
import { processOutput } from "@onicode/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const onPath = (command: string) => `/usr/bin/${command}`;

// Without `--all`, glab 1.79+ checks only the current host unless that is gitlab.com.
it.effect("reports a signed-in host when glab's default host is signed out", () =>
  Effect.gen(function* () {
    const defaultHostOnly = `gitlab.gnome.org
  x gitlab.gnome.org: API call failed: GET https://gitlab.gnome.org/api/v4/user: 401 {message: 401 Unauthorized}
`;
    const allHosts = `gitlab.com
  ✓ Logged in to gitlab.com as gitlab-user (/home/user/.config/glab-cli/config.yml)
${defaultHostOnly}`;
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.124.0\n")
              : processOutput(args.includes("--all") ? allHosts : defaultHostOnly, {
                  exitCode: ChildProcessSpawner.ExitCode(1),
                }),
          ),
      },
    });
    assert.strictEqual(item.auth.status, "authenticated");
    assert.deepStrictEqual(item.auth.account, Option.some("gitlab-user"));
    assert.deepStrictEqual(item.auth.host, Option.some("gitlab.com"));
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("sends the environment token only to glab's default host while probing", () =>
  Effect.gen(function* () {
    const withheld = { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" };
    const probes: Array<readonly [string, unknown]> = [];
    const process: Parameters<typeof probeSourceControlProvider>[0]["process"] = {
      run: ({ args, env }) => {
        if (args[0] !== "--version") probes.push([args.join(" "), env]);
        return Effect.succeed(
          processOutput("", {
            stderr: "No GitLab instances have been authenticated with glab.\n",
            exitCode: ChildProcessSpawner.ExitCode(1),
          }),
        );
      },
    };
    const remoteUrl = "https://self-hosted.example.test/group/project.git";
    const remote = parseGitRemoteHost(remoteUrl);
    assert.ok(remote);
    yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process,
    });
    yield* refineUnknownRemoteProvider({
      specs: [GitLabSourceControlProvider.discovery],
      cwd: "/repo",
      context: { provider: unknownRemoteProvider(remote), remoteName: "origin", remoteUrl },
      process,
    });
    assert.deepStrictEqual(probes, [
      ["auth status", withheld],
      ["auth status --all", withheld],
      ["auth status --hostname gitlab.com", {}],
      ["auth status --hostname self-hosted.example.test", withheld],
    ]);
  }).pipe(
    Effect.provideService(HostProcess.Environment, { GITLAB_TOKEN: "default-host-token" }),
    Effect.provideService(SpawnExecutableResolution, onPath),
  ),
);

it.effect.each([
  {
    name: "without relying on host naming",
    remoteUrl: "https://self-hosted.example.test/group/project.git",
    host: "self-hosted.example.test",
    stdout: `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
    exitCode: 1,
  },
  {
    name: "on a non-standard port",
    remoteUrl: "https://self-hosted.example.test:8443/group/project.git",
    host: "self-hosted.example.test:8443",
    stdout: `self-hosted.example.test:8443
  ✓ Logged in to self-hosted.example.test:8443 as gitlab-user
  ✓ Token found: ******
`,
    exitCode: 0,
  },
  {
    name: "from an SCP remote whose login holds an at sign",
    remoteUrl: "alice@corp.com@self-hosted.example.test:group/project.git",
    host: "self-hosted.example.test",
    stdout: `self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
`,
    exitCode: 0,
  },
] as const)("claims a self-hosted remote glab is signed in to $name", (scenario) =>
  Effect.gen(function* () {
    const remote = parseGitRemoteHost(scenario.remoteUrl);
    assert.ok(remote);
    const asked: Array<ReadonlyArray<string>> = [];
    const verdict = yield* refineUnknownRemoteProvider({
      specs: [GitLabSourceControlProvider.discovery],
      cwd: "/repo",
      context: {
        provider: unknownRemoteProvider(remote),
        remoteName: "origin",
        remoteUrl: scenario.remoteUrl,
      },
      process: {
        run: ({ command, args }) => {
          asked.push([command, ...args]);
          return Effect.succeed(
            processOutput(scenario.stdout, {
              exitCode: ChildProcessSpawner.ExitCode(scenario.exitCode),
            }),
          );
        },
      },
    });
    assert.deepStrictEqual(asked, [["glab", "auth", "status", "--hostname", scenario.host]]);
    assert.strictEqual(verdict.provider?.kind, "gitlab");
    assert.strictEqual(verdict.settled, true);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("skips missing glab during managed-cli unknown-remote refinement", () =>
  Effect.gen(function* () {
    const remoteUrl = "https://self-hosted.example.test/group/project.git";
    const remote = parseGitRemoteHost(remoteUrl);
    assert.ok(remote);
    const spec = yield* GitLabSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: () => Effect.die("A missing glab CLI must not be launched"),
            },
          }),
          FileSystem.layerNoop({
            readFileString: () =>
              Effect.succeed("hosts:\n  self-hosted.example.test:\n    use_keyring: true\n"),
          }),
          MacOsKeychain.layerConstant("locked"),
        ),
      ),
    );
    const verdict = yield* refineUnknownRemoteProvider({
      specs: [spec],
      cwd: "/repo",
      context: { provider: unknownRemoteProvider(remote), remoteName: "origin", remoteUrl },
      process: {
        run: () => Effect.die("A missing glab CLI must not be launched"),
      },
    });
    assert.strictEqual(verdict.provider, null);
    assert.strictEqual(verdict.settled, true);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(SpawnExecutableResolution, () => undefined),
  ),
);

it.effect("resolves relative POSIX PATH entries against the probe cwd before skipping glab", () => {
  let resolvedPathEnv: string | undefined;
  return Effect.gen(function* () {
    const remoteUrl = "https://self-hosted.example.test/group/project.git";
    const remote = parseGitRemoteHost(remoteUrl);
    assert.ok(remote);
    const spec = yield* GitLabSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: () =>
                Effect.succeed(
                  processOutput(
                    "self-hosted.example.test\n  ✓ Logged in to self-hosted.example.test as alice\n",
                  ),
                ),
            },
          }),
          FileSystem.layerNoop({}),
          MacOsKeychain.layerConstant("unlocked"),
        ),
      ),
    );
    const verdict = yield* refineUnknownRemoteProvider({
      specs: [spec],
      cwd: "/work/alias/repo",
      context: { provider: unknownRemoteProvider(remote), remoteName: "origin", remoteUrl },
      process: {
        run: () => Effect.die("managed-cli uses its host process"),
      },
    });
    assert.strictEqual(resolvedPathEnv, "/work/actual/bin:/usr/bin");
    assert.strictEqual(verdict.provider?.kind, "gitlab");
    assert.strictEqual(verdict.settled, true);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Environment, { PATH: "../bin:/usr/bin" }),
    Effect.provide(
      FileSystem.layerNoop({
        realPath: (target) =>
          Effect.succeed(target === "/work/alias/repo" ? "/work/actual/repo" : target),
      }),
    ),
    Effect.provideService(SpawnExecutableResolution, (_cmd, _platform, env) => {
      resolvedPathEnv = env.PATH;
      return env.PATH?.includes("/work/actual/bin") ? "/work/actual/bin/glab" : undefined;
    }),
  );
});
