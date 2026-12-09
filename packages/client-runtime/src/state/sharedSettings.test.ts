import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProfileId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  environmentProfileIdOf,
  filterLegacySharedSettingsTargets,
  filterSharedServerPatch,
  shareSameSyncProfile,
} from "./sharedSettings.ts";

describe("filterSharedServerPatch", () => {
  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});

describe("filterLegacySharedSettingsTargets", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const envC = EnvironmentId.make("env-c");
  const envD = EnvironmentId.make("env-d");
  const envOffline = EnvironmentId.make("env-offline");
  const profileOne = ProfileId.make("profile-1");
  const profileTwo = ProfileId.make("profile-2");

  const makeEnv = (
    environmentId: EnvironmentId,
    options: {
      readonly phase?: "connected" | "offline";
      readonly profileId?: ProfileId | null;
      readonly connectedConfig?: boolean;
    } = {},
  ) => ({
    environmentId,
    connection: { phase: options.phase ?? ("connected" as const) },
    serverConfig:
      options.connectedConfig === false
        ? null
        : options.profileId !== undefined
          ? { profileId: options.profileId }
          : {},
  });

  it("skips legacy fan-out to other environments in the same profile while keeping source, other profiles, and unjoined environments", () => {
    const source = makeEnv(envA, { profileId: profileOne });
    const sameProfilePeer = makeEnv(envB, { profileId: profileOne });
    const otherProfilePeer = makeEnv(envC, { profileId: profileTwo });
    const unjoinedPeer = makeEnv(envD, { profileId: null });
    const offlinePeer = makeEnv(envOffline, {
      phase: "offline",
      profileId: null,
      connectedConfig: false,
    });

    const targets = filterLegacySharedSettingsTargets(
      [source, sameProfilePeer, otherProfilePeer, unjoinedPeer, offlinePeer],
      source,
    );

    expect(targets.map((env) => env.environmentId)).toEqual([envA, envC, envD]);
    expect(shareSameSyncProfile(source, sameProfilePeer)).toBe(true);
    expect(shareSameSyncProfile(source, otherProfilePeer)).toBe(false);
    expect(shareSameSyncProfile(source, unjoinedPeer)).toBe(false);
  });

  it("keeps legacy fan-out between unjoined environments", () => {
    const unjoinedA = makeEnv(envA);
    const unjoinedB = makeEnv(envB, { profileId: null });
    const joinedC = makeEnv(envC, { profileId: profileOne });

    const targets = filterLegacySharedSettingsTargets([unjoinedA, unjoinedB, joinedC], unjoinedA);

    expect(targets.map((env) => env.environmentId)).toEqual([envA, envB, envC]);
    expect(shareSameSyncProfile(unjoinedA, unjoinedB)).toBe(false);
  });

  it("prefers live profileIdByEnvironment over stale serverConfig.profileId", () => {
    const source = makeEnv(envA);
    const peerJoinedMidSession = makeEnv(envB);
    const peerLeftMidSession = makeEnv(envC, { profileId: profileOne });
    const profileMap = new Map<EnvironmentId, ProfileId | null>([
      [envA, profileOne],
      [envB, profileOne],
      [envC, null],
    ]);

    expect(environmentProfileIdOf(peerJoinedMidSession, profileMap)).toBe(profileOne);
    expect(environmentProfileIdOf(peerLeftMidSession, profileMap)).toBeNull();

    const targets = filterLegacySharedSettingsTargets(
      [source, peerJoinedMidSession, peerLeftMidSession],
      source,
      profileMap,
    );

    expect(targets.map((env) => env.environmentId)).toEqual([envA, envC]);
  });
});
