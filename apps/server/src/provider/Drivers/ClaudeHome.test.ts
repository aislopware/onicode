import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@onicode/shared/HostProcess";

import {
  claudeLocalSettingsDirectory,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  it.effect("finds the main checkout from a worktree whose name holds a line separator", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-local-" });
      const worktree = path.join(repo, ".claude", "worktrees", "feature\u2028tools");
      const worktreeGitDir = path.join(repo, ".git", "worktrees", "feature\u2028tools");
      yield* fileSystem.makeDirectory(worktree, { recursive: true });
      yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");

      expect(yield* claudeLocalSettingsDirectory(worktree)).toBe(repo);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );

    it.effect("gives a symlinked Claude home the continuation key of its target", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
        const target = path.join(root, ".claude");
        const link = path.join(root, ".claude-second-account");
        yield* fileSystem.makeDirectory(target);
        yield* fileSystem.symlink(target, link);

        const direct = yield* makeClaudeContinuationGroupKey({ homePath: target });
        expect(yield* makeClaudeContinuationGroupKey({ homePath: link })).toBe(direct);
        expect(
          yield* makeClaudeContinuationGroupKey({ homePath: "" }, { CLAUDE_CONFIG_DIR: link }),
        ).toBe(direct);
        // The spawned process keeps the literal path, because Claude keys its login by that path.
        expect((yield* makeClaudeEnvironment({ homePath: link })).CLAUDE_CONFIG_DIR).toBe(link);
      }).pipe(Effect.scoped),
    );

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );
  });

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes onicode unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: "host-session",
          CLAUDE_CODE_CHILD_NOTES_DIR: "/tmp/host-session/started",
          CLAUDE_CODE_HOST_WORKTREE_FENCE: "/host/worktree",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "onicode",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
          CLAUDE_CODE_DISABLE_ARTIFACT: "1",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );

  it.effect("keeps reading host variables set after it was built", () =>
    Effect.gen(function* () {
      const host: NodeJS.ProcessEnv = { PATH: "/bin", CLAUDECODE: "1" };
      const config = { homePath: "/tmp/oni-claude-late-host", enabled: true };
      const environment = yield* makeClaudeEnvironment(
        config,
        yield* mergeClaudeProcessEnvironment(config, undefined, host),
      );
      // The desktop's shell snapshot reaches the host after the adapter is built.
      host.PATH = "/opt/bin:/bin";
      host.SSL_CERT_FILE = "/etc/ca.pem";
      expect({ ...environment }).toEqual({
        PATH: "/opt/bin:/bin",
        SSL_CERT_FILE: "/etc/ca.pem",
        CLAUDE_CODE_ENTRYPOINT: "onicode",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
        CLAUDE_CODE_DISABLE_ARTIFACT: "1",
        CLAUDE_CONFIG_DIR: yield* resolveClaudeHomePath(config),
      });
    }),
  );

  it.effect(
    "keeps the SDK's entrypoint for API credentials, and Onicode's defaults yield to the user's",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-home-" });
        const settingsPath = path.join(homePath, "settings.json");
        const merged = (host: NodeJS.ProcessEnv, settings: unknown = {}) =>
          fileSystem.writeFileString(settingsPath, JSON.stringify(settings)).pipe(
            Effect.andThen(
              mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
            ),
            Effect.map((environment) => ({ ...environment })),
          );
        const sdkDefault = (host: NodeJS.ProcessEnv, settings?: unknown) =>
          merged(host, settings).pipe(
            Effect.map((environment) => environment.CLAUDE_CODE_ENTRYPOINT),
          );

        expect(yield* sdkDefault({ ANTHROPIC_API_KEY: "sk-test" })).toBeUndefined();
        expect(yield* sdkDefault({ ANTHROPIC_AUTH_TOKEN: "token" })).toBeUndefined();
        expect(yield* sdkDefault({}, { apiKeyHelper: "~/bin/key" })).toBeUndefined();
        expect(
          yield* sdkDefault({}, { env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } }),
        ).toBeUndefined();
        expect(yield* sdkDefault({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(
          "onicode",
        );
        expect(yield* merged({ ANTHROPIC_API_KEY: "sk-test" })).toEqual({
          ANTHROPIC_API_KEY: "sk-test",
        });

        expect(
          yield* merged({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }, { enableArtifact: true }),
        ).toEqual({ CLAUDE_CODE_ENTRYPOINT: "onicode", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" });
        expect(
          yield* merged({}, { autoCompactWindow: 250000, env: { CLAUDE_CODE_ARTIFACT: "1" } }),
        ).toEqual({ CLAUDE_CODE_ENTRYPOINT: "onicode" });
      }),
  );
});
