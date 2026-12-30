import { ProviderPoolId } from "@onicode/contracts/providerPool";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { describe, expect, it } from "vite-plus/test";

import {
  accounts,
  antigravityPoolId,
  claudePoolId,
  providerPools,
} from "../../testkit/AccountPools.ts";
import {
  inheritedAccountRouting,
  pinnedAccountRouting,
  unnamedAccountRouting,
} from "./targetAccountRouting.ts";

const pools = resolveEffectiveProviderPools({
  settings: { providerPools, projectSettingsOverrides: {} },
  providers: Object.values(accounts),
});
const { claudeAu, claudeApiKey } = accounts;
const parent = { instanceId: claudeAu.instanceId, driver: claudeAu.driver };

describe("target account routing", () => {
  it("pins a named account in the pool that holds it, and has nothing to pin outside pools", () => {
    expect(pinnedAccountRouting(pools, claudeAu.instanceId)).toEqual({
      mode: "pinned",
      poolId: claudePoolId,
    });
    expect(pinnedAccountRouting(pools, claudeApiKey.instanceId)).toBeNull();
  });

  it("routes an account nobody named, except in a pool the user routes by hand", () => {
    expect(unnamedAccountRouting(pools, claudeAu.instanceId)?.mode).toBe("auto");
    const manual = pools.map((pool) => ({ ...pool, mode: "manual" as const }));
    expect(unnamedAccountRouting(manual, claudeAu.instanceId)?.mode).toBe("pinned");
    expect(unnamedAccountRouting(pools, claudeApiKey.instanceId)).toBeNull();
  });

  it("gives a child its parent's routing, moved to the right pool when the parent's is stale", () => {
    for (const mode of ["auto", "pinned"] as const) {
      const own = { mode, poolId: claudePoolId };
      expect(inheritedAccountRouting(pools, { ...parent, accountRouting: own })).toEqual(own);
      for (const poolId of [antigravityPoolId, ProviderPoolId.make("removed")])
        expect(
          inheritedAccountRouting(pools, { ...parent, accountRouting: { mode, poolId } }),
        ).toEqual(own);
    }
  });

  it("lets the pool route the child of a parent without routing", () => {
    for (const accountRouting of [null, undefined])
      expect(inheritedAccountRouting(pools, { ...parent, accountRouting })).toEqual({
        mode: "auto",
        poolId: claudePoolId,
      });
  });
});
