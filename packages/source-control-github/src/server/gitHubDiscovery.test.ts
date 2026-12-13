import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ServerSettings,
  SourceControlProviderKind,
  VcsProcessSpawnError,
} from "@onicode/contracts";
import * as FeatureFlags from "@onicode/shared/FeatureFlags";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { refineUnknownRemoteProvider } from "@onicode/source-control-core/server/discovery";
import * as SourceControlRateLimit from "@onicode/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@onicode/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@onicode/source-control-core/server/SourceControlHost";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const unknownContext = (baseUrl: string) => ({
  provider: { kind: SourceControlProviderKind.make("unknown"), name: "Unknown", baseUrl },
  remoteName: "origin",
  remoteUrl: "git@code.example.test:team/project.git",
});

// The default host dies on any command, so refinement never reaches `gh`.
const makeDiscovery = (credential: GitHubRest.GitHubRest["Service"]["credential"]) =>
  GitHubSourceControlProvider.makeDiscovery.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(GitHubRest.GitHubRest)({ credential }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({ enabled: false }),
        TestSourceControlHost.layer(),
        FileSystem.layerNoop({}),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );

it.effect.each([
  { name: "a credential", credential: "found", claimed: true },
  { name: "a host turned off in Settings", credential: "disabled", claimed: true },
  { name: "no credential", credential: "missing", claimed: false },
] as const)("claims a custom-host remote with $name", (scenario) =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const discovery = yield* makeDiscovery((host) => {
      hosts.push(host);
      return scenario.credential === "found"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : scenario.credential === "disabled"
          ? Effect.fail(new GitHubCredentials.GitHubHostDisabledError({ host }))
          : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }));
    });
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: unknownContext("https://code.example.test"),
    });
    assert.deepStrictEqual(
      provider,
      scenario.claimed
        ? {
            kind: SourceControlProviderKind.make("github"),
            name: "GitHub Self-Hosted",
            baseUrl: "https://code.example.test",
          }
        : null,
    );
    assert.deepStrictEqual(hosts, ["code.example.test"]);
  }),
);

it.effect.each([
  ["github-work", "git@github-work:team/project.git"],
  ["github.com-work", "git@github.com-work:team/project.git"],
] as const)("recognizes a GitHub SSH alias on %s (%s)", ([host, remoteUrl]) =>
  Effect.gen(function* () {
    const discovery = yield* makeDiscovery((host) =>
      host === "github.com"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host })),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: { ...unknownContext(`https://${host}`), remoteUrl },
    });
    assert.deepStrictEqual(provider, {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    });
  }),
);

const decodeSettings = Schema.decodeSync(ServerSettings);
const referencedTokenSettings = decodeSettings({
  sourceControlHosts: {
    github: { tokens: { "github.com": { provider: "vault", reference: "op://v/gh" } } },
  },
});

it.effect.each([
  {
    name: "a readable",
    token: "resolved-token",
    status: "authenticated",
    detail: "the token saved in Settings",
  },
  // getWithSecrets leaves a reference its secret provider could not read in place.
  {
    name: "an unreadable",
    token: { provider: "vault", reference: "op://v/gh" },
    status: "unauthenticated",
    detail: 'secret provider "vault"',
  },
])("reports $name saved GitHub token instead of another credential", (scenario) =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const discovery = yield* GitHubSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) => {
              paths.push(input.path);
              return Effect.succeed({
                status: 200,
                headers: {},
                body: JSON.stringify({ login: "octocat" }),
                truncated: false,
                invalidUtf8: false,
              });
            },
          }),
          Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({ enabled: false }),
          FileSystem.layerNoop({}),
          Layer.effect(
            SourceControlHost.SourceControlHost,
            Effect.gen(function* () {
              const host = yield* SourceControlHost.SourceControlHost;
              return {
                ...host,
                settings: {
                  ...host.settings,
                  getWithSecrets: () =>
                    Effect.succeed(
                      decodeSettings({
                        sourceControlHosts: {
                          github: { tokens: { "github.com": scenario.token } },
                        },
                      }),
                    ),
                },
              };
            }),
          ).pipe(
            Layer.provide(
              TestSourceControlHost.layer({
                settings: referencedTokenSettings,
                process: {
                  run: () =>
                    Effect.succeed(
                      TestSourceControlHost.processOutput("", {
                        exitCode: ChildProcessSpawner.ExitCode(1),
                      }),
                    ),
                },
              }),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "environment-token" }),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const item = yield* discovery.probe("/repo");
    const authenticated = scenario.status === "authenticated";
    assert.deepStrictEqual(paths, authenticated ? ["user"] : []);
    assert.strictEqual(item.auth.status, scenario.status);
    assert.deepStrictEqual(
      item.auth.account,
      authenticated ? Option.some("octocat") : Option.none(),
    );
    assert.include(Option.getOrThrow(item.auth.detail), scenario.detail);
  }),
);

it.effect(
  "settles unknown remote refinement as null without spawning gh when gh is absent and macOS keychain is locked with stale hosts.yml",
  () =>
    Effect.gen(function* () {
      const spawns: Array<ReadonlyArray<string>> = [];
      const hostsYaml = [
        "code.example.test:",
        "    user: personal",
        "    users:",
        "        personal:",
      ].join("\n");
      const hostLayer = TestSourceControlHost.layer({
        process: {
          run: (input) =>
            Effect.suspend(() => {
              spawns.push([input.command, ...input.args]);
              return Effect.fail(
                new VcsProcessSpawnError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  cause: PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                }),
              );
            }),
        },
      });
      const fileSystemLayer = FileSystem.layerNoop({
        readFileString: (filePath) =>
          filePath === "/Users/dev/.config/gh/hosts.yml"
            ? Effect.succeed(hostsYaml)
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: filePath,
                }),
              ),
      });
      const layer = GitHubRest.layerWithDependencies.pipe(
        Layer.provideMerge(hostLayer),
        Layer.provideMerge(fileSystemLayer),
        Layer.provide(SourceControlRateLimit.layer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FeatureFlags.layerTest()),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/Users/dev")),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        Layer.provide(Layer.succeed(SpawnExecutableResolution, () => undefined)),
        Layer.provide(MacOsKeychain.layerConstant("locked")),
      );

      const verdict = yield* Effect.gen(function* () {
        const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
        const host = yield* SourceControlHost.SourceControlHost;
        return yield* refineUnknownRemoteProvider({
          specs: [discovery],
          process: host.process,
          cwd: "/repo",
          context: unknownContext("https://code.example.test"),
        });
      }).pipe(Effect.provide(layer));

      assert.deepStrictEqual(verdict, { provider: null, settled: true });
      assert.deepStrictEqual(spawns, []);
    }),
);
