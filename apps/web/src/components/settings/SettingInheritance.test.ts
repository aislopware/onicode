import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@onicode/contracts";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("labels idle compaction modes and resolves the default layer", () => {
    const cases = [
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
        [
          ["environment", "Inherits", false],
          ["built-in", "When you return", true],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
        [
          ["environment", "Never", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
    ] as const;

    for (const [settings, expected] of cases) {
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });

  it("omits Shared repo for unbound checkouts and marks Shared repo effective on bound checkouts", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true },
      },
    };
    const target = {
      environmentId,
      label: "Laptop",
      projectId,
      ...resolveProjectSettings(settings, projectId),
    };

    const unbound = settingInheritanceLayers(target, settings, "defaultAutoPull", undefined, {
      profileActive: true,
      sharedRepoActive: false,
    });
    expect(unbound.some((layer) => layer.key === "shared-repo")).toBe(false);
    expect(unbound.find((layer) => layer.key === "project")).toMatchObject({
      effective: true,
      set: true,
    });

    const bound = settingInheritanceLayers(target, settings, "defaultAutoPull", undefined, {
      profileActive: true,
      sharedRepoActive: true,
      sharedRepoLabel: "github.com/org/repo",
      checkoutOverridden: false,
    });
    expect(bound.find((layer) => layer.key === "project")).toMatchObject({
      label: "This checkout",
      value: "Inherits",
      effective: false,
      set: false,
    });
    expect(bound.find((layer) => layer.key === "shared-repo")).toMatchObject({
      label: "Shared repo (github.com/org/repo)",
      value: "On",
      effective: true,
      set: true,
    });

    const overriddenCheckout = settingInheritanceLayers(
      target,
      settings,
      "defaultAutoPull",
      undefined,
      {
        profileActive: true,
        sharedRepoActive: true,
        sharedRepoLabel: "github.com/org/repo",
        checkoutOverridden: true,
      },
    );
    expect(overriddenCheckout.find((layer) => layer.key === "project")).toMatchObject({
      label: "This checkout",
      value: "On",
      effective: true,
      set: true,
    });
    expect(overriddenCheckout.find((layer) => layer.key === "shared-repo")).toMatchObject({
      value: "Overridden locally",
      effective: false,
      set: false,
    });
  });
});
