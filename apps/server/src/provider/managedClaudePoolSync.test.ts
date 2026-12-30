import { it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@onicode/contracts/providerInstance";
import { type ProviderPoolConfig, ProviderPoolId } from "@onicode/contracts/providerPool";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@onicode/contracts/settings";
import { IMPLICIT_CLAUDE_MANAGED_POOL_ID as MANAGED } from "@onicode/shared/providerPools";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { ServerSettingsService } from "../serverSettings.ts";
import { planManagedClaudeSync } from "./managedClaudePoolSync.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const id = ProviderInstanceId.make;
const gateway = [
  { name: "main", isDefault: true, egressZone: "default" },
  { name: "team", egressZone: "default" },
  { name: "au", egressZone: "au" },
];

const account = (pool: string): ProviderInstanceConfig => ({
  driver: claude,
  displayName: TrimmedNonEmptyString.make(`My ${pool}`),
  enabled: true,
  environment: [
    {
      name: ProviderInstanceEnvironmentVariableName.make("SCC_POOL"),
      value: pool,
      sensitive: false,
    },
  ],
});
const stored: ProviderPoolConfig = {
  driver: claude,
  label: TrimmedNonEmptyString.make("Mine"),
  mode: "manual",
  autoFailover: false,
  softReservePercent: 70,
  preferSameEgressZone: false,
  allowCrossZoneSpillover: true,
  snapBackMode: "next_turn",
  members: [
    { instanceId: id("claudeAu"), role: "manual_only", tier: "paused", maxConcurrentRuns: 3 },
    { instanceId: id("claudeAgent"), role: "spillover", tier: "reserve" },
  ],
};
const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: { [id("claudeAu")]: account("AU"), [id("claudeAgent")]: account("main") },
  providerPools: { [MANAGED]: stored },
};

describe("planManagedClaudeSync", () => {
  it("only adds a member for the account it creates and keeps every pool setting", () => {
    const plan = planManagedClaudeSync(settings, gateway);
    expect(plan.instances.map(({ instanceId }) => instanceId)).toEqual(["claude-team"]);
    expect(plan.providerPools[MANAGED]).toEqual({
      ...stored,
      members: [
        ...stored.members,
        { instanceId: "claude-team", role: "primary", tier: "balanced" },
      ],
    });
    // "AU" and "au" are one gateway pool; rewriting it would restart the account.
    expect(plan.result.find(({ pool }) => pool === "au")).toMatchObject({
      instanceId: "claudeAu",
      displayName: "My AU",
      created: false,
      updated: false,
    });
  });

  it("does not put back an account the user took out of the pool", () => {
    const plan = planManagedClaudeSync(
      {
        ...settings,
        providerInstances: { ...settings.providerInstances, [id("claudeTeam")]: account("team") },
      },
      gateway,
    );
    expect(plan.instances).toEqual([]);
    expect(plan.providerPools[MANAGED]).toEqual(stored);
  });

  it("leaves an account in the other pool the user keeps it in", () => {
    const { members: _, ...mine } = stored;
    const plan = planManagedClaudeSync(
      {
        ...settings,
        providerPools: {
          [ProviderPoolId.make("mine")]: { ...mine, members: [stored.members[0]!] },
        },
      },
      gateway,
    );
    expect(plan.providerPools[MANAGED]?.members.map(({ instanceId }) => instanceId)).toEqual([
      "claudeAgent",
      "claude-team",
    ]);
  });

  it.effect("keeps an edit saved after the sync started", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      yield* service.mutateProviderPool!({
        op: "setMemberTier",
        poolId: MANAGED,
        instanceId: id("claudeAgent"),
        tier: "paused",
      });
      const pools = yield* service.updateProviderSetup((current) =>
        planManagedClaudeSync(current, gateway),
      );
      expect(pools).toHaveLength(3);
      const after = yield* service.getSettings;
      expect(after.providerInstances[id("claude-team")]).toBeDefined();
      expect(
        after.providerPools[MANAGED]?.members.map((member) => [member.instanceId, member.tier]),
      ).toEqual([
        ["claudeAu", "paused"],
        ["claudeAgent", "paused"],
        ["claude-team", "balanced"],
      ]);
    }).pipe(
      Effect.provide(
        ServerSettingsService.layerTest({
          providerInstances: settings.providerInstances,
          providerPools: settings.providerPools,
        }),
      ),
    ),
  );
});
