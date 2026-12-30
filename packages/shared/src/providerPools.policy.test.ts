import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId, type ProviderPoolMemberTier } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  ACCOUNT_SWITCH_COOLDOWN_MS,
  decideThreadAccount,
  derivePoolHealthViewFromProvider,
  earliestPoolResetAt,
  poolMemberBlock,
  providerHeadroom,
  rankPoolMembers,
  resolveEffectiveProviderPools,
} from "./providerPools.ts";

const NOW = Date.parse("2026-12-22T09:00:00.000Z");
const HOUR = 60 * 60_000;
const MODEL = "claude-opus-5-5";
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface Account {
  readonly id: string;
  readonly tier: ProviderPoolMemberTier;
  readonly used?: number;
  readonly checkedAgoMs?: number;
  readonly resetsInMs?: number;
  readonly auth?: "authenticated" | "unauthenticated" | "unknown";
  readonly enabled?: boolean;
  readonly maxConcurrentRuns?: number;
  readonly closedForMs?: number;
}

const provider = (account: Account): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(account.id),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: account.id,
    status: "ready",
    enabled: account.enabled ?? true,
    installed: true,
    availability: "available",
    auth: { status: account.auth ?? "authenticated" },
    managedPool: { pool: account.id, egressZone: "default", serverUrl: "https://cc.example.dev" },
    models: [{ slug: MODEL, name: MODEL, isCustom: false }],
    usageLimits:
      account.used === undefined
        ? undefined
        : {
            checkedAt: iso(NOW - (account.checkedAgoMs ?? 60_000)),
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: account.used,
                windowDurationMins: 300,
                resetsAt: iso(NOW + (account.resetsInMs ?? 2 * HOUR)),
              },
            ],
          },
    poolHealth:
      account.closedForMs === undefined
        ? undefined
        : [
            {
              scope: "claude:opus",
              state: "closed",
              kind: "quota_hard",
              until: iso(NOW + account.closedForMs),
              strikes: 1,
              epoch: 0,
            },
          ],
  }) as unknown as ServerProvider;

const poolOf = (accounts: ReadonlyArray<Account>, softReservePercent?: number) =>
  resolveEffectiveProviderPools({
    settings: {
      providerPools: {
        [ProviderPoolId.make("claude-managed")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          mode: "balanced_headroom",
          autoFailover: true,
          allowCrossZoneSpillover: true,
          ...(softReservePercent === undefined ? {} : { softReservePercent }),
          members: accounts.map((account) => ({
            instanceId: ProviderInstanceId.make(account.id),
            role: account.tier === "reserve" ? "spillover" : "primary",
            tier: account.tier,
            ...(account.maxConcurrentRuns === undefined
              ? {}
              : { maxConcurrentRuns: account.maxConcurrentRuns }),
          })),
        },
      },
      projectSettingsOverrides: {},
    },
    providers: accounts.map(provider),
  })[0]!;

const rank = (
  accounts: ReadonlyArray<Account>,
  active: Record<string, number> = {},
  softReservePercent?: number,
) =>
  rankPoolMembers({
    pool: poolOf(accounts, softReservePercent),
    model: MODEL,
    nowMs: NOW,
    purpose: "new_thread",
    activeRunsByInstance: new Map(
      Object.entries(active).map(([id, count]) => [ProviderInstanceId.make(id), count]),
    ),
  }).map((entry) => entry.member.instanceId as string);

const decide = (input: {
  readonly accounts: ReadonlyArray<Account>;
  readonly current: string;
  readonly active?: Record<string, number>;
  readonly lastSwitchAgoMs?: number;
  readonly warm?: boolean;
  readonly native?: ReadonlyArray<string>;
  readonly handoffKeepsContext?: boolean;
}) => {
  const pool = poolOf(input.accounts);
  const currentInstanceId = ProviderInstanceId.make(input.current);
  const active = new Map(
    Object.entries(input.active ?? {}).map(([id, n]) => [ProviderInstanceId.make(id), n]),
  );
  const member = pool.members.find((entry) => entry.instanceId === currentInstanceId);
  const decision = decideThreadAccount({
    pool,
    ranked: rankPoolMembers({
      pool,
      model: MODEL,
      nowMs: NOW,
      purpose: "next_turn",
      currentInstanceId,
      activeRunsByInstance: active,
    }),
    currentInstanceId,
    currentBlock:
      member === undefined
        ? "removed"
        : poolMemberBlock({
            member,
            driver: pool.driver,
            model: MODEL,
            nowMs: NOW,
            activeRuns: active.get(currentInstanceId),
          }),
    nowMs: NOW,
    lastSwitchAtMs: input.lastSwitchAgoMs === undefined ? null : NOW - input.lastSwitchAgoMs,
    promptCacheWarm: input.warm ?? false,
    continuesNatively: (id) => (input.native ?? []).includes(id),
    handoffKeepsContext: input.handoffKeepsContext ?? true,
  });
  return decision.move ? (decision.candidate.member.instanceId as string) : null;
};

describe("rankPoolMembers", () => {
  it("offers accounts in the user's tiers and, when equally free, in the user's order", () => {
    const accounts: ReadonlyArray<Account> = [
      { id: "third", tier: "reserve", used: 0 },
      { id: "first", tier: "balanced", used: 20 },
      { id: "second", tier: "balanced", used: 20 },
    ];
    expect(rank(accounts)).toEqual(["first", "second", "third"]);
    // Running work only breaks the tie inside a tier.
    expect(rank(accounts, { first: 3 })).toEqual(["second", "first", "third"]);
    expect(rank(accounts, { first: 9, second: 9 })[2]).toBe("third");
  });

  it("uses the pool's own limit, including exactly 85%", () => {
    const accounts: ReadonlyArray<Account> = [
      { id: "main", tier: "balanced", used: 86 },
      { id: "spare", tier: "reserve", used: 10 },
    ];
    expect(rank(accounts, {}, 85)).toEqual(["spare", "main"]);
    expect(rank(accounts, {}, 90)).toEqual(["main", "spare"]);
  });

  it("does not treat an old reading as higher usage", () => {
    // 60% read three hours ago once counted as over 85%.
    const accounts: ReadonlyArray<Account> = [
      { id: "main", tier: "balanced", used: 60, checkedAgoMs: 3 * HOUR },
      { id: "spare", tier: "reserve", used: 0 },
    ];
    expect(rank(accounts)).toEqual(["main", "spare"]);
    expect(providerHeadroom(provider(accounts[0]!), NOW, MODEL)).toMatchObject({
      usedPercent: 60,
      stale: true,
    });
  });
});

describe("decideThreadAccount", () => {
  const primary = { id: "au", tier: "balanced", used: 20 } as const;
  const reserve = { id: "main", tier: "reserve", used: 10 } as const;

  it("leaves an account only when it cannot run the thread", () => {
    const evicting: ReadonlyArray<Partial<Account>> = [
      { tier: "paused" },
      { enabled: false },
      { auth: "unauthenticated" },
      { used: 100 },
      { closedForMs: HOUR },
    ];
    for (const change of evicting) {
      expect(
        decide({ accounts: [{ ...primary, ...change }, reserve], current: "au", warm: true }),
      ).toBe("main");
    }
    // Its status has not loaded, or it is merely busy.
    expect(
      decide({ accounts: [{ ...primary, auth: "unknown" }, reserve], current: "au" }),
    ).toBeNull();
    expect(
      decide({
        accounts: [{ ...primary, maxConcurrentRuns: 2 }, reserve],
        current: "au",
        active: { au: 2 },
      }),
    ).toBeNull();
  });

  it("stays put when no other account can run", () => {
    expect(
      decide({
        accounts: [
          { ...primary, used: 100 },
          { ...reserve, closedForMs: HOUR },
        ],
        current: "au",
      }),
    ).toBeNull();
  });

  it("returns to the preferred account once it is healthy, with room, after the cooldown", () => {
    const back = (change: Partial<Account>, options: Partial<Parameters<typeof decide>[0]> = {}) =>
      decide({
        accounts: [{ ...primary, ...change }, reserve],
        current: "main",
        native: ["au"],
        lastSwitchAgoMs: ACCOUNT_SWITCH_COOLDOWN_MS,
        ...options,
      });
    expect(back({})).toBe("au");
    expect(back({}, { warm: true })).toBe("au");
    expect(back({}, { lastSwitchAgoMs: ACCOUNT_SWITCH_COOLDOWN_MS - 1 })).toBeNull();
    // At 80% it would be over its 85% limit again soon.
    expect(back({ used: 80 })).toBeNull();
    expect(back({ closedForMs: HOUR })).toBeNull();
    // Without its own session there, a move costs a warm cache or part of the conversation.
    expect(back({}, { native: [], warm: true })).toBeNull();
    expect(back({}, { native: [], handoffKeepsContext: false })).toBeNull();
    expect(back({}, { native: [] })).toBe("au");
  });

  it("settles instead of bouncing as two accounts trade places around their limits", () => {
    let current = "au";
    let switches = 0;
    for (let used = 80; used <= 99; used += 1) {
      const target = decide({
        accounts: [
          { ...primary, used: current === "au" ? used : 84 },
          { id: "team", tier: "balanced", used: current === "au" ? 84 : used },
        ],
        current,
        native: ["au", "team"],
      });
      if (target !== null) {
        switches += 1;
        current = target;
      }
    }
    expect(switches).toBe(0);
  });
});

describe("account marks", () => {
  it("wakes at the first account that can run, whichever deadline blocks it last", () => {
    const earliest = (accounts: ReadonlyArray<Account>) =>
      earliestPoolResetAt({ pool: poolOf(accounts), model: MODEL, nowMs: NOW });
    expect(
      earliest([
        { id: "au", tier: "balanced", used: 100, resetsInMs: HOUR, closedForMs: 3 * HOUR },
        { id: "main", tier: "reserve", used: 100, resetsInMs: 2 * HOUR },
      ]),
    ).toEqual({ resetsAt: iso(NOW + 2 * HOUR), instanceId: "main" });
  });

  it("closes only the model a mark names", () => {
    const marked = {
      ...provider({ id: "au", tier: "balanced", used: 10 }),
      poolHealth: [
        {
          scope: `model:${MODEL}`,
          state: "closed",
          kind: "model_unavailable",
          until: iso(NOW + HOUR),
          strikes: 1,
          epoch: 0,
        },
      ],
    } as unknown as ServerProvider;
    const view = derivePoolHealthViewFromProvider(marked, "claude:opus", NOW);
    expect(view?.state).toBe("open");
    expect([...(view?.unavailableModels ?? [])]).toEqual([MODEL]);
  });
});
