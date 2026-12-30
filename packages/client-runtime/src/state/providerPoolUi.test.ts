import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import {
  ProviderPoolId,
  type ProviderPoolConfig,
  type ProviderPoolConfigMap,
  type ProviderPoolHealthMarkSummary,
  type ProviderPoolRoutingMode,
  type ThreadAccountRouting,
} from "@onicode/contracts/providerPool";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@onicode/contracts/settings";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { describe, expect, it } from "vite-plus/test";
import {
  accountRoutingForPick,
  addPendingPoolMutation,
  addablePoolProviders,
  applyPendingPoolMutations,
  computeReorderedMemberIds,
  computeSetTierTargetIndex,
  findDuplicateProviderAccountGroups,
  formatCompactCountdown,
  poolHasMultipleEgressZones,
  poolReserveTicks,
  poolSupportsBurnFirst,
  pruneSavedPoolMutations,
  resolveAutoPickMember,
  resolveMemberHealthStatus,
  resolveMemberScopedLimits,
  resolveMemberUsageMeters,
  resolveNextTurnMember,
  resolveThreadAccountRoute,
  savePendingPoolMutation,
  type PendingPoolMutation,
} from "./providerPoolUi.ts";

const NOW = Date.parse("2026-12-16T10:00:00.000Z");

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId"> & { readonly instanceId: string },
): ServerProvider {
  return {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      type: "oauth-personal",
      email: `${overrides.instanceId}@gmail.com`,
    },
    checkedAt: "2026-12-16T09:59:00.000Z",
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
  };
}

const mark = (
  scope: string,
  kind: ProviderPoolHealthMarkSummary["kind"],
  until?: string,
): ProviderPoolHealthMarkSummary => ({
  scope,
  kind,
  state: "closed",
  strikes: 1,
  epoch: 1,
  ...(until === undefined ? {} : { until }),
});

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  resetsAt?: string,
): ServerProviderUsageWindow => ({
  id,
  kind,
  label: id,
  usedPercent,
  ...(resetsAt === undefined ? {} : { resetsAt }),
});

const usage = (
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  checkedAt = "2026-12-16T09:59:00.000Z",
) => ({ checkedAt, windows });

const managed = (
  instanceId: string,
  pool: string,
  egressZone: string,
  overrides: Partial<Omit<ServerProvider, "instanceId">> = {},
) =>
  makeProvider({
    driver: ProviderDriverKind.make("claudeAgent"),
    managedPool: { pool, egressZone, activeAccounts: 1, serverUrl: "https://pool.test" },
    auth: { status: "authenticated", type: "oauth" },
    models: ["Opus 5.6", "Sonnet 5.6", "Fable 5.2"].map((name) => ({
      slug: `claude-${name.toLowerCase().replaceAll(/[ .]/gu, "-")}`,
      name,
      isCustom: false,
      capabilities: null,
    })),
    ...overrides,
    instanceId,
  });

const main = managed("claudeAgent", "main", "vn");

const poolOf = (providers: ReadonlyArray<ServerProvider>) =>
  resolveEffectiveProviderPools({
    settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
    providers,
  })[0]!;

describe("providerPoolUi", () => {
  it("computes atomic setMemberTier targetIndex while preserving dormant cross-machine members", () => {
    const ag1 = makeProvider({ instanceId: "antigravity" });
    const ag2 = makeProvider({ instanceId: "antigravity-2" });
    const dormantId = ProviderInstanceId.make("antigravity-macbook");
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const existingConfig: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      label: "Antigravity",
      mode: "balanced_headroom",
      autoFailover: true,
      members: [
        { instanceId: ag1.instanceId, role: "primary", tier: "balanced" },
        { instanceId: dormantId, role: "primary", tier: "balanced" },
        { instanceId: ag2.instanceId, role: "primary", tier: "balanced" },
      ],
    };
    const initialPools: ProviderPoolConfigMap = { [poolId]: existingConfig };
    const pool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: initialPools },
      providers: [ag1, ag2],
    })[0]!;

    const order = computeReorderedMemberIds({
      pool,
      existingConfig,
      sourceId: ag2.instanceId,
      targetId: ag1.instanceId,
      position: "before",
    });
    expect(order).toEqual([ag2.instanceId, ag1.instanceId, dormantId]);

    const targetIndex = computeSetTierTargetIndex({
      pool,
      existingConfig,
      sourceId: ag2.instanceId,
      targetId: ag1.instanceId,
      position: "before",
    });
    expect(targetIndex).toBe(0);

    const optimistic = applyPendingPoolMutations({
      pools: initialPools,
      providers: [ag1, ag2],
      pending: [
        {
          clientOpId: "op-1",
          priorPoolJsons: [],
          input: {
            op: "setMemberTier",
            poolId,
            instanceId: ag2.instanceId,
            tier: "burn_first",
            ...(targetIndex !== undefined ? { targetIndex } : {}),
          },
        },
      ],
    });
    expect(optimistic[poolId]?.members[0]?.instanceId).toBe(ag2.instanceId);
    expect(optimistic[poolId]?.members[0]?.tier).toBe("burn_first");
    expect(optimistic[poolId]?.members.some((m) => m.instanceId === dormantId)).toBe(true);
  });

  it("detects Managed Claude zones, Burn First eligibility and duplicate accounts", () => {
    const [vn, au] = [managed("claudeAgent", "main", "vn"), managed("claudeAu", "au", "au")];
    const pool = poolOf([vn, au]);
    expect(poolSupportsBurnFirst(pool)).toBe(false);
    expect(poolHasMultipleEgressZones(pool)).toBe(true);

    const auth = { status: "authenticated", type: "oauth-personal" } as const;
    const duplicates = findDuplicateProviderAccountGroups([
      makeProvider({ instanceId: "antigravity", auth: { ...auth, email: "same@gmail.com" } }),
      makeProvider({ instanceId: "antigravity-2", auth: { ...auth, email: "SAME@gmail.com" } }),
      makeProvider({ instanceId: "antigravity-3" }),
    ]);
    expect(duplicates.map((group) => group.providers.map((p) => p.instanceId))).toEqual([
      ["antigravity", "antigravity-2"],
    ]);
    expect(formatCompactCountdown(90_000)).toBe("90s");
    expect(formatCompactCountdown(3 * 60 * 60_000 + 5 * 60_000)).toBe("3h 5m");
  });

  describe("meters", () => {
    it("keeps the measured share left while the provider refuses the account", () => {
      const provider = managed("claudeAu", "au", "au", {
        usageLimits: usage([window("seven_day", "weekly", 29, "2026-12-27T00:00:00.000Z")]),
        poolHealth: [mark("claude", "quota_soft", "2026-12-16T10:15:00.000Z")],
      });
      expect(resolveMemberUsageMeters(provider, NOW)).toMatchObject({
        session: null,
        weekly: { remaining: 71 },
        stale: false,
      });
      const status = resolveMemberHealthStatus(poolOf([provider, main]).members[1]!, NOW);
      expect(status).toMatchObject({
        kind: "exhausted_short",
        resetsAtMs: Date.parse("2026-12-16T10:15:00.000Z"),
      });
    });

    it("says how old a reading is and reads a window past its reset as unused", () => {
      const provider = managed("claudeAu", "au", "au", {
        usageLimits: usage(
          [window("five_hour", "session", 80, "2026-12-16T09:00:00.000Z")],
          "2026-12-16T08:00:00.000Z",
        ),
      });
      expect(resolveMemberUsageMeters(provider, NOW)).toEqual({
        session: { remaining: 100, resetsAt: "2026-12-16T09:00:00.000Z" },
        weekly: null,
        checkedAtMs: Date.parse("2026-12-16T08:00:00.000Z"),
        stale: true,
      });
    });

    it("places the reserve ticks where routing starts to prefer another account", () => {
      const meters = resolveMemberUsageMeters(
        managed("claudeAu", "au", "au", {
          usageLimits: usage([window("seven_day", "weekly", 10, "2026-12-21T10:00:00.000Z")]),
        }),
        NOW,
      );
      expect(poolReserveTicks({ softReservePercent: 90 }, meters, NOW)).toEqual({
        session: 10,
        weekly: 10.7,
      });
    });
  });

  describe("member status", () => {
    const statusOf = (
      overrides: Partial<Omit<ServerProvider, "instanceId">>,
      model?: string,
      tier: "balanced" | "burn_first" = "balanced",
    ) => {
      const provider = managed("claudeAu", "au", "au", overrides);
      const member = poolOf([main, managed("claudeAu", "au", "au")]).members[1]!;
      return resolveMemberHealthStatus({ ...member, provider, tier }, NOW, model);
    };

    it("names a disabled, missing, unread or signed-out account before its quota", () => {
      expect(statusOf({ enabled: false, auth: { status: "unknown" } }).kind).toBe("disabled");
      expect(statusOf({ installed: false }).kind).toBe("not_installed");
      expect(statusOf({ auth: { status: "unknown" } }).kind).toBe("checking_account");
      expect(statusOf({ auth: { status: "authenticated", type: "apiKey" } }).kind).toBe(
        "pay_per_use",
      );
      expect(statusOf({ auth: { status: "unauthenticated" } }).kind).toBe("auth_broken");
      expect(statusOf({ poolHealth: [mark("*", "auth_broken")] }).kind).toBe("auth_broken");
    });

    it("ignores marks whose time has passed and the retired crash and canary marks", () => {
      expect(
        statusOf({
          poolHealth: [
            mark("claude", "quota_hard", "2026-12-16T09:55:00.000Z"),
            mark("*", "spawn_crash", "2026-12-16T10:05:00.000Z"),
            { ...mark("*", "quota_hard"), state: "unproven", canaryInFlight: true },
          ],
        }).kind,
      ).toBe("healthy");
    });

    it("waits for the last deadline that blocks the account", () => {
      expect(
        statusOf({
          usageLimits: usage([
            window("five_hour", "session", 100, "2026-12-16T10:30:00.000Z"),
            window("seven_day", "weekly", 99.6, "2026-12-19T10:00:00.000Z"),
          ]),
          poolHealth: [mark("claude", "quota_hard", "2026-12-16T10:30:00.000Z")],
        }),
      ).toEqual({
        kind: "exhausted_weekly",
        resetsAtMs: Date.parse("2026-12-19T10:00:00.000Z"),
        needsSecondTick: false,
      });
      // A weekly window with room left does not turn a short refusal into a weekly one.
      expect(
        statusOf({
          usageLimits: usage([window("seven_day", "weekly", 75, "2026-12-21T10:00:00.000Z")]),
          poolHealth: [mark("claude", "throttle", "2026-12-16T10:01:30.000Z")],
        }),
      ).toEqual({
        kind: "throttled",
        resetsAtMs: Date.parse("2026-12-16T10:01:30.000Z"),
        needsSecondTick: true,
      });
    });

    it("reports a limit on one model family by name and leaves the account usable", () => {
      const fable = {
        usageLimits: usage([
          window("seven_day", "weekly", 58, "2026-12-25T00:00:00.000Z"),
          window("seven_day_fable", "weekly", 100, "2026-12-25T00:00:00.000Z"),
        ]),
        poolHealth: [
          mark("claude:opus", "quota_hard", "2026-12-16T12:00:00.000Z"),
          mark("model:claude-sonnet-5-6", "model_unavailable", "2026-12-16T11:00:00.000Z"),
        ],
      };
      expect(statusOf(fable).kind).toBe("healthy");
      expect(statusOf(fable, "claude-fable-5-2").kind).toBe("exhausted_weekly");
      expect(statusOf(fable, "claude-opus-5-6").kind).toBe("exhausted_short");
      const provider = managed("claudeAu", "au", "au", fable);
      expect(resolveMemberUsageMeters(provider, NOW).weekly?.remaining).toBe(42);
      expect(resolveMemberScopedLimits(provider, NOW)).toEqual([
        { name: "Opus", untilMs: Date.parse("2026-12-16T12:00:00.000Z") },
        { name: "Sonnet 5.6", untilMs: Date.parse("2026-12-16T11:00:00.000Z") },
        { name: "Fable", untilMs: Date.parse("2026-12-25T00:00:00.000Z") },
      ]);
    });

    it("closes an Antigravity account only when both of its allowances are spent", () => {
      const geminiSpent = window("gemini-5h", "session", 100, "2026-12-16T11:00:00.000Z");
      const models = ["gemini-4-neon", "claude-opus-5-6"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      }));
      const status = (windows: ReadonlyArray<ServerProviderUsageWindow>) => {
        const provider = makeProvider({
          instanceId: "antigravity",
          models,
          usageLimits: usage(windows),
        });
        return {
          kind: resolveMemberHealthStatus(
            poolOf([provider, makeProvider({ instanceId: "antigravity-2" })]).members[0]!,
            NOW,
          ).kind,
          limits: resolveMemberScopedLimits(provider, NOW).map((limit) => limit.name),
        };
      };
      expect(status([geminiSpent, window("3p-5h", "session", 20)])).toEqual({
        kind: "healthy",
        limits: ["Gemini"],
      });
      expect(
        status([geminiSpent, window("3p-5h", "session", 100, "2026-12-16T12:00:00.000Z")]).kind,
      ).toBe("exhausted_short");
    });

    it("explains why a billed account stops short of its plan", () => {
      expect(
        statusOf(
          {
            usageLimits: {
              ...usage([window("five_hour", "session", 98, "2026-12-16T11:00:00.000Z")]),
              overageState: "on",
            },
          },
          undefined,
          "burn_first",
        ),
      ).toMatchObject({ kind: "overage", resetsAtMs: Date.parse("2026-12-16T11:00:00.000Z") });
    });
  });

  describe("thread account route", () => {
    const personal = [
      makeProvider({ instanceId: "antigravity" }),
      makeProvider({ instanceId: "antigravity-2" }),
    ];
    const providers = [main, managed("claudeAu", "au", "au"), ...personal];
    const poolsIn = (mode: ProviderPoolRoutingMode) =>
      resolveEffectiveProviderPools({
        settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
        providers,
      }).map((pool) => ({ ...pool, mode }));
    const claudePool = ProviderPoolId.make("claude-managed");
    const otherPool = ProviderPoolId.make("antigravity-accounts");

    it.each<
      [
        name: string,
        routing: ThreadAccountRouting | null | undefined,
        balanced: "auto" | "pinned",
        manual: "auto" | "pinned",
      ]
    >([
      ["undefined", undefined, "auto", "pinned"],
      ["null", null, "auto", "pinned"],
      ["auto", { mode: "auto", poolId: claudePool }, "auto", "auto"],
      ["auto in another pool", { mode: "auto", poolId: otherPool }, "auto", "pinned"],
      ["pinned", { mode: "pinned", poolId: claudePool }, "pinned", "pinned"],
      ["pinned in another pool", { mode: "pinned", poolId: otherPool }, "pinned", "pinned"],
    ])("routes %s as the server does", (_name, accountRouting, balanced, manual) => {
      const routeIn = (mode: ProviderPoolRoutingMode) => {
        const route = resolveThreadAccountRoute({
          pools: poolsIn(mode),
          providers,
          instanceId: main.instanceId,
          accountRouting,
        });
        expect(route.pool?.poolId).toBe(claudePool);
        return route.mode;
      };
      expect(routeIn("balanced_headroom")).toBe(balanced);
      expect(routeIn("manual")).toBe(manual);
    });

    it("keeps a pin inside its pool and starts another pool as that pool routes", () => {
      const pools = poolsIn("balanced_headroom");
      const pinned = resolveThreadAccountRoute({
        pools,
        providers,
        instanceId: main.instanceId,
        accountRouting: { mode: "pinned", poolId: otherPool },
      });
      expect(accountRoutingForPick(pinned, pools, ProviderInstanceId.make("claudeAu"))).toEqual({
        mode: "pinned",
        poolId: claudePool,
      });
      expect(accountRoutingForPick(pinned, pools, personal[0]!.instanceId)).toEqual({
        mode: "auto",
        poolId: otherPool,
      });
      expect(accountRoutingForPick(pinned, poolsIn("manual"), personal[0]!.instanceId)?.mode).toBe(
        "pinned",
      );
      expect(accountRoutingForPick(pinned, pools, ProviderInstanceId.make("codex"))).toBeNull();
    });

    it("names the account an Auto thread moves to when its own cannot take the turn", () => {
      const team = managed("claudeTeam", "team", "vn");
      const next = (
        current: ServerProvider,
        others: ReadonlyArray<ServerProvider>,
        mode: "auto" | "pinned" = "auto",
      ) => {
        const list = [current, ...others];
        return (
          resolveNextTurnMember({
            route: { mode, pool: poolOf(list) },
            selection: { instanceId: current.instanceId, model: "claude-opus-5-6" },
            providers: list,
            isAllowed: true,
            nowMs: NOW,
          })?.instanceId ?? null
        );
      };
      const spent = { ...main, poolHealth: [mark("claude:opus", "quota_hard")] };
      expect(next(main, [team])).toBeNull();
      expect(next(spent, [team])).toBe(team.instanceId);
      expect(next(spent, [team], "pinned")).toBeNull();
      expect(next(spent, [{ ...team, poolHealth: [mark("*", "auth_broken")] }])).toBeNull();
    });

    it("keeps a thread on its account while that account's status loads", () => {
      const [first, second] = personal as [ServerProvider, ServerProvider];
      const next = (status: "unknown" | "unauthenticated", isAllowed = true) => {
        const current = { ...first, auth: { status } } as ServerProvider;
        const list = [current, second, makeProvider({ instanceId: "antigravity-3" })];
        const [pool] = resolveEffectiveProviderPools({
          settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
          providers: list,
        });
        return resolveNextTurnMember({
          route: { mode: "auto", pool },
          selection: { instanceId: first.instanceId, model: first.models[0]?.slug ?? "" },
          providers: list,
          isAllowed,
          nowMs: NOW,
        })?.instanceId;
      };
      expect(next("unknown")).toBeUndefined();
      // The project turned the account off, so the server moves the thread.
      expect(next("unknown", false)).toBe(second.instanceId);
      expect(next("unauthenticated")).toBe(second.instanceId);
    });
  });

  it("keeps the current account on an Auto pick unless it cannot run at all", () => {
    const team = managed("claudeTeam", "team", "vn");
    const pick = (current: ServerProvider, canPick?: (id: ProviderInstanceId) => boolean) =>
      resolveAutoPickMember({
        pool: poolOf([current, team]),
        currentInstanceId: current.instanceId,
        model: "claude-opus-5-6",
        nowMs: NOW,
        canPick,
      })?.instanceId;
    expect(pick(main)).toBe(main.instanceId);
    // The server moves a used-up account itself; naming another one would lose the session.
    expect(pick({ ...main, poolHealth: [mark("claude:opus", "quota_hard")] })).toBe(
      main.instanceId,
    );
    expect(pick({ ...main, poolHealth: [mark("*", "auth_broken")] })).toBe(team.instanceId);
    expect(pick(main, (id) => id !== main.instanceId)).toBe(team.instanceId);
    expect(pick(main, () => false)).toBeUndefined();
  });

  it("offers only accounts that are not in the pool under any instance", () => {
    const email = "same@gmail.com";
    const auth = { status: "authenticated", type: "oauth-personal", email } as const;
    const first = makeProvider({ instanceId: "antigravity", auth });
    const twin = makeProvider({ instanceId: "antigravity-5", auth });
    const fresh = makeProvider({ instanceId: "antigravity-6" });
    const off = makeProvider({ instanceId: "antigravity-7", enabled: false });
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const storedPool: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      mode: "balanced_headroom",
      autoFailover: true,
      members: [{ instanceId: first.instanceId, role: "manual_only", tier: "paused" }],
    };
    const providers = [first, twin, fresh, off, main];
    const pool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: { [poolId]: storedPool } },
      providers,
    })[0]!;
    expect(
      addablePoolProviders({ pool, storedPool, providers }).map((entry) => entry.instanceId),
    ).toEqual([fresh.instanceId]);
  });

  describe("pending edits", () => {
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const base: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      mode: "balanced_headroom",
      autoFailover: true,
      members: [],
    };
    const labelled = (label: string): ProviderPoolConfig => ({ ...base, label });
    const add = (
      pending: ReadonlyArray<PendingPoolMutation>,
      label: string,
      shown: ProviderPoolConfig,
    ) =>
      addPendingPoolMutation(pending, {
        clientOpId: label,
        input: { op: "updatePoolPolicy", poolId, label },
        serverPools: { [poolId]: shown },
      });
    const left = (pending: ReadonlyArray<PendingPoolMutation>, shown: ProviderPoolConfig) =>
      pruneSavedPoolMutations(pending, { [poolId]: shown }).map((entry) => entry.clientOpId);

    it("keeps a later edit while the server still shows an earlier one's result", () => {
      let pending = add([], "one", base);
      pending = add(pending, "two", base);
      expect(left(pending, base)).toEqual(["one", "two"]);
      pending = savePendingPoolMutation(pending, "one", labelled("one"));
      pending = savePendingPoolMutation(pending, "two", labelled("two"));
      expect(left(pending, base)).toEqual(["one", "two"]);
      expect(left(pending, labelled("one"))).toEqual(["two"]);
      expect(left(pending, labelled("two"))).toEqual([]);
    });

    it("expects the result of an edit that was saved before this one was made", () => {
      let pending = savePendingPoolMutation(add([], "one", base), "one", labelled("one"));
      pending = savePendingPoolMutation(add(pending, "two", base), "two", labelled("two"));
      expect(left(pending, labelled("one"))).toEqual(["two"]);
    });

    it("lets another device's later edit through", () => {
      const pending = savePendingPoolMutation(add([], "one", base), "one", labelled("one"));
      expect(left(pending, labelled("other device"))).toEqual([]);
    });

    it("drops both edits when the second undoes the first", () => {
      let pending = add([], "one", labelled("start"));
      pending = add(pending, "start", labelled("start"));
      pending = savePendingPoolMutation(pending, "one", labelled("one"));
      pending = savePendingPoolMutation(pending, "start", labelled("start"));
      expect(left(pending, labelled("start"))).toEqual([]);
    });
  });
});
