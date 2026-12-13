import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderId,
  SecretProviderKind,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@onicode/contracts";
import type * as SourceControlHost from "@onicode/source-control-core/server/SourceControlHost";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import * as TestSourceControlHost from "@onicode/source-control-testing/TestSourceControlHost";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const ghOnPath = Layer.succeed(SpawnExecutableResolution, (command) =>
  command === "gh" ? "/usr/bin/gh" : undefined,
);
const ghMissingFromPath = Layer.succeed(SpawnExecutableResolution, () => undefined);

const TOKEN_VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

const ENTERPRISE_TOKEN_VARIABLES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

const hostSettings = (
  hosts: Record<string, { readonly account?: string; readonly enabled?: boolean }>,
) =>
  Object.fromEntries(
    Object.entries(hosts).map(([host, choice]) => [host, { enabled: true, ...choice }]),
  );

function harness(
  hosts: Record<string, { readonly account?: string; readonly enabled?: boolean }> = {},
  signedOut: ReadonlyArray<string> = [],
  tokens: Record<string, string> = {},
  activeLogin: string | null = "personal",
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      calls.push(input.args);
      if (input.args[0] === "config") {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: activeLogin === null ? "" : `${activeLogin}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      const user = input.args[input.args.indexOf("--user") + 1];
      if (input.args.includes("--user") && user !== undefined && signedOut.includes(user)) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      // gh hands the enterprise variables to every host but github.com.
      const fromEnterpriseEnv = input.args.includes("github.com")
        ? undefined
        : ENTERPRISE_TOKEN_VARIABLES.map(
            (name) =>
              (input.env !== undefined && name in input.env ? input.env : process.env)[name],
          ).find(Boolean);
      if (fromEnterpriseEnv !== undefined) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: `${fromEnterpriseEnv}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        // The active login's token is the one gh hands over when no login is named.
        stdout:
          !input.args.includes("--user") || user === activeLogin
            ? "active-token\n"
            : `token-for-${user}\n`,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    });
  const layer = GitHubCredentials.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { github: { hosts: hostSettings(hosts), tokens } },
        }),
        process: { run },
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(ghOnPath),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
      ),
    ),
  );
  return { layer, calls };
}

describe("GitHubCredentials", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("lets an environment token win over a pinned account, as gh does", () => {
    vi.stubEnv("GH_TOKEN", "from-env");
    const { layer, calls } = harness({ "github.com": { account: "work" } });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("from-env");
      expect(credential.source).toBe("env");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks up a changed account on the next request without a restart", () => {
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("active-token");
      // gh names its active login, so an error can say whose token was refused.
      expect(active.account).toBe("personal");
      expect(GitHubCredentials.credentialAccessHint(active)).toContain(
        "the gh account personal for github.com",
      );

      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { account: "work", enabled: true } } },
        },
      });
      const picked = yield* credentials.get("github.com");
      expect(Redacted.value(picked.token)).toBe("token-for-work");
      expect(picked.account).toBe("work");
      const hint = GitHubCredentials.credentialAccessHint(picked);
      expect(hint).toContain("the gh account work for github.com");
      expect(hint).not.toContain(Redacted.value(picked.token));

      yield* settings.update({
        sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
      });
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubHostDisabledError",
      );

      yield* settings.update({ sourceControlHosts: { github: { hosts: {} } } });
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("active-token");
      expect(calls).toHaveLength(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks gh again once the desktop hands over another GH_CONFIG_DIR", () => {
    vi.stubEnv("GH_CONFIG_DIR", "");
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      yield* credentials.get("github.com");
      yield* credentials.get("github.com");
      expect(calls).toHaveLength(2);
      vi.stubEnv("GH_CONFIG_DIR", "/home/user/.config/gh-work");
      yield* credentials.get("github.com");
      expect(calls).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to the active login when the pinned one is no longer signed in", () => {
    const { layer, calls } = harness({ "github.com": { account: "gone" } }, ["gone"]);
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("active-token");
      // The active login served the token, so the pinned one must not be reported as used.
      expect(credential.account).toBe("personal");
      expect(calls).toEqual([
        ["auth", "token", "--hostname", "github.com", "--user", "gone"],
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com", "--user", "personal"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["active-token", "ghp_0123456789abcdefghijklmnopqrstuvwxyz"])(
    "hands over the token without a name when gh answers %s for its active login",
    (answer) => {
      const { layer } = harness({}, [], {}, answer);
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const credential = yield* credentials.get("github.com");
        expect(credential.account).toBeUndefined();
        expect(GitHubCredentials.credentialAccessHint(credential)).toContain(
          "the active gh account for github.com",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("uses a token saved in Settings before GH_TOKEN and gh", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness({}, [], { "github.com": "saved-token" });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("saved-token");
      expect(credential.source).toBe("settings");

      // A reference left in place by getWithSecrets is one its secret provider could not read.
      yield* settings.update({
        secretProviders: {
          [SecretProviderId.make("vault")]: {
            kind: SecretProviderKind.make("one_password"),
            label: "Work vault",
            config: {},
          },
        },
        sourceControlHosts: {
          github: {
            tokens: {
              "github.com": { provider: SecretProviderId.make("vault"), reference: "gh#token" },
            },
          },
        },
      });
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("SettingsSecretUnresolvedError");
      expect(error.message).toContain('"Work vault"');
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(ENTERPRISE_TOKEN_VARIABLES)(
    "keeps %s away from a host other than GH_HOST",
    (name) => {
      vi.stubEnv("GH_HOST", "ghe.corp.example");
      vi.stubEnv(name, "enterprise-secret");
      const { layer } = harness();
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const other = yield* credentials.get("git.other.example");
        expect(Redacted.value(other.token)).toBe("active-token");
        const own = yield* credentials.get("ghe.corp.example");
        expect(Redacted.value(own.token)).toBe("enterprise-secret");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("never hands a token to a host that is not a plain hostname", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (const host of ["evil.com#.ghe.com", "evil.com/.ghe.com", "user@x.ghe.com"]) {
        expect(GitHubCredentials.environmentToken(host, { GH_TOKEN: "env-token" })).toBeNull();
        expect((yield* Effect.flip(credentials.get(host)))._tag).toBe("GitHubNotSignedInError");
      }
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "blocks keyring-backed hosts on macOS while locked, surfaces the message, caches briefly, and enforces per-host scoping",
    () => {
      vi.stubEnv("GH_TOKEN", "dotcom-only-token");
      const calls: Array<ReadonlyArray<string>> = [];
      const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
        Effect.sync(() => {
          calls.push(input.args);
          return {
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: input.args[0] === "config" ? "personal\n" : "plaintext-gh-token\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        });
      const hostsYaml = [
        "ghe-keyring.example.com:",
        "    user: personal",
        "    users:",
        "        Personal:",
        "ghe-plain.example.com:",
        "    user: Personal",
        "    users:",
        "        Personal:",
        "            oauth_token: gho_plain",
      ].join("\n");
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(TestSourceControlHost.layer({ process: { run } })),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          FileSystem.layerNoop({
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
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/Users/dev")),
        Layer.provide(Layer.succeed(HostProcess.Environment, { GH_TOKEN: "dotcom-only-token" })),
        Layer.provide(ghOnPath),
        Layer.provide(MacOsKeychain.layerConstant("locked")),
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        // GH_TOKEN must not bypass the locked-keychain guard for an enterprise host.
        const error = yield* Effect.flip(credentials.get("ghe-keyring.example.com"));
        expect(error._tag).toBe("GitHubCliFailedError");
        expect(error.message).toContain("macOS login keychain is locked");
        // Second call hits the brief 2s keychain-blocked cache without spawning `gh config get` again.
        const second = yield* Effect.flip(credentials.get("ghe-keyring.example.com"));
        expect(second._tag).toBe("GitHubCliFailedError");
        expect(calls).toEqual([["config", "get", "user", "--host", "ghe-keyring.example.com"]]);

        // Plaintext host in the same hosts.yml still succeeds while Keychain is locked.
        const plain = yield* credentials.get("ghe-plain.example.com");
        expect(Redacted.value(plain.token)).toBe("plaintext-gh-token");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "caches GitHubCliTimeoutError briefly instead of retrying immediately in a loop",
    () => {
      let tokenAttempts = 0;
      const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
        input.args[0] === "config"
          ? Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "personal\n",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })
          : Effect.suspend(() => {
              tokenAttempts += 1;
              return Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  timeoutMs: 10_000,
                }),
              );
            });
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(TestSourceControlHost.layer({ process: { run } })),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        Layer.provide(ghOnPath),
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(tokenAttempts).toBe(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails immediately with GitHubCliMissingError without spawning gh or hitting macOS keychain checks when gh is absent from PATH",
    () => {
      const calls: Array<ReadonlyArray<string>> = [];
      const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
        Effect.suspend(() => {
          calls.push(input.args);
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
        });
      const hostsYaml = [
        "ghe-stale.example.com:",
        "    user: personal",
        "    users:",
        "        personal:",
      ].join("\n");
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
              sourceControlHosts: {
                github: {
                  hosts: hostSettings({ "ghe-pinned.example.com": { account: "work" } }),
                  tokens: { "ghe-saved.example.com": "saved-token" },
                },
              },
            }),
            process: { run },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          FileSystem.layerNoop({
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
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/Users/dev")),
        Layer.provide(Layer.succeed(HostProcess.Environment, { GH_TOKEN: "dotcom-env-token" })),
        Layer.provide(ghMissingFromPath),
        Layer.provide(MacOsKeychain.layerConstant("locked")),
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        // Stale hosts.yml + locked macOS keychain must still report missing gh, not keychainBlocked.
        const staleError = yield* Effect.flip(credentials.get("ghe-stale.example.com"));
        expect(staleError._tag).toBe("GitHubCliMissingError");
        // Pinned account also fails immediately with GitHubCliMissingError and 0 spawns.
        const pinnedError = yield* Effect.flip(credentials.get("ghe-pinned.example.com"));
        expect(pinnedError._tag).toBe("GitHubCliMissingError");
        // Env and Settings tokens still resolve when gh is missing.
        const envCredential = yield* credentials.get("github.com");
        expect(Redacted.value(envCredential.token)).toBe("dotcom-env-token");
        expect(envCredential.source).toBe("env");
        const savedCredential = yield* credentials.get("ghe-saved.example.com");
        expect(Redacted.value(savedCredential.token)).toBe("saved-token");
        expect(savedCredential.source).toBe("settings");
        expect(calls).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails with GitHubCliMissingError when real PATH resolution finds no gh executable",
    () => {
      const calls: Array<ReadonlyArray<string>> = [];
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            process: {
              run: (input) =>
                Effect.suspend(() => {
                  calls.push(input.args);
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
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "" })),
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const error = yield* Effect.flip(credentials.get("code.example.test"));
        expect(error._tag).toBe("GitHubCliMissingError");
        expect(calls).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("honors a caller SpawnExecutableResolution override back to defaultValue()", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const layer = GitHubCredentials.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          process: {
            run: (input) =>
              Effect.sync(() => {
                calls.push(input.args);
                throw new Error("Unexpected gh spawn");
              }),
          },
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "" })),
      Layer.provide(ghOnPath),
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(
        credentials
          .get("reset.example.test")
          .pipe(
            Effect.provideService(
              SpawnExecutableResolution,
              SpawnExecutableResolution.defaultValue(),
            ),
          ),
      );
      expect(error._tag).toBe("GitHubCliMissingError");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
