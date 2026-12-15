import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@onicode/contracts";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

const firstId = "first" as EnvironmentId;
const secondId = "second" as EnvironmentId;
const firstProject = "first-project" as ProjectId;
const secondProject = "second-project" as ProjectId;

describe("mobile usage-limit settings across environments", () => {
  it.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
    "shows %s as mixed and can enable it everywhere without changing other settings",
    (key) => {
      const targets = resolveMobileSettingsTargets(
        [
          environment(firstId, { ...DEFAULT_SERVER_SETTINGS, [key]: true }),
          environment(secondId, { ...DEFAULT_SERVER_SETTINGS, [key]: false }),
        ],
        null,
      );

      expect(uniformMobileSetting(targets, key)).toBeNull();
      const writes = planMobileScopedSettingsPatch(targets, false, { [key]: true });
      expect(writes).toEqual([
        { environmentId: firstId, patch: { [key]: true } },
        { environmentId: secondId, patch: { [key]: true } },
      ]);
      const updatedTargets = targets.map((target) => ({
        ...target,
        settings: {
          ...target.settings,
          [key]:
            writes.find((write) => write.environmentId === target.environment.environmentId)?.patch[
              key
            ] ?? target.settings[key],
        },
      }));
      expect(uniformMobileSetting(updatedTargets, key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(0, 1), key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(1), key)).toBe(false);
      expect(uniformMobileSetting([], key)).toBeNull();
    },
  );
});

function environment(environmentId: EnvironmentId, settings: ServerSettings): SettingsTarget {
  return {
    environmentId,
    serverConfig: {
      settings,
      environment: {
        capabilities: {},
      },
    },
  } as unknown as SettingsTarget;
}

describe("mobile project settings scope", () => {
  it("edits each checkout's own override without changing either environment default", () => {
    const firstSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "paragraph",
      projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } },
    };
    const secondSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "turn",
      projectSettingsOverrides: {},
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, firstSettings), environment(secondId, secondSettings)],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );

    const writes = planMobileScopedSettingsPatch(targets, true, {
      responseStreamingMode: "turn",
    });
    expect(writes).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrideKeys: {
            [firstProject]: { set: { responseStreamingMode: "turn" }, unset: [] },
          },
        },
      },
      {
        environmentId: secondId,
        patch: {
          projectSettingsOverrideKeys: {
            [secondProject]: { set: { responseStreamingMode: "turn" }, unset: [] },
          },
        },
      },
    ]);
    expect(
      applyServerSettingsPatch(firstSettings, writes[0]!.patch).projectSettingsOverrides[
        firstProject
      ],
    ).toEqual({ defaultAutoPull: true, responseStreamingMode: "turn" });
    expect(firstSettings.responseStreamingMode).toBe("paragraph");
    expect(secondSettings.responseStreamingMode).toBe("turn");
  });

  it("keeps a key another device stored after this device's copy, where the server merges keys", () => {
    const copy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [firstProject]: { defaultThreadEnvMode: "worktree" } },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, copy)],
      [{ environmentId: firstId, id: firstProject }],
    );
    const stored: ServerSettings = {
      ...copy,
      projectSettingsOverrides: {
        [firstProject]: { defaultThreadEnvMode: "worktree", responseStreamingMode: "turn" },
      },
    };
    const [write] = planMobileScopedSettingsPatch(targets, true, { defaultThreadEnvMode: null });
    expect(
      applyServerSettingsPatch(stored, write!.patch).projectSettingsOverrides[firstProject],
    ).toEqual({ responseStreamingMode: "turn" });
  });

  it("resets only the selected page's override and rejects environment-wide writes", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
      },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings)],
      [{ environmentId: firstId, id: firstProject }],
    );

    expect(planMobileScopedSettingsClear(targets, ["responseStreamingMode"])).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrideKeys: {
            [firstProject]: { set: {}, unset: ["responseStreamingMode"] },
          },
        },
      },
    ]);
    expect(
      planMobileScopedSettingsPatch(targets, true, { enableProviderUpdateChecks: false }),
    ).toEqual([]);
  });
});

describe("managed settings across environments", () => {
  it("names the manager when any selected environment locks the setting", () => {
    const managed = {
      ...environment(secondId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(secondId, DEFAULT_SERVER_SETTINGS).serverConfig,
        managedPolicy: { organization: "Example Corp", lockedSettings: ["storageCleanup"] },
      },
    } as SettingsTarget;
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, DEFAULT_SERVER_SETTINGS), managed],
      null,
    );

    expect(managedSettingReason(targets, ["storageCleanup.logsAfterDays"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull", "storageCleanup"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull"])).toBeUndefined();
    expect(managedSettingReason(targets.slice(0, 1), ["storageCleanup"])).toBeUndefined();
  });
});

describe("mobile sync profile write deduplication", () => {
  it("writes a shared setting once per sync profile instead of fanning out to both synced peers", () => {
    const syncedFirst = {
      ...environment(firstId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(firstId, DEFAULT_SERVER_SETTINGS).serverConfig,
        profileId: "prof-shared" as never,
      },
    } as SettingsTarget;
    const syncedSecond = {
      ...environment(secondId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(secondId, DEFAULT_SERVER_SETTINGS).serverConfig,
        profileId: "prof-shared" as never,
      },
    } as SettingsTarget;
    const targets = resolveMobileSettingsTargets([syncedFirst, syncedSecond], null);

    const writes = planMobileScopedSettingsPatch(targets, false, { defaultAutoPull: true });
    expect(writes).toEqual([{ environmentId: firstId, patch: { defaultAutoPull: true } }]);

    // When firstId has a local override for defaultAutoPull (or lacks write scope), prefer secondId.
    const scoredWrites = planMobileScopedSettingsPatch(
      targets,
      false,
      { defaultAutoPull: true },
      {
        writableEnvironmentIds: new Set([firstId, secondId]),
        machineOverridesByEnvironment: new Map([
          [firstId, new Set(["settings/defaultAutoPull"])],
          [secondId, new Set()],
        ]),
      },
    );
    expect(scoredWrites).toEqual([{ environmentId: secondId, patch: { defaultAutoPull: true } }]);
  });
});
