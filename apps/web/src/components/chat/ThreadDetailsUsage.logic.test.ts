import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { poolSources, resolveThreadDetailsLimits } from "./ThreadDetailsUsage.logic";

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
  readonly email?: string;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  endpoint = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    endpoint,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.email ? { email: account.email } : {}),
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
  logins: readonly ServerProvider[] = [],
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own), ...logins],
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

  it("takes a fresher local reading of a hub account its one workspace identifies", () => {
    const sources = [hub("Hub", [{ id: "a.json", email: "a@example.com", limits: limitsAt(20) }])];
    const login = (id: string, workspaceId: string, usedPercent: number): ServerProvider => ({
      ...claudeInstance({ ...limitsAt(usedPercent), checkedAt: "2026-10-30T11:59:30.000Z" }),
      instanceId: ProviderInstanceId.make(id),
      auth: { status: "authenticated", email: "A@example.com", workspaceId },
    });
    expect(shown(unsupported, sources, null, [login("local", "org-1", 100)])).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 0, accounts: 1, from: { hubs: [], signedIn: true } }],
    });
    // Two workspaces of one email leave the hub account's workspace unknown.
    expect(
      shown(unsupported, sources, null, [
        login("local", "org-1", 100),
        login("other", "org-2", 50),
      ]),
    ).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 80, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
    // Two native instances sharing the same email and workspace stay out of the hub pool rather than inflating it.
    expect(
      shown(unsupported, sources, null, [
        login("local-a", "org-1", 100),
        login("local-b", "org-1", 50),
      ]),
    ).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 80, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("shows aggregated pool headroom for Auto-routed threads and excludes Paused accounts", () => {
    const agDriver = ProviderDriverKind.make("antigravity");
    const ag1: ServerProvider = {
      ...claudeInstance(limitsAt(100)),
      driver: agDriver,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
      usageLimits: {
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            windowDurationMins: 300,
            resetsAt: "2026-10-30T14:00:00.000Z",
          },
        ],
      },
    };
    const ag2: ServerProvider = {
      ...ag1,
      instanceId: ProviderInstanceId.make("antigravity-2"),
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
      usageLimits: {
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 20,
            windowDurationMins: 300,
            resetsAt: "2026-10-30T15:00:00.000Z",
          },
        ],
      },
    };
    const agPaused: ServerProvider = {
      ...ag1,
      instanceId: ProviderInstanceId.make("antigravity-paused"),
      auth: { status: "authenticated", type: "oauth-personal", email: "paused@gmail.com" },
      usageLimits: {
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 0,
            windowDurationMins: 300,
            resetsAt: "2026-10-30T15:00:00.000Z",
          },
        ],
      },
    };
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const resolved = resolveThreadDetailsLimits(
      ag1.instanceId,
      "gemini-4-neon",
      [ag1, ag2, agPaused],
      [],
      Date.parse("2026-10-30T12:00:00.000Z"),
      {
        accountRouting: { mode: "auto", poolId },
        settings: {
          providerPools: {
            [poolId]: {
              driver: agDriver,
              mode: "priority_drain",
              autoFailover: true,
              members: [
                { instanceId: ag1.instanceId, role: "primary", tier: "burn_first" },
                { instanceId: ag2.instanceId, role: "primary", tier: "balanced" },
                { instanceId: agPaused.instanceId, role: "manual_only", tier: "paused" },
              ],
            },
          },
          projectSettingsOverrides: {},
        },
      },
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind === "pool") {
      expect(resolved.windows[0]?.members).toHaveLength(2);
      expect(resolved.windows[0]?.usedPercent).toBe(60);
    }
  });
});
