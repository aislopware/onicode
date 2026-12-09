import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProfileId, ProjectId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterLegacyAutoSettleTargets,
  planAutoSettleSettingsSync,
} from "./autoSettleSettingsSync";

const reference = {
  environmentId: EnvironmentId.make("reference"),
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    sidebarAutoSettleAfterDays: 7,
    sidebarAutoSettleOnMerge: true,
    newWorktreesStartFromOrigin: false,
    continueThreadsAfterServerUpdate: false,
  },
};

describe("auto-settle settings sync", () => {
  it("applies only auto-settle defaults when another environment differs", () => {
    const target = {
      environmentId: EnvironmentId.make("remote"),
      label: "Remote",
      settings: {
        ...reference.settings,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: false,
        newWorktreesStartFromOrigin: true,
        continueThreadsAfterServerUpdate: true,
        sourceControlWritingStyle: {
          ...reference.settings.sourceControlWritingStyle,
          customInstructions: "Preserve these instructions.",
        },
      },
    };

    const plan = planAutoSettleSettingsSync(reference, [target]);
    const updated = { ...target.settings, ...plan.patch };

    expect(plan.mismatches).toEqual([target]);
    expect(updated.sidebarAutoSettleAfterDays).toBe(7);
    expect(updated.sidebarAutoSettleOnMerge).toBe(true);
    expect(updated.newWorktreesStartFromOrigin).toBe(true);
    expect(updated.continueThreadsAfterServerUpdate).toBe(true);
    expect(updated.sourceControlWritingStyle).toEqual(target.settings.sourceControlWritingStyle);
  });

  it("skips environments in the same Sync Profile while still syncing unjoined and other-profile peers", () => {
    const profileA = ProfileId.make("profile-a");
    const profileB = ProfileId.make("profile-b");
    const differingSettings = {
      ...reference.settings,
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleOnMerge: false,
    };

    const refWithProfile = {
      ...reference,
      serverConfig: { profileId: profileA },
    };
    const sameProfilePeer = {
      environmentId: EnvironmentId.make("same-profile"),
      label: "MacBook Pro",
      serverConfig: { profileId: profileA },
      settings: differingSettings,
    };
    const otherProfilePeer = {
      environmentId: EnvironmentId.make("other-profile"),
      label: "Work Box",
      serverConfig: { profileId: profileB },
      settings: differingSettings,
    };
    const unjoinedPeer = {
      environmentId: EnvironmentId.make("standalone"),
      label: "Standalone",
      serverConfig: {},
      settings: differingSettings,
    };

    const plan = planAutoSettleSettingsSync(refWithProfile, [
      sameProfilePeer,
      otherProfilePeer,
      unjoinedPeer,
    ]);

    expect(plan.mismatches.map((entry) => entry.environmentId)).toEqual([
      otherProfilePeer.environmentId,
      unjoinedPeer.environmentId,
    ]);
  });

  it("keeps per-project override fan-out across same-profile environments when projectSelected is true", () => {
    const profileA = ProfileId.make("profile-a");
    const projectA = ProjectId.make("proj-a");
    const projectB = ProjectId.make("proj-b");
    const differingSettings = {
      ...reference.settings,
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleOnMerge: false,
    };

    const refProject = {
      ...reference,
      projectId: projectA,
      serverConfig: { profileId: profileA },
    };
    const sameProfilePeerProject = {
      environmentId: EnvironmentId.make("same-profile"),
      projectId: projectB,
      label: "MacBook Pro",
      serverConfig: { profileId: profileA },
      settings: differingSettings,
    };

    const plan = planAutoSettleSettingsSync(
      refProject,
      [sameProfilePeerProject],
      new Map([
        [refProject.environmentId, profileA],
        [sameProfilePeerProject.environmentId, profileA],
      ]),
      { projectSelected: true },
    );

    expect(plan.mismatches).toEqual([sameProfilePeerProject]);
  });

  it("prefers the live profileIdByEnvironment map over stale serverConfig profileId", () => {
    const profileA = ProfileId.make("profile-a");
    const peerId = EnvironmentId.make("joined-mid-session");
    const unjoinedId = EnvironmentId.make("left-mid-session");
    const differingSettings = {
      ...reference.settings,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };

    const liveMap = new Map<EnvironmentId, ProfileId | null>([
      [reference.environmentId, profileA],
      [peerId, profileA],
      [unjoinedId, null],
    ]);

    const plan = planAutoSettleSettingsSync(
      { ...reference, serverConfig: {} },
      [
        {
          environmentId: peerId,
          label: "Joined Peer",
          serverConfig: {},
          settings: differingSettings,
        },
        {
          environmentId: unjoinedId,
          label: "Left Peer",
          serverConfig: { profileId: profileA },
          settings: differingSettings,
        },
      ],
      liveMap,
    );

    expect(plan.mismatches.map((entry) => entry.environmentId)).toEqual([unjoinedId]);
  });

  it("filters legacy fan-out targets to keep source, unjoined, and other-profile connected environments", () => {
    const profileA = ProfileId.make("profile-a");
    const profileB = ProfileId.make("profile-b");
    const sourceEnv = {
      environmentId: EnvironmentId.make("mac-mini"),
      connection: { phase: "connected" as const },
      serverConfig: { profileId: profileA },
    };
    const sameProfileEnv = {
      environmentId: EnvironmentId.make("macbook"),
      connection: { phase: "connected" as const },
      serverConfig: { profileId: profileA },
    };
    const otherProfileEnv = {
      environmentId: EnvironmentId.make("work-server"),
      connection: { phase: "connected" as const },
      serverConfig: { profileId: profileB },
    };
    const unjoinedEnv = {
      environmentId: EnvironmentId.make("standalone"),
      connection: { phase: "connected" as const },
      serverConfig: {},
    };
    const offlineEnv = {
      environmentId: EnvironmentId.make("offline"),
      connection: { phase: "offline" as const },
      serverConfig: {},
    };

    const liveMap = new Map<EnvironmentId, ProfileId | null>([
      [sourceEnv.environmentId, profileA],
      [sameProfileEnv.environmentId, profileA],
      [otherProfileEnv.environmentId, profileB],
      [unjoinedEnv.environmentId, null],
    ]);

    const eligible = filterLegacyAutoSettleTargets(
      [sourceEnv, sameProfileEnv, otherProfileEnv, unjoinedEnv, offlineEnv],
      sourceEnv,
      liveMap,
    );

    expect(eligible.map((entry) => entry.environmentId)).toEqual([
      sourceEnv.environmentId,
      otherProfileEnv.environmentId,
      unjoinedEnv.environmentId,
    ]);
  });
});
