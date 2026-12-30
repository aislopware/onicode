import { TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolConfig,
  ProviderPoolMemberTier,
  ProviderPoolMutationInput,
} from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderPoolMutation,
  IMPLICIT_ANTIGRAVITY_POOL_ID as ANTIGRAVITY,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID as MANAGED,
  mergeProviderPoolsPreservingV2,
  removeInstanceFromProviderPools,
  resolveEffectiveProviderPools,
} from "./providerPools.ts";

const id = ProviderInstanceId.make;

function provider(
  instanceId: string,
  overrides: Partial<Omit<ServerProvider, "instanceId">> = {},
): ServerProvider {
  return {
    driver: ProviderDriverKind.make("antigravity"),
    displayName: instanceId,
    status: "ready",
    enabled: true,
    installed: true,
    availability: "available",
    auth: { status: "authenticated", type: "oauth-personal", email: `${instanceId}@x.test` },
    checkedAt: "2026-12-12T09:58:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: id(instanceId),
  } as ServerProvider;
}

const managed = (instanceId: string, pool: string, overrides: Partial<ServerProvider> = {}) =>
  provider(instanceId, {
    driver: ProviderDriverKind.make("claudeAgent"),
    auth: { status: "authenticated" },
    managedPool: { pool, egressZone: "default", serverUrl: "https://gateway.test" },
    ...overrides,
  } as Partial<ServerProvider>);

function pool(
  members: ReadonlyArray<readonly [string, ProviderPoolMemberTier]>,
  overrides: Partial<ProviderPoolConfig> = {},
): ProviderPoolConfig {
  return {
    driver: ProviderDriverKind.make("antigravity"),
    mode: "balanced_headroom",
    autoFailover: true,
    members: members.map(([instanceId, tier]) => ({
      instanceId: id(instanceId),
      role: "primary",
      tier,
      identityHash: TrimmedNonEmptyString.make(`stale-${instanceId}`),
    })),
    ...overrides,
  };
}

const resolve = (
  providerPools: Record<string, ProviderPoolConfig>,
  providers: ReadonlyArray<ServerProvider>,
) =>
  resolveEffectiveProviderPools({
    settings: { providerPools, projectSettingsOverrides: {} },
    providers,
  });
const tiers = (
  config:
    | {
        readonly members: ReadonlyArray<{
          readonly instanceId: string;
          readonly tier?: ProviderPoolMemberTier | undefined;
        }>;
      }
    | null
    | undefined,
) => config?.members.map((member) => [member.instanceId, member.tier]);
const mutate = (
  providerPools: Record<string, ProviderPoolConfig>,
  mutation: ProviderPoolMutationInput,
  providers: ReadonlyArray<ServerProvider>,
) => applyProviderPoolMutation({ providerPools, mutation, providers });

describe("stored provider pool members", () => {
  it.each([
    ["re-signed in", { auth: { status: "authenticated", type: "oauth-personal", email: "new@x" } }],
    ["signed out", { auth: { status: "unauthenticated" } }],
    ["disabled", { enabled: false, auth: { status: "unknown" } }],
  ] as const)("keep their place when the account is %s", (_label, change) => {
    const second = provider("antigravity-2", change as Partial<ServerProvider>);
    const [resolved] = resolve(
      {
        [ANTIGRAVITY]: pool([
          ["antigravity-2", "burn_first"],
          ["antigravity", "reserve"],
        ]),
      },
      [provider("antigravity"), second],
    );
    expect(tiers(resolved)).toEqual([
      ["antigravity-2", "burn_first"],
      ["antigravity", "reserve"],
    ]);
    expect(resolved?.members[0]?.provider).toBe(second);
  });

  it.each([
    ["the gateway URL changes", { serverUrl: "https://gateway.test/" }, {}],
    ["the gateway status is unavailable", { serverUrl: undefined }, {}],
    ["they are disabled", { serverUrl: undefined }, { enabled: false }],
  ])("stay in the managed pool when %s", (_label, meta, overrides) => {
    const providers = ["au", "main"].map((name) => {
      const base = managed(`claude-${name}`, name, overrides);
      return { ...base, managedPool: { ...base.managedPool, ...meta } } as ServerProvider;
    });
    const stored = pool(
      [
        ["claude-au", "balanced"],
        ["claude-main", "reserve"],
      ],
      { driver: ProviderDriverKind.make("claudeAgent") },
    );
    expect(tiers(resolve({ [MANAGED]: stored }, providers)[0])).toEqual([
      ["claude-au", "balanced"],
      ["claude-main", "reserve"],
    ]);
  });

  it("list a disabled instance beside the usable one on the same account", () => {
    const auth = { status: "authenticated", type: "oauth-personal", email: "same@x" } as const;
    const stored = {
      [ANTIGRAVITY]: pool([
        ["antigravity", "balanced"],
        ["antigravity-2", "balanced"],
      ]),
    };
    const usable = provider("antigravity-2", { auth });
    const both = resolve(stored, [provider("antigravity", { auth, enabled: false }), usable]);
    expect(both[0]?.members).toHaveLength(2);
    const duplicates = resolve(stored, [provider("antigravity", { auth }), usable]);
    expect(duplicates[0]?.members).toHaveLength(1);
  });

  it("collapse to one row per instance, keeping the row added last", () => {
    const stored = pool([
      ["antigravity-2", "paused"],
      ["antigravity", "balanced"],
      ["antigravity-2", "reserve"],
    ]);
    const providers = [provider("antigravity"), provider("antigravity-2")];
    const expected = [
      ["antigravity", "balanced"],
      ["antigravity-2", "reserve"],
    ];
    expect(tiers(resolve({ [ANTIGRAVITY]: stored }, providers)[0])).toEqual(expected);
    const merged = mergeProviderPoolsPreservingV2({}, { [ANTIGRAVITY]: stored })[ANTIGRAVITY];
    expect(tiers(merged)).toEqual(expected);
    expect(merged?.members.some((member) => "identityHash" in member)).toBe(false);
  });

  it("leave every pool when the instance is removed", () => {
    const pools = {
      [ANTIGRAVITY]: pool([["antigravity-3", "paused"]]),
      custom: pool([["antigravity-3", "balanced"]]),
      other: pool([["antigravity", "balanced"]]),
    };
    const next = removeInstanceFromProviderPools(pools, id("antigravity-3"));
    expect(Object.keys(next)).toEqual([ANTIGRAVITY, "other"]);
    expect(next[ANTIGRAVITY]?.members).toEqual([]);
  });
});

describe("provider pool edits", () => {
  const a = provider("antigravity");
  const b = provider("antigravity-2");

  it("store accounts that are not ready yet when an implicit pool is first edited", () => {
    const starting = provider("antigravity-3", { auth: { status: "unknown" } });
    const billed = provider("antigravity-key", {
      auth: { status: "authenticated", type: "gemini-api-key" },
    });
    const result = mutate(
      {},
      { op: "setMemberTier", poolId: ANTIGRAVITY, instanceId: a.instanceId, tier: "reserve" },
      [a, b, starting, billed],
    );
    expect(tiers(result.pool)).toEqual([
      ["antigravity", "reserve"],
      ["antigravity-2", "balanced"],
      ["antigravity-3", "balanced"],
    ]);
  });

  it.each(["manual", "priority_drain"] as const)("keep a %s pool's mode", (mode) => {
    let pools: Record<string, ProviderPoolConfig> = {
      [ANTIGRAVITY]: pool([["antigravity", "balanced"]], { mode }),
    };
    const target = { poolId: ANTIGRAVITY, instanceId: b.instanceId };
    for (const mutation of [
      { op: "enrollMember", ...target },
      { op: "setMemberTier", ...target, tier: "burn_first" },
      { op: "setMemberTier", ...target, tier: "balanced" },
      { op: "updateMember", ...target, maxConcurrentRuns: 2 },
      { op: "removeMember", ...target },
    ] satisfies ReadonlyArray<ProviderPoolMutationInput>) {
      const result = mutate(pools, mutation, [a, b]);
      expect(result.rejected).toBeUndefined();
      expect(result.pool?.mode).toBe(mode);
      pools = result.providerPools;
    }
  });

  it("say why they cannot apply and change nothing", () => {
    const claude = managed("claude-au", "au");
    const twin = provider("antigravity-5", { auth: a.auth });
    const pools = { [ANTIGRAVITY]: pool([["antigravity", "paused"]]) };
    const target = { poolId: ANTIGRAVITY, instanceId: b.instanceId };
    const cases: ReadonlyArray<readonly [ProviderPoolMutationInput, string]> = [
      [{ op: "setMemberTier", ...target, tier: "paused" }, "no longer in the pool"],
      [{ op: "updateMember", ...target, maxConcurrentRuns: 1 }, "no longer in the pool"],
      [{ op: "updatePoolPolicy", poolId: MANAGED, autoFailover: false }, "pool no longer exists"],
      [{ op: "enrollMember", ...target, instanceId: claude.instanceId }, "another provider"],
      [{ op: "enrollMember", ...target, instanceId: twin.instanceId }, "already in the pool"],
    ];
    for (const [mutation, reason] of cases) {
      const result = mutate(pools, mutation, [a, b, claude, twin]);
      expect(result.rejected).toContain(reason);
      expect(tiers(result.providerPools[ANTIGRAVITY])).toEqual([["antigravity", "paused"]]);
      expect(Object.keys(result.providerPools)).toEqual([ANTIGRAVITY]);
    }
  });

  it("keep a member's tier and run limit when it is added again", () => {
    const stored = pool([["antigravity", "paused"]]);
    const limited = {
      ...stored,
      members: stored.members.map((member) => ({ ...member, maxConcurrentRuns: 2 })),
    };
    const result = mutate(
      { [ANTIGRAVITY]: limited },
      { op: "enrollMember", poolId: ANTIGRAVITY, instanceId: a.instanceId },
      [a],
    );
    expect(result.pool?.members).toMatchObject([{ tier: "paused", maxConcurrentRuns: 2 }]);
  });

  it("move an account out of its other pool when it is added", () => {
    const pools = {
      custom: pool([
        ["antigravity", "balanced"],
        ["antigravity-2", "balanced"],
      ]),
      [ANTIGRAVITY]: pool([]),
    };
    const result = mutate(
      pools,
      { op: "enrollMember", poolId: ANTIGRAVITY, instanceId: b.instanceId },
      [a, b],
    );
    expect(tiers(result.pool)).toEqual([["antigravity-2", "balanced"]]);
    expect(tiers((result.providerPools as typeof pools).custom)).toEqual([
      ["antigravity", "balanced"],
    ]);
  });

  it("keep a deleted built-in pool deleted", () => {
    const result = mutate({}, { op: "deletePool", poolId: ANTIGRAVITY }, [a, b]);
    expect(resolve(result.providerPools, [a, b])).toEqual([]);
  });
});
