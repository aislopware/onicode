import { ProviderInstanceId } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  makeClaudeContinuationGroupKey,
  makeClaudeCredentialKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "./ClaudeHome.ts";
import {
  buildServerProviderManagedPool,
  hasManagedPoolLaunchArg,
  isManagedZoneConfigDir,
  managedFleetUsageToServerLimits,
  stripManagedHostVariables,
} from "./ClaudeManaged.ts";
import { claudeUsageReader } from "./claudeUsage.ts";

describe("ClaudeManaged hardening & isolation", () => {
  it.effect(
    "strips inherited SCC_* and regional zone CLAUDE_CONFIG_DIR while keeping non-zone dirs",
    () =>
      Effect.gen(function* () {
        const home = "/Users/tester";
        const pathApi = yield* Path.Path;
        expect(
          isManagedZoneConfigDir(
            "/Users/tester/.config/claude-managed/zones/au",
            home,
            "darwin",
            pathApi,
          ),
        ).toBe(true);
        expect(isManagedZoneConfigDir("/Users/tester/.claude", home, "darwin", pathApi)).toBe(
          false,
        );

        const env: NodeJS.ProcessEnv = {
          SCC_POOL: "au",
          SCC_PLACEMENT_POOL: "au",
          SCC_PLACEMENT_SESSION: "sess-123",
          CLAUDE_CONFIG_DIR: "/Users/tester/.config/claude-managed/zones/au",
          PATH: "/usr/bin",
        };
        stripManagedHostVariables(env, home, "darwin", pathApi);
        expect(env.SCC_POOL).toBeUndefined();
        expect(env.SCC_PLACEMENT_POOL).toBeUndefined();
        expect(env.SCC_PLACEMENT_SESSION).toBeUndefined();
        expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
        expect(env.PATH).toBe("/usr/bin");

        const customDirEnv: NodeJS.ProcessEnv = {
          CLAUDE_CONFIG_DIR: "/Users/tester/.claude-personal",
        };
        stripManagedHostVariables(customDirEnv, home, "darwin", pathApi);
        expect(customDirEnv.CLAUDE_CONFIG_DIR).toBe("/Users/tester/.claude-personal");

        // Windows mixed-case CLAUDE_CONFIG_DIR inside managed zones is also stripped.
        const winEnv: NodeJS.ProcessEnv = {
          claude_config_dir: "C:\\Users\\tester\\.config\\claude-managed\\zones\\au",
          scc_pool: "au",
        };
        stripManagedHostVariables(winEnv, "C:\\Users\\tester", "win32", pathApi);
        expect(winEnv.claude_config_dir).toBeUndefined();
        expect(winEnv.scc_pool).toBeUndefined();

        // buildServerProviderManagedPool trims fields and drops oversized serverUrl values.
        const poolMeta = buildServerProviderManagedPool({
          status: { serverUrl: `  https://example.test/${"a".repeat(2100)}  ` },
          poolName: "  au  ",
          poolInfo: { name: "au", egressZone: "au", countryCode: " AU ", activeAccounts: 1 },
          egressZone: "  au  ",
        });
        expect(poolMeta).toEqual({
          pool: "au",
          egressZone: "au",
          countryCode: "AU",
          activeAccounts: 1,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("detects --pool flags in launchArgs before --", () => {
    expect(hasManagedPoolLaunchArg("--pool au --verbose")).toBe(true);
    expect(hasManagedPoolLaunchArg("--pool=au")).toBe(true);
    expect(hasManagedPoolLaunchArg("--verbose -- --pool au")).toBe(false);
    expect(hasManagedPoolLaunchArg("--verbose")).toBe(false);
  });

  it("converts managed FleetUsage ratios (0..10) into ServerProviderUsageLimits", () => {
    const limits = managedFleetUsageToServerLimits(
      {
        accounts: 5,
        windows: [
          { window: "five_hour", utilization: 0.12, resetsAt: "2026-12-12T11:00:00Z" },
          { window: "seven_day", utilization: 0.78, resetsAt: "2026-12-13T00:00:00.459Z" },
        ],
        limits: [{ kind: "weekly_scoped", scope: "Opus 5.5", utilization: 0.45, resetsAt: null }],
        observedAt: "2026-12-12T07:15:00Z",
      },
      "2026-12-12T07:20:00Z",
    );
    expect(limits).toBeDefined();
    expect(limits?.checkedAt).toBe("2026-12-12T07:15:00.000Z");
    expect(limits?.windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        windowDurationMins: 300,
        usedPercent: 12,
        resetsAt: "2026-12-12T11:00:00.000Z",
      },
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: 10080,
        usedPercent: 78,
        resetsAt: "2026-12-13T00:00:00.459Z",
      },
      {
        id: "seven_day_opus_5_5",
        kind: "weekly",
        label: "Weekly · Opus 5.5",
        windowDurationMins: 10080,
        usedPercent: 45,
      },
    ]);
  });

  it.effect(
    "separates credentialKey from continuationKey and isolates managed zones/endpoints",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-managed-" });
        const hostLayer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.HomeDirectory, tempHome),
          Layer.succeed(HostProcess.Platform, "darwin" as const),
        );

        yield* Effect.gen(function* () {
          const defaultHome = path.join(tempHome, ".claude");
          const auZone = path.join(tempHome, ".config", "claude-managed", "zones", "au");
          yield* fs.makeDirectory(defaultHome, { recursive: true });
          yield* fs.makeDirectory(auZone, { recursive: true });

          // Normal Claude with custom endpoint: continuationKey differs, credentialKey matches
          const credA = yield* makeClaudeCredentialKey({ homePath: "" }, {});
          const credB = yield* makeClaudeCredentialKey(
            { homePath: "" },
            { ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_API_KEY: "sk-1" },
          );
          expect(credA).toBe(credB);

          const contDefault = yield* makeClaudeContinuationGroupKey({ homePath: "" }, {});
          const contGateway1 = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_API_KEY: "sk-1" },
          );
          const contGateway2 = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1", ANTHROPIC_API_KEY: "sk-rotated" },
          );
          expect(contDefault).not.toBe(contGateway1);
          expect(contGateway1).toBe(contGateway2);

          // Managed Claude: verified same zone shares key, cross-zone differs, unknown zone fails closed by pool
          const mainVn = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { SCC_POOL: "main" },
            {
              managed: {
                serverUrl: "https://cc.jmango360.dev",
                pool: "main",
                egressZone: "default",
                transcriptHome: defaultHome,
              },
            },
          );
          const teamVn = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { SCC_POOL: "team" },
            {
              managed: {
                serverUrl: "https://cc.jmango360.dev",
                pool: "team",
                egressZone: "default",
                transcriptHome: defaultHome,
              },
            },
          );
          const au = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { SCC_POOL: "au" },
            {
              managed: {
                serverUrl: "https://cc.jmango360.dev",
                pool: "au",
                egressZone: "au",
                transcriptHome: auZone,
              },
            },
          );
          const unknownPool = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { SCC_POOL: "team" },
            {
              managed: {
                serverUrl: "https://cc.jmango360.dev",
                pool: "team",
                egressZone: undefined,
                transcriptHome: defaultHome,
              },
            },
          );
          expect(mainVn).toBe(teamVn);
          expect(mainVn).not.toBe(au);
          expect(mainVn).not.toBe(unknownPool);

          // Managed spawn env strips CLAUDE_CONFIG_DIR and inherited SCC_* while preserving instance SCC_POOL
          const merged = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: false },
            [{ name: "SCC_POOL", value: "main", sensitive: false }],
            {
              SCC_PLACEMENT_POOL: "au",
              SCC_PLACEMENT_SESSION: "old-session",
              CLAUDE_CONFIG_DIR: auZone,
            },
          );
          expect(merged.SCC_POOL).toBe("main");
          expect(merged.SCC_PLACEMENT_POOL).toBeUndefined();
          expect(merged.SCC_PLACEMENT_SESSION).toBeUndefined();
          expect(merged.CLAUDE_CONFIG_DIR).toBeUndefined();

          const managedEnv = yield* makeClaudeEnvironment(
            { homePath: "~/.claude-custom" },
            merged,
            { isManaged: true },
          );
          expect(managedEnv.CLAUDE_CONFIG_DIR).toBeUndefined();

          // claudeUsageReader ignores an inherited managed zone CLAUDE_CONFIG_DIR and scans both
          // ~/.claude/projects and regional zone directories read-only.
          expect(claudeUsageReader.kind).toBe("transcripts");
          if (claudeUsageReader.kind !== "transcripts") return;
          const dirs = yield* claudeUsageReader.directories(
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              configured: true,
              config: {
                enabled: true,
                binaryPath: "claude",
                homePath: "",
                customModels: [],
                launchArgs: "",
                autoCompactWindow: "",
                idleCompaction: "default",
              },
              environment: { CLAUDE_CONFIG_DIR: auZone },
            },
            { awaitRefresh: false },
          );
          expect(dirs.map((entry) => entry.dir)).toContain(path.resolve(defaultHome, "projects"));
          expect(dirs.map((entry) => entry.dir)).toContain(path.resolve(auZone, "projects"));
        }).pipe(Effect.provide(hostLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
