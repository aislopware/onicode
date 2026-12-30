import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId, type ThreadAccountRouting } from "@onicode/contracts/providerPool";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import { UsageLimitSourceId } from "@onicode/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadPoolAvailability,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("reads an Auto thread's own account, and counts the accounts it can move to", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const account = (
      id: string,
      windows: ReadonlyArray<readonly ["session" | "weekly", number]>,
      overrides: Partial<ServerProvider> = {},
    ): ServerProvider => ({
      ...claudeInstance({
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: windows.map(([kind, usedPercent]) => ({
          id: kind === "session" ? "five_hour" : "seven_day",
          kind,
          label: kind === "session" ? "Session" : "Weekly",
          usedPercent,
          resetsAt: "2026-11-02T00:00:00.000Z",
        })),
      }),
      driver,
      instanceId: ProviderInstanceId.make(id),
      auth: { status: "authenticated", type: "oauth" },
      managedPool: { pool: id, activeAccounts: 1, serverUrl: "https://pool.test" },
      ...overrides,
    });
    const au = account("claudeAu", [["weekly", 29]], {
      poolHealth: [
        {
          scope: "claude",
          kind: "quota_soft",
          state: "closed",
          until: "2026-10-30T12:15:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    const team = account("claudeTeam", [
      ["session", 7],
      ["weekly", 40],
    ]);
    const signedOut = account("claudeAgent", [["weekly", 5]], {
      auth: { status: "unauthenticated" },
    });
    const paused = account("claudeSpare", [["weekly", 0]]);
    const providers = [au, team, signedOut, paused];
    const poolId = ProviderPoolId.make("claude-managed");
    const now = Date.parse("2026-10-30T12:00:00.000Z");

    const limits = resolveThreadDetailsLimits(au.instanceId, null, providers, [], now);
    expect(limits?.kind === "instance" && limits.limits.windows).toMatchObject([
      { label: "Weekly", usedPercent: 29 },
    ]);

    const availability = (accountRouting: ThreadAccountRouting | null) =>
      resolveThreadPoolAvailability({
        instanceId: au.instanceId,
        model: null,
        providers,
        accountRouting,
        projectId: null,
        now,
        settings: {
          projectSettingsOverrides: {},
          providerPools: {
            [poolId]: {
              driver,
              mode: "balanced_headroom",
              autoFailover: true,
              members: providers.map(({ instanceId }) => ({
                instanceId,
                role: "primary",
                tier: instanceId === paused.instanceId ? "paused" : "balanced",
              })),
            },
          },
        },
      });
    expect(availability(null)).toMatchObject({
      available: 1,
      total: 3,
      current: { kind: "exhausted_short", resetsAtMs: Date.parse("2026-10-30T12:15:00.000Z") },
    });
    expect(availability({ mode: "pinned", poolId })).toBeNull();
  });
});
