import { EnvironmentId } from "@onicode/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@onicode/contracts/settings";
import { UsageLimitSourceId } from "@onicode/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectExternalUsageLinks,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  collectLimitSections,
  collectProviderUsageLimits,
  elapsedShare,
  exhaustedUsageWindow,
  instanceHubs,
  isUsageWindowExhaustedPercent,
  limitSectionHeading,
  overlayPoolHealthOnUsageLimits,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  sameUsageLimitCommandCoverage,
  unshownFailedHubAccounts,
  withUsageLimitsCommands,
} from "./usageLimits.ts";
import { collectLimitNotices } from "./usageLimitsCopy.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["missing default", { defaultSelection: null }, null],
    ["no fallback", { fallbackSelection: null }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it("routes through Burn First and returns Auto accountRouting when default belongs to a pool", () => {
    const models = [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
    ];
    const ag1 = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", type: "oauth-personal", label: "personal@example.com" },
      models,
      usageLimits: {
        checkedAt: limited.checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 10 }],
      },
    });
    const ag3 = provider({
      instanceId: ProviderInstanceId.make("antigravity-3"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", type: "oauth-personal", label: "family@example.com" },
      models,
      usageLimits: {
        checkedAt: limited.checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 40 }],
      },
    });
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerPools: {
        [poolId]: {
          driver: ProviderDriverKind.make("antigravity"),
          label: "Antigravity",
          mode: "priority_drain",
          autoFailover: true,
          members: [
            { instanceId: ag3.instanceId, role: "primary", tier: "burn_first" },
            { instanceId: ag1.instanceId, role: "primary", tier: "balanced" },
          ],
        },
      },
    };
    const resolved = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: ag1.instanceId, model: "gemini-4-neon" },
      fallbackSelection: null,
      providers: [ag1, ag3],
      settings,
      now,
    });
    expect(resolved.selection).toEqual({ instanceId: ag3.instanceId, model: "gemini-4-neon" });
    expect(resolved.accountRouting).toEqual({ mode: "auto", poolId });
  });
  it.each([
    { enabled: false },
    { installed: false },
    { auth: { status: "unauthenticated" as const } },
    { availability: "unavailable" as const },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  it("keeps a full allowance usable when it can go over", () => {
    const windows = [{ ...window, usedPercent: 100, overageAllowed: true }];
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows } }),
        now,
      ),
    ).toBeUndefined();
  });
  it("treats an unknown reset as exhausted", () => {
    const exhausted = { ...window, usedPercent: 100, resetsAt: undefined };
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows: [exhausted] } }),
        now,
      ),
    ).toEqual(exhausted);
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "gpt-6-luna", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_set"],
      "other/model",
      false,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    [
      "opencode",
      ["budget_set"],
      "opencode/second",
      true,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    ["opencode", ["budget_empty"], "opencode/other", false, [], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    [
      "opencode",
      ["budget_all"],
      "opencode-go/model",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
    [
      "opencode",
      ["budget_all"],
      "console-custom/model",
      true,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", false, undefined, []],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("pace", () => {
  it("shows consumed quota and elapsed pace when used display is selected", () => {
    expect(usageLimitDisplayPercent(80, false)).toBe(80);
    expect(usageLimitDisplayPercent(80, true)).toBe(20);
    expect(usageLimitDisplayPercent(40, true)).toBe(60);
    expect(usageLimitDisplayPercent(100, true)).toBe(0);
    expect(usageLimitDisplayPercent(0, true)).toBe(100);
  });
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                displayName: "Work",
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      displayName: "Work",
      namedBy: { environmentId: "env-b", instanceId: "claude" },
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("keeps distinct native instances on one environment separate even when email and workspace match, while still merging matching instances across environments", () => {
    const personal = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "Managed Org" },
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 82 }] },
    });
    const team = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claudeTeam"),
      displayName: "Claude Team",
      accentColor: "#2563eb",
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "Managed Org" },
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 4 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: { providers: [personal, team] },
        },
      ],
      [
        EnvironmentId.make("macbook"),
        {
          entry: { target: { label: "MacBook Pro" } },
          serverConfig: {
            providers: [
              {
                ...personal,
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...weekly, usedPercent: 80 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({
      key: "mac-mini:claudeAgent",
      displayName: "Claude",
      environments: [
        { environmentId: "mac-mini", label: "Mac mini" },
        { environmentId: "macbook", label: "MacBook Pro" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(80);
    expect(accounts[1]).toMatchObject({
      key: "mac-mini:claudeTeam",
      displayName: "Claude Team",
      accentColor: "#2563eb",
      environments: [{ environmentId: "mac-mini", label: "Mac mini" }],
    });
    expect(accounts[1]?.limits.windows[0]?.usedPercent).toBe(4);
  });

  it("separates native provider instances into distinct sections while keeping hub-only accounts pooled", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const input = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                displayName: "Claude",
                auth: { status: "authenticated", email: "a@example.com", workspaceId: "main" },
                usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 82 }] },
              }),
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeTeam"),
                displayName: "Claude Team",
                accentColor: "#2563eb",
                auth: { status: "authenticated", email: "a@example.com", workspaceId: "team" },
                usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 4 }] },
              }),
              provider({
                driver: antigravity,
                instanceId: ProviderInstanceId.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [{ ...weekly, id: "gemini-weekly", usedPercent: 56 }],
                },
              }),
            ],
            usageLimitSources: [
              {
                ...source,
                label: "Team Hub",
                accounts: [
                  {
                    id: "hub-a.json",
                    driver: claude,
                    email: "hub-a@example.com",
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 20 }] },
                  },
                  {
                    id: "hub-b.json",
                    driver: claude,
                    email: "hub-b@example.com",
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 40 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("macbook"),
        {
          entry: { target: { label: "MacBook Pro" } },
          serverConfig: {
            providers: [
              provider({
                driver: antigravity,
                instanceId: ProviderInstanceId.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [{ ...weekly, id: "gemini-weekly", usedPercent: 10 }],
                },
              }),
            ],
          },
        },
      ],
    ]);

    const sections = collectLimitSections(collectLimitAccounts(input), now);
    expect(
      sections.map((section) => {
        const driverLabel = section.driver === claude ? "Claude" : "Antigravity";
        return {
          key: section.key,
          pooled: section.pooled,
          accounts: section.pool.accounts.length,
          heading: limitSectionHeading(section, sections, driverLabel, "Pooled"),
        };
      }),
    ).toEqual([
      {
        key: "native:mac-mini:claudeAgent",
        pooled: false,
        accounts: 1,
        heading: { title: "Claude", subtitle: "Mac mini", isCustomName: false },
      },
      {
        key: "native:mac-mini:claudeTeam",
        pooled: false,
        accounts: 1,
        heading: { title: "Claude Team", subtitle: null, isCustomName: true },
      },
      {
        key: "hub:claudeAgent",
        pooled: true,
        accounts: 2,
        heading: { title: "Claude", subtitle: "Mac mini · Team Hub", isCustomName: false },
      },
      {
        key: "native:mac-mini:antigravity",
        pooled: false,
        accounts: 1,
        heading: { title: "Antigravity", subtitle: "Mac mini", isCustomName: false },
      },
      {
        key: "native:macbook:antigravity",
        pooled: false,
        accounts: 1,
        heading: { title: "Antigravity", subtitle: "MacBook Pro", isCustomName: false },
      },
    ]);
  });

  it("disambiguates pooled hub sections beside custom-named native providers and duplicate titles across environments", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const input = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudePersonal"),
                displayName: "Claude Personal",
                auth: { status: "authenticated", email: "personal@example.com" },
                usageLimits: { checkedAt, windows: [window] },
              }),
              provider({
                driver: antigravity,
                instanceId: ProviderInstanceId.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [{ ...weekly, id: "gemini-weekly", usedPercent: 10 }],
                },
              }),
              provider({
                driver: antigravity,
                instanceId: ProviderInstanceId.make("antigravity_2"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [{ ...weekly, id: "gemini-weekly", usedPercent: 10 }],
                },
              }),
            ],
            usageLimitSources: [
              {
                ...source,
                label: "Team Hub",
                accounts: [
                  {
                    id: "hub-a.json",
                    driver: claude,
                    email: "hub-a@example.com",
                    usageLimits: { checkedAt, windows: [window] },
                  },
                ],
              },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("macbook"),
        {
          entry: { target: { label: "MacBook Pro" } },
          serverConfig: {
            providers: [
              provider({
                driver: antigravity,
                instanceId: ProviderInstanceId.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [{ ...weekly, id: "gemini-weekly", usedPercent: 10 }],
                },
              }),
            ],
          },
        },
      ],
    ]);

    const sections = collectLimitSections(collectLimitAccounts(input), now);
    expect(
      sections.map((section) =>
        limitSectionHeading(
          section,
          sections,
          section.driver === claude ? "Claude" : "Antigravity",
          "Pooled",
        ),
      ),
    ).toEqual([
      { title: "Claude Personal", subtitle: null, isCustomName: true },
      { title: "Claude", subtitle: "Mac mini · Team Hub", isCustomName: false },
      { title: "Antigravity", subtitle: "Mac mini", isCustomName: false },
      { title: "Antigravity", subtitle: "MacBook Pro", isCustomName: false },
    ]);
    const macMiniAntigravity = sections.find((section) => section.driver === antigravity);
    expect(macMiniAntigravity?.pooled).toBe(true);
    expect(macMiniAntigravity?.pool.accounts).toHaveLength(2);
  });

  it("groups managed Claude pools into one segmented section weighted by activeAccounts", () => {
    const input = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                displayName: "Main",
                accentColor: "#d97757",
                auth: {
                  status: "authenticated",
                  type: "customEndpoint",
                  endpoint: "http://127.0.0.1:4100",
                },
                managedPool: {
                  pool: "main",
                  kind: "personal",
                  egressZone: "default",
                  countryCode: "VN",
                  activeAccounts: 5,
                },
                usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
              }),
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeTeam"),
                displayName: "Team",
                accentColor: "#2563eb",
                auth: {
                  status: "authenticated",
                  type: "customEndpoint",
                  endpoint: "http://127.0.0.1:4100",
                },
                managedPool: {
                  pool: "team",
                  kind: "team",
                  egressZone: "default",
                  countryCode: "VN",
                  activeAccounts: 1,
                },
                usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 60 }] },
              }),
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAu"),
                displayName: "AU",
                accentColor: "#059669",
                auth: {
                  status: "authenticated",
                  type: "customEndpoint",
                  endpoint: "http://127.0.0.1:4100",
                },
                managedPool: {
                  pool: "au",
                  kind: "personal",
                  egressZone: "au",
                  countryCode: "AU",
                  activeAccounts: 1,
                },
                usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 20 }] },
              }),
            ],
          },
        },
      ],
    ]);

    const sections = collectLimitSections(collectLimitAccounts(input), now);
    expect(sections).toHaveLength(1);
    const [section] = sections;
    expect(section?.pooled).toBe(true);
    expect(section?.displayName).toBe("Claude Managed");
    expect(section?.pool.accounts.map((account) => account.displayName)).toEqual([
      "Main",
      "AU",
      "Team",
    ]);
    // Weighted average used = (5*10 + 1*60 + 1*20) / 7 = 130 / 7 = 18.57% -> 81% remaining.
    expect(section?.pool.windows[0]?.remainingPercent).toBe(81);
    expect(section?.pool.windows[0]?.columns).toHaveLength(3);
  });

  it("keeps failed hub notices visible when two native instances collide on the same email and workspace", () => {
    const failedAccount = {
      id: "hub.json",
      driver: claude,
      email: "user@example.com",
      workspaceId: "Managed Org",
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
    };
    const input = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                auth: {
                  status: "authenticated",
                  email: "user@example.com",
                  workspaceId: "Managed Org",
                },
                usageLimits: { checkedAt, windows: [window] },
              }),
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeTeam"),
                auth: {
                  status: "authenticated",
                  email: "user@example.com",
                  workspaceId: "Managed Org",
                },
                usageLimits: { checkedAt, windows: [window] },
              }),
            ],
            usageLimitSources: [{ ...source, accounts: [failedAccount] }],
          },
        },
      ],
    ]);
    expect([...unshownFailedHubAccounts(input).values()]).toEqual(["user@example.com"]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "two remote hubs under paths of one origin",
      "https://proxy.example/team-a",
      "hub-b",
      "https://proxy.example/team-b",
      2,
    ],
    [
      "a shared IPv6 tailnet hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      "hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      1,
    ],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
    ["each machine's own IPv6 loopback hub", "http://[::1]:8317", "hub", "http://[::1]:8317", 2],
    [
      "each machine's own localhost subdomain hub",
      "http://hub.localhost:8317",
      "hub",
      "http://hub.localhost:8317",
      2,
    ],
    [
      "each machine's own trailing-dot localhost subdomain hub",
      "http://hub.localhost.:8317",
      "hub",
      "http://hub.localhost.:8317",
      2,
    ],
    [
      "each machine's own mapped IPv4 loopback hub",
      "http://[::ffff:7f00:1]:8317",
      "hub",
      "http://[::ffff:7f00:1]:8317",
      2,
    ],
    ["each machine's own wildcard hub", "http://0.0.0.0:8317", "hub", "http://0.0.0.0:8317", 2],
    ["hubs that report no endpoint", undefined, "hub", undefined, 2],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it.each([
    ["an anonymous remote quota source once", "http://100.64.0.1:8320/quota", ["Gateway"]],
    [
      "a loopback quota source per environment",
      "http://localhost:8320/quota",
      ["Laptop · Gateway", "Desktop · Gateway"],
    ],
  ] as const)("shows %s", (_, endpoint, labels) => {
    const quota = (at: string) => ({
      ...source,
      kind: "http" as const,
      label: "Gateway",
      endpoint,
      checkedAt: at,
      accounts: [],
      quotaAccounts: [{ id: "a", label: at, windows: [window] }],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, serverConfig: { providers: [], usageLimitSources: [quota(checkedAt)] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [], usageLimitSources: [quota("2026-09-03T11:30:00.000Z")] },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
    expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
  });

  it("names a failed account of a hub shared by two environments once", () => {
    const hub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    const failed = unshownFailedHubAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
          },
        ],
      ]),
    );
    expect([...failed.values()]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("keeps Codex monthly subscription usage separate from individual credit caps", () => {
    const monthly = {
      id: "primary",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 20,
      windowDurationMins: 30 * 24 * 60,
    } as const;
    const individual = {
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: 100,
    } as const;
    const account = (id: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
      key: id,
      driver: ProviderDriverKind.make("codex"),
      displayName: id,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: { checkedAt, windows },
    });

    for (const accounts of [
      [account("a", [monthly]), account("b", [individual])],
      [account("a", [individual]), account("b", [monthly])],
      [account("a", [monthly, individual]), account("b", [individual])],
      [account("a", [individual, monthly]), account("b", [monthly])],
    ]) {
      const [pool] = collectLimitPools(accounts, now);
      const rows = new Map(pool?.windows.map((row) => [row.id, row]));
      expect(rows.size).toBe(2);
      const subscription = rows.get("monthly");
      const credits = rows.get("monthly:individual");
      expect(subscription).toMatchObject({ label: "Monthly", remainingPercent: 80 });
      expect(credits).toMatchObject({ label: "Monthly credit limit", remainingPercent: 0 });
      expect(subscription?.members.every((member) => member.window.id === "primary")).toBe(true);
      expect(credits?.members.every((member) => member.window.id === "individual")).toBe(true);
    }
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["codex", "14:00", 100, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it("does not suppress a live session after its weekly reset has already elapsed", () => {
    const expiredWeekly = account("expired-weekly", [
      { ...window, usedPercent: 20, resetsAt: "2026-09-03T15:00:00.000Z" },
      { ...weekly, usedPercent: 99.6, resetsAt: "2026-09-03T11:30:00.000Z" },
    ]);
    const [session] = collectLimitPools([expiredWeekly], now)[0]!.windows;
    expect(session?.remainingPercent).toBe(80);
  });

  it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
    const firstId = unnamed ? "alpha" : "zeta";
    const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
    const secondId = "beta";
    const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
    const antigravity = ProviderDriverKind.make("antigravity");
    const interleaved = [
      {
        id: `${firstId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Weekly",
        usedPercent: 55,
        windowDurationMins: 10_080,
      },
      {
        id: `${secondId}-5h`,
        kind: "session" as const,
        label: `${secondLabel} · 5-hour`,
        usedPercent: 10,
        windowDurationMins: 300,
      },
      {
        id: `${firstId}-5h`,
        kind: "session" as const,
        label: `${firstLabel} · 5-hour`,
        usedPercent: 80,
        windowDurationMins: 300,
      },
      {
        id: `${secondId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Claude and GPT weekly",
        usedPercent: 25,
        windowDurationMins: 10_080,
      },
    ];
    const [pool] = collectLimitPools(
      [
        {
          key: "antigravity:a@example.com",
          driver: antigravity,
          displayName: "Antigravity",
          email: "a@example.com",
          plan: undefined,
          accentColor: undefined,
          environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
          sourceLabel: null,
          redeem: null,
          limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
        },
      ],
      now,
    );
    expect(pool?.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);

    const agyInstance = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
    });
    const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
    expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      endpoint: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("keeps same-environment native instances with matching email and workspace separate in /usage-limits without misattributing hub credits", () => {
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const main = provider({
      driver: claudeDriver,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "Managed Org" },
      usageLimits: { checkedAt: limits.checkedAt, windows: [{ ...window, usedPercent: 20 }] },
    });
    const team = provider({
      driver: claudeDriver,
      instanceId: ProviderInstanceId.make("claudeTeam"),
      displayName: "Claude Team",
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "Managed Org" },
      usageLimits: { checkedAt: limits.checkedAt, windows: [{ ...window, usedPercent: 5 }] },
    });
    const hubWithCredit = {
      ...sources[0]!,
      id: UsageLimitSourceId.make("claude-hub"),
      accounts: [
        {
          id: "shared.json",
          driver: claudeDriver,
          email: "user@example.com",
          workspaceId: "Managed Org",
          usageLimits: {
            checkedAt: "2026-09-03T11:30:00.000Z",
            windows: [{ ...window, usedPercent: 40 }],
            resetCredits: { availableCount: 2, nextCreditId: "hub-credit-1" },
          },
        },
      ],
    };
    const report = collectProviderUsageLimits(team.instanceId, [main, team], [hubWithCredit], now);
    expect(
      report?.accounts.map((account) => ({
        id: account.id,
        displayName: account.displayName,
        credits: account.limits.resetCredits?.availableCount ?? 0,
      })),
    ).toEqual([
      { id: "claudeAgent", displayName: "Claude", credits: 0 },
      { id: "claudeTeam", displayName: "Claude Team", credits: 0 },
      { id: "claude-hub:shared.json", displayName: undefined, credits: 2 },
    ]);

    // A broken duplicate still yields to the healthy instance when only one is usable.
    const brokenTeam = provider({
      ...team,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const merged = collectProviderUsageLimits(main.instanceId, [main, brokenTeam], [], now);
    expect(merged?.accounts.map((account) => account.id)).toEqual(["claudeAgent"]);
  });

  it("follows a proxied instance to the hub at its address path, under any loopback name", () => {
    const team = (
      name: string,
      resetCredits?: { availableCount: number; nextCreditId: string },
    ) => ({
      ...sources[0]!,
      id: UsageLimitSourceId.make(name),
      origin: "http://127.0.0.1:8317",
      endpoint: `http://127.0.0.1:8317/${name}`,
      accounts: [
        {
          id: `${name}-seat`,
          driver: selected.driver,
          usageLimits: resetCredits ? { ...limits, resetCredits } : limits,
        },
      ],
    });
    const proxy = provider({
      instanceId: ProviderInstanceId.make("team-a"),
      auth: {
        status: "authenticated",
        endpoint: "http://localhost:8317",
        endpointUrl: "http://localhost:8317/team-a/v1",
      },
    });
    const report = collectProviderUsageLimits(
      proxy.instanceId,
      [proxy],
      [team("team-a"), team("team-b", { availableCount: 1, nextCreditId: "b-credit" })],
      now,
    );
    expect(report?.accounts.map((account) => account.id)).toEqual(["team-a:team-a-seat"]);
    expect(report?.accounts.flatMap((account) => account.resetCreditInput ?? [])).toEqual([]);
  });

  const hubAt = (id: string, path: string | null) => ({
    id: UsageLimitSourceId.make(id),
    kind: "cliproxy" as const,
    label: id,
    origin: "http://hub:8317",
    ...(path === null ? {} : { endpoint: `http://hub:8317${path}` }),
    checkedAt: limits.checkedAt,
    accounts: [],
  });
  it.each([
    [
      "a sibling path that shares a prefix",
      { endpoint: "http://hub:8317", endpointUrl: "http://hub:8317/team-a/v1" },
      [hubAt("team", "/team"), hubAt("team-a", "/team-a")],
      ["team-a"],
    ],
    [
      "the deepest hub over the root",
      { endpoint: "http://hub:8317", endpointUrl: "http://hub:8317/team/v1" },
      [hubAt("root", ""), hubAt("team", "/team")],
      ["team"],
    ],
    [
      "the root hub for another path",
      { endpoint: "http://hub:8317", endpointUrl: "http://hub:8317/v1" },
      [hubAt("root", ""), hubAt("team", "/team")],
      ["root"],
    ],
    [
      "a hub from a server that sends only its origin",
      { endpoint: "http://hub:8317", endpointUrl: "http://hub:8317/v1" },
      [hubAt("old", null)],
      ["old"],
    ],
    [
      "every hub at its origin for an instance from a server that sends only its origin",
      { endpoint: "http://hub:8317" },
      [hubAt("root", ""), hubAt("team", "/team")],
      ["root", "team"],
    ],
    [
      "only the loopback address it names",
      { endpoint: "http://localhost:8317", endpointUrl: "http://localhost:8317/team/v1" },
      [
        { ...hubAt("first", "/team"), endpoint: "http://127.0.0.1:8317/team" },
        { ...hubAt("second", "/team"), endpoint: "http://127.0.0.2:8317/team" },
      ],
      ["first"],
    ],
  ])("matches an instance to %s", (_name, endpoints, hubs, expected) => {
    const proxy = provider({ auth: { status: "authenticated", ...endpoints } });
    expect(instanceHubs(proxy, hubs).map((hub) => hub.id)).toEqual(expected);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
});

describe("external usage settings", () => {
  it("names the providers a hub lists when it has no account Onicode reads", () => {
    const hub = (unreadProviders?: readonly string[]) =>
      new Map([
        [
          EnvironmentId.make("a"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "Kimi hub",
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  accounts: [],
                  ...(unreadProviders ? { unreadProviders } : {}),
                },
              ],
            },
          },
        ],
      ]);
    expect(collectLimitNotices(hub(["antigravity", "kimi-ai"]))).toEqual([
      "Kimi hub: No Codex, Claude, or Grok accounts. Skipped antigravity, kimi-ai.",
    ]);
    expect(collectLimitNotices(hub())).toEqual(["Kimi hub: No accounts reported."]);
  });
});

describe("multi-account pool limit grouping & weighting", () => {
  const checkedAt = "2026-12-12T09:59:00.000Z";
  const now = Date.parse("2026-12-12T10:00:00.000Z");

  function managedClaudeProvider(
    instanceId: string,
    pool: string,
    activeAccounts: number | undefined,
    usedPercent: number,
    serverUrl = "https://scc.example.com",
  ) {
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: pool,
      enabled: true,
      installed: true,
      version: "2.1.346",
      status: "ready" as const,
      auth: { status: "authenticated" as const, type: "customEndpoint" as const, label: "Pro" },
      checkedAt,
      managedPool: {
        serverUrl,
        pool,
        egressZone: pool === "au" ? "au" : "default",
        ...(activeAccounts !== undefined ? { activeAccounts } : {}),
      },
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent }],
      },
    };
  }

  it("deduplicates Managed Claude pools across two environments pointing at the same server", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "mac-mini" } },
          serverConfig: {
            providers: [
              managedClaudeProvider("claudeAgent", "main", 5, 20),
              managedClaudeProvider("claudeAu", "au", 1, 80),
            ],
            usageLimitSources: [],
          },
        },
      ],
      [
        EnvironmentId.make("macbook"),
        {
          entry: { target: { label: "macbook" } },
          serverConfig: {
            providers: [
              managedClaudeProvider("claudeAgent", "main", 5, 20),
              managedClaudeProvider("claudeAu", "au", 1, 80),
            ],
            usageLimitSources: [],
          },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(presentations);
    expect(accounts).toHaveLength(2);
    const sections = collectLimitSections(accounts, now);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.pooled).toBe(true);
    expect(sections[0]!.pool.accounts).toHaveLength(2);
    // Weighted by activeAccounts: (5 * 20 + 1 * 80) / 6 = 30% used -> 70% remaining
    expect(sections[0]!.pool.windows[0]!.usedPercent).toBe(30);
  });

  it("keeps managed activeAccounts disjoint from plan multipliers when a pool has 0 or missing accounts", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("mac-mini"),
        {
          entry: { target: { label: "mac-mini" } },
          serverConfig: {
            providers: [
              managedClaudeProvider("claudeAgent", "main", 5, 20),
              managedClaudeProvider("claudeAu", "au", 0, 100),
            ],
            usageLimitSources: [],
          },
        },
      ],
    ]);
    const sections = collectLimitSections(collectLimitAccounts(presentations), now);
    // Zero-account pool has weight 0, not planCapacity ("Pro" = 1): (5 * 20 + 0 * 100) / 5 = 20%
    expect(sections[0]!.pool.windows[0]!.usedPercent).toBe(20);
  });

  it("scopes non-managed Antigravity implicit pools per environment when accounts differ", () => {
    const agy = (instanceId: string, email: string, usedPercent: number) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: email,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready" as const,
      auth: { status: "authenticated" as const, type: "oauth-personal" as const, email },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "gemini-5h", kind: "session" as const, label: "Gemini", usedPercent }],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Env A" } },
          serverConfig: {
            providers: [
              agy("antigravity", "a1@gmail.com", 10),
              agy("antigravity-2", "a2@gmail.com", 30),
            ],
            usageLimitSources: [],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Env B" } },
          serverConfig: {
            providers: [
              agy("antigravity", "b1@gmail.com", 50),
              agy("antigravity-2", "b2@gmail.com", 70),
            ],
            usageLimitSources: [],
          },
        },
      ],
    ]);
    const sections = collectLimitSections(collectLimitAccounts(presentations), now);
    expect(sections).toHaveLength(2);
    expect(sections.every((section) => section.pooled && section.pool.accounts.length === 2)).toBe(
      true,
    );
  });

  it("excludes claudeAgent monthly_spend and codex individual windows in exhaustedUsageWindow when plan windows exist even if model is omitted", () => {
    const claudeSpendCap = exhaustedUsageWindow(
      provider({
        driver: ProviderDriverKind.make("claudeAgent"),
        usageLimits: {
          checkedAt,
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 25 },
            { id: "monthly_spend", kind: "other", label: "Extra usage", usedPercent: 100 },
          ],
        },
      }),
      now,
    );
    expect(claudeSpendCap).toBeUndefined();

    const codexCredits = exhaustedUsageWindow(
      provider({
        driver: ProviderDriverKind.make("codex"),
        usageLimits: {
          checkedAt,
          windows: [
            { id: "primary", kind: "session", label: "5-hour", usedPercent: 30 },
            { id: "individual", kind: "other", label: "Credits", usedPercent: 100 },
          ],
        },
      }),
      now,
    );
    expect(codexCredits).toBeUndefined();
  });

  it("overlays claude:<family> poolHealth closed quota marks onto the matching family window only", () => {
    const claudeLimits = {
      checkedAt,
      windows: [
        { id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent: 15 },
        { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 25 },
        { id: "seven_day_opus", kind: "other" as const, label: "Opus", usedPercent: 30 },
        { id: "seven_day_sonnet", kind: "other" as const, label: "Sonnet", usedPercent: 20 },
      ],
    };
    const overlaid = overlayPoolHealthOnUsageLimits(
      ProviderDriverKind.make("claudeAgent"),
      claudeLimits,
      [
        {
          scope: "claude:opus",
          kind: "quota_hard",
          state: "closed",
          until: "2026-09-03T16:00:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    );
    const byId = new Map(overlaid.windows.map((w) => [w.id, w.usedPercent]));
    // Session quota other families can still use stays as measured.
    expect(byId.get("five_hour")).toBe(15);
    expect(byId.get("seven_day_opus")).toBe(100);
    expect(byId.get("seven_day_sonnet")).toBe(20);

    // A mark closes its account only until its deadline.
    const expiredOverlay = overlayPoolHealthOnUsageLimits(
      ProviderDriverKind.make("claudeAgent"),
      claudeLimits,
      [
        {
          scope: "claude:opus",
          kind: "quota_hard",
          state: "closed",
          until: "2026-09-03T16:00:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
      Date.parse("2026-09-03T16:05:00.000Z"),
    );
    const pastUntil = expiredOverlay.windows.find((w) => w.id === "seven_day_opus");
    expect(pastUntil?.usedPercent).toBe(30);

    // A later refusal reset time supersedes an earlier 5h window.resetsAt (e.g. weekly limit hit).
    const laterUntilOverlay = overlayPoolHealthOnUsageLimits(
      ProviderDriverKind.make("claudeAgent"),
      {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "5-hour",
            usedPercent: 40,
            resetsAt: "2026-09-03T15:00:00.000Z",
          },
        ],
      },
      [
        {
          scope: "*",
          kind: "quota_hard",
          state: "closed",
          until: "2026-09-08T15:00:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
      Date.parse("2026-09-03T12:00:00.000Z"),
    );
    expect(laterUntilOverlay.windows[0]?.resetsAt).toBe("2026-09-08T15:00:00.000Z");
  });

  it("honors explicit auto accountRouting on a manual pool and preserves accountRouting when fallback is unusable", () => {
    const agy1 = provider({
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", email: "one@gmail.com" },
      usageLimits: {
        checkedAt,
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 100 }],
      },
    });
    const agy2 = provider({
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity-2"),
      auth: { status: "authenticated", email: "two@gmail.com" },
      usageLimits: {
        checkedAt,
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 10 }],
      },
    });
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const manualPoolSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerPools: {
        [poolId]: {
          driver: ProviderDriverKind.make("antigravity"),
          mode: "manual" as const,
          autoFailover: false,
          members: [
            { instanceId: agy1.instanceId, role: "primary" as const, tier: "balanced" as const },
            { instanceId: agy2.instanceId, role: "primary" as const, tier: "balanced" as const },
          ],
        },
      },
      projectSettingsOverrides: {},
    };
    const explicitAuto = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: agy1.instanceId, model: "gemini-4-neon" },
      fallbackSelection: null,
      providers: [agy1, agy2],
      settings: manualPoolSettings,
      accountRouting: { mode: "auto", poolId },
      now,
    });
    expect(explicitAuto.selection?.instanceId).toBe(agy2.instanceId);
    expect(explicitAuto.accountRouting).toEqual({ mode: "auto", poolId });

    // When both pool members and fallback are exhausted, keep resolvedRouting instead of null.
    const exhaustedAgy2 = {
      ...agy2,
      usageLimits: {
        checkedAt,
        windows: [{ id: "gemini-5h", kind: "session" as const, label: "Gemini", usedPercent: 100 }],
      },
    };
    const unusableFallback = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: agy1.instanceId, model: "gemini-4-neon" },
      fallbackSelection: { instanceId: exhaustedAgy2.instanceId, model: "gemini-4-neon" },
      providers: [agy1, exhaustedAgy2],
      settings: manualPoolSettings,
      accountRouting: { mode: "auto", poolId },
      now,
    });
    expect(unusableFallback.accountRouting).toEqual({ mode: "auto", poolId });
  });

  it("treats floating-point residuals at or above 99.5% as exhausted and 0% remaining", () => {
    expect(isUsageWindowExhaustedPercent(99.4)).toBe(false);
    expect(isUsageWindowExhaustedPercent(99.5)).toBe(true);
    expect(isUsageWindowExhaustedPercent(99.96)).toBe(true);
    expect(isUsageWindowExhaustedPercent(100)).toBe(true);
    expect(
      remainingPercent({ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 99.5 }),
    ).toBe(0);
    expect(
      remainingPercent({ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 99.4 }),
    ).toBe(1);

    const testProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: "1.5.32",
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      checkedAt,
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 99.6,
            resetsAt: "2026-12-15T12:00:00.000Z",
          },
        ],
      },
    };
    expect(exhaustedUsageWindow(testProvider, now, "gemini-4-neon")?.id).toBe("gemini-weekly");
  });
});

describe("external usage links", () => {
  const managed = (auth: ServerProvider["auth"]) =>
    new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              provider({
                auth,
                usageLimits: {
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported", message: "Ask your administrator." },
                  externalUsage: { label: "Quota", url: "https://example.com/quota" },
                },
              }),
            ],
          },
        },
      ],
    ]);

  it.each([
    ["authenticated", 1, 0],
    ["unknown", 1, 0],
    ["unauthenticated", 0, 1],
  ] as const)("shows a %s account's guidance exactly once", (status, links, notices) => {
    const presentations = managed({ status });
    expect(collectExternalUsageLinks(presentations)).toHaveLength(links);
    expect(collectLimitNotices(presentations)).toHaveLength(notices);
  });
});
