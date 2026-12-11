import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { withVendorCliInstallPath } from "@onicode/provider-core/server/instanceEnvironment";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

// Effect's spawner extends the real process.env, so this test sets it and restores what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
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
        PATH: (yield* withVendorCliInstallPath({ PATH: "/opt/bin:/bin" })).PATH,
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

  it.effect(
    "emits explicit undefined for Windows mixed-case CLAUDE_CODE_ENTRYPOINT under API credentials",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-home-" });
        const host: NodeJS.ProcessEnv = {
          claude_code_entrypoint: "claude-desktop",
          ANTHROPIC_API_KEY: "sk-test",
        };
        const environment = yield* mergeClaudeProcessEnvironment(
          { homePath, enabled: true },
          undefined,
          host,
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

        expect(environment.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
        expect(environment.claude_code_entrypoint).toBeUndefined();
        expect(Object.entries(environment)).toContainEqual(["claude_code_entrypoint", undefined]);
        expect(Object.entries(environment)).toContainEqual(["CLAUDE_CODE_ENTRYPOINT", undefined]);
      }),
  );
});

it.live(
  "keeps stripped Claude session variables and ELECTRON_RUN_AS_NODE out of extendEnv spawns",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-home-" });
      const stripped = {
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "host-session",
        ELECTRON_RUN_AS_NODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
        ANTHROPIC_API_KEY: "sk-test",
      };
      const keys = [
        "CLAUDECODE",
        "CLAUDE_CODE_SESSION_ID",
        "ELECTRON_RUN_AS_NODE",
        "CLAUDE_CODE_ENTRYPOINT",
      ];
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(stripped)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const env = yield* mergeClaudeProcessEnvironment(
        { homePath, enabled: true },
        undefined,
        yield* HostProcess.Environment,
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)))`,
          ],
          { env, extendEnv: true },
        ),
      );

      expect(JSON.parse(seen)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
