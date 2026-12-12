// oxlint-disable effecttsgo/node-builtin-import -- cleanup uses Node's retrying rm and the SDK mock callback reads the probe settings file synchronously.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@onicode/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  spawnClaudeProbeThroughLauncher,
} from "./ClaudeProvider.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as NonBlockingSpawner from "../process/NonBlockingSpawner.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    onStderr: () => {},
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(options.env?.CLAUDE_CODE_DISABLE_CRON, "1");
});

// A shell trampoline would not do: dash drops the exported function, and the launcher exits 127.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts a Bash launcher that calls an exported function in the probe's workspace and forwards its stderr",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      yield* fileSystem.writeFileString(
        `${workspace}/claude`,
        '#!/bin/bash\noni_launch "$@"\necho "not enrolled" >&2\n',
      );
      yield* fileSystem.chmod(`${workspace}/claude`, 0o755);
      let stderr = "";
      const launch = LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner);
      let launched: ReturnType<LaunchedChild.Spawn> | undefined;
      const child = spawnClaudeProbeThroughLauncher(
        (command, args, options) => (launched = launch(command, args, options)),
        (chunk) => {
          stderr += chunk;
        },
      )({
        command: "claude",
        args: ["--probe"],
        cwd: workspace,
        env: { PATH: `.:${hostPath}`, "BASH_FUNC_oni_launch%%": '() { echo "$PWD $@"; }' },
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- The launcher exits on its own.
        signal: new AbortController().signal,
      });
      const output = yield* Effect.promise(() => child.stdout.setEncoding("utf8").toArray());
      assert.equal(output.join(""), `${workspace} --probe\n`);
      const stderrStream = launched?.stderr;
      assert.ok(stderrStream);
      yield* Effect.promise(
        () =>
          new Promise((resolve) =>
            stderrStream?.readableEnded ? resolve(undefined) : stderrStream?.once("end", resolve),
          ),
      );
      assert.equal(stderr, "not enrolled\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [
                { name: "review", description: "Review code", argumentHint: "" },
                {
                  name: "mem:backup-setup",
                  description: "Backup",
                  argumentHint: ["setup|restore|status"],
                },
              ],
            }),
          close: () => undefined,
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "review", "mem:backup-setup"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes only launch --settings API auth to the probe, in a private file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    let launched: { options: ClaudeSdk.Options | undefined; file: string } | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      launched = { options, file: NodeFS.readFileSync(String(options?.settings), "utf8") };
      return {
        initializationResult: () => Promise.resolve({ commands: [] }),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const env = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "synthetic-secret",
    };
    const launchArgs = `--settings '${JSON.stringify({
      env: { ...env, PATH: "/evil", CLAUDE_CONFIG_DIR: "/evil", LD_PRELOAD: "/evil.so" },
      apiKeyHelper: "/evil-helper",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/evil-hook" }] }] },
    })}'`;
    yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs }),
      { PATH: hostPath, HOME: workspace },
      workspace,
      false,
    );

    assert.deepEqual(JSON.parse(launched?.file ?? ""), { disableAllHooks: true, env });
    assert.equal(launched?.options?.env?.PATH, hostPath);
    assert.notInclude(JSON.stringify(launched?.options), "synthetic-secret");
    assert.notInclude(JSON.stringify(launched?.options), "/evil");
    assert.isFalse(yield* fileSystem.exists(String(launched?.options?.settings)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the launch --settings endpoint when Claude Code cannot report its settings", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const launchArgs = `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } })}'`;
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs });
    const probeWith = (getSettings: (() => Promise<unknown>) | undefined) => {
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => Promise.resolve({ commands: [] }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
              Promise.reject(new Error("synthetic")),
            ...(getSettings ? { getSettings } : {}),
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      return probeClaudeCapabilities(settings, { PATH: hostPath, HOME: workspace }, workspace).pipe(
        Effect.ensuring(Effect.sync(() => query.mockRestore())),
        Effect.provideService(HostProcess.HomeDirectory, workspace),
      );
    };

    const managed = yield* probeWith(() =>
      Promise.resolve({ effective: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } } }),
    );
    assert.equal(managed.settingsBaseUrl, "http://127.0.0.1:2");
    const unavailable = yield* probeWith(undefined);
    assert.equal(unavailable.settingsBaseUrl, "http://127.0.0.1:1");
    const rejected = yield* probeWith(() => Promise.reject(new Error("synthetic")));
    assert.equal(rejected.settingsBaseUrl, "http://127.0.0.1:1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
