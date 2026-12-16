import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  serverProviderCheckStamps,
  UsageLimitSourceId,
  usageLimitSourceCheckStamps,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "onicode-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("writes reset times in the system clock's hour cycle", () => {
    const clock = (hourCycle: "h12" | "h23") =>
      new Date(window.resetsAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
        hourCycle,
      });
    // A 12-hour time contains its 24-hour digits at noon, so only the 24-hour case checks absence.
    for (const [is24Hour, shown, hidden] of [
      [true, clock("h23"), clock("h12")],
      [false, clock("h12"), null],
    ] as const) {
      const snapshot = buildSubscriptionUsageSnapshot(
        presentations(),
        deepLink,
        6,
        undefined,
        is24Hour,
      );
      const session = snapshot.providers[0]?.windows[0];
      expect(snapshot.is24Hour).toBe(is24Hour);
      expect(session?.reset).toContain(shown);
      if (hidden !== null) expect(session?.reset).not.toContain(hidden);
      expect(session?.accounts?.[0]?.reset).toBe(shown);
    }
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("includes Antigravity subscription limits in widget snapshots", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([
        provider({
          driver: ProviderDriverKind.make("antigravity"),
          instanceId: ProviderInstanceId.make("antigravity"),
          displayName: "Antigravity",
          usageLimits: {
            checkedAt,
            windows: [
              { ...window, id: "gemini-session", label: "Gemini · 5 hours", usedPercent: 25 },
            ],
          },
        }),
      ]),
      deepLink,
    );
    expect(snapshot.providers.map((entry) => entry.name)).toEqual(["Antigravity"]);
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(75);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });

  it("excludes Paused pool members, orders Burn First -> Balanced -> Reserve, weights Managed Claude by activeAccounts, and overlays closed poolHealth marks", () => {
    const agBurn = provider({
      instanceId: ProviderInstanceId.make("antigravity-3"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Family Ultra",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 10 }],
      },
      poolHealth: [
        {
          scope: "gemini",
          kind: "quota_hard",
          state: "closed",
          until: "2026-09-05T14:00:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    const agBalanced = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Personal",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 20 }],
      },
    });
    const agReserve = provider({
      instanceId: ProviderInstanceId.make("antigravity-2"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Backup",
      auth: { status: "authenticated", type: "oauth-personal", email: "backup@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 40 }],
      },
    });
    const agPaused = provider({
      instanceId: ProviderInstanceId.make("antigravity-4"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Paused Account",
      auth: { status: "authenticated", type: "oauth-personal", email: "paused@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "gemini-5h", usedPercent: 0 }],
      },
    });
    const claudeMain = provider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Main",
      managedPool: { pool: "main", activeAccounts: 5, egressZone: "vn" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "five_hour", usedPercent: 20 }],
      },
    });
    const claudeAu = provider({
      instanceId: ProviderInstanceId.make("claudeAu"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude AU",
      managedPool: { pool: "au", activeAccounts: 1, egressZone: "au" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, id: "five_hour", usedPercent: 80 }],
      },
    });

    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerPools: {
        [ProviderPoolId.make("antigravity-accounts")]: {
          driver: ProviderDriverKind.make("antigravity"),
          label: "Antigravity",
          mode: "priority_drain" as const,
          autoFailover: true,
          members: [
            {
              instanceId: ProviderInstanceId.make("antigravity-4"),
              role: "manual_only" as const,
              tier: "paused" as const,
            },
            {
              instanceId: ProviderInstanceId.make("antigravity-2"),
              role: "spillover" as const,
              tier: "reserve" as const,
            },
            {
              instanceId: ProviderInstanceId.make("antigravity"),
              role: "primary" as const,
              tier: "balanced" as const,
            },
            {
              instanceId: ProviderInstanceId.make("antigravity-3"),
              role: "primary" as const,
              tier: "burn_first" as const,
            },
          ],
        },
      },
    };

    const presentations = new Map([
      [
        EnvironmentId.make("env"),
        {
          entry: { target: { label: "Mac mini" } },
          serverConfig: {
            settings,
            providers: [agPaused, agReserve, agBalanced, agBurn, claudeMain, claudeAu],
            usageLimitSources: [],
          },
        },
      ],
    ]);

    const snapshot = buildSubscriptionUsageSnapshot(
      presentations,
      deepLink,
      6,
      undefined,
      undefined,
      undefined,
      Date.parse(checkedAt),
    );
    const agWidget = snapshot.providers.find((entry) => entry.name === "Antigravity");
    const claudeWidget = snapshot.providers.find((entry) => entry.name === "Claude");
    expect(agWidget?.windows[0]?.accounts?.map((account) => account.name)).toEqual([
      "Family Ultra",
      "Personal",
      "Backup",
    ]);
    // Family Ultra closed quota refusal overlays stale 10% used -> 0% remaining!
    expect(agWidget?.windows[0]?.accounts?.[0]?.remaining).toBe(0);
    // Weighted average across Claude Main (5x @ 80% left) and Claude AU (1x @ 20% left) = (400 + 20)/6 = 70%
    expect(claudeWidget?.windows[0]?.remaining).toBe(70);
  });
});
