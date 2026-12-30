import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  autoRoutesPastAccount,
  buildModelPickerPoolIndex,
  hasEligibleAutoMember,
  poolAccountChoice,
  resolveAutoPoolTargetInstanceId,
  resolvePoolStickyModelOptions,
  resolvePoolTargetInstanceId,
} from "./modelPickerPools";

const NOW = Date.parse("2026-12-12T10:00:00.000Z");

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId: string;
    readonly driver: string;
  },
): ServerProvider {
  return {
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-12T09:59:00.000Z",
    models: [
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
  };
}

describe("modelPickerPools", () => {
  it("groups managed Claude pools into one rail tab while keeping paid API-key Claude separate", () => {
    const main = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Main",
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
      managedPool: {
        serverUrl: "https://scc.test",
        pool: "main",
        egressZone: "default",
        activeAccounts: 5,
      },
    });
    const au = makeProvider({
      instanceId: "claudeAu",
      driver: "claudeAgent",
      displayName: "AU",
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
      managedPool: {
        serverUrl: "https://scc.test",
        pool: "au",
        egressZone: "au",
        activeAccounts: 1,
      },
    });
    const paidApi = makeProvider({
      instanceId: "claudeApi",
      driver: "claudeAgent",
      displayName: "Anthropic API",
      auth: { status: "authenticated", type: "apiKey" },
    });

    const entries = deriveProviderInstanceEntries([main, au, paidApi]);
    const index = buildModelPickerPoolIndex({ instanceEntries: entries });

    expect(index.railItems.map((item) => ({ kind: item.kind, label: item.label }))).toEqual([
      { kind: "pool", label: "Claude Managed" },
      { kind: "instance", label: "Anthropic API" },
    ]);
    expect(index.poolItemByInstanceId.get(main.instanceId)?.members).toHaveLength(2);
    expect(index.poolItemByInstanceId.get(paidApi.instanceId)).toBeUndefined();
  });

  const agy = (id: string, email: string, overrides: Partial<ServerProvider> = {}) =>
    makeProvider({
      driver: "antigravity",
      displayName: email,
      auth: { status: "authenticated", type: "oauth-personal", email: `${email}@gmail.com` },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      ...overrides,
      instanceId: id,
    });
  const poolOf = (providers: ReadonlyArray<ServerProvider>) => {
    const index = buildModelPickerPoolIndex({
      instanceEntries: deriveProviderInstanceEntries(providers),
    });
    return index.poolItemByInstanceId.get(providers[0]!.instanceId)!;
  };
  const usedUp = {
    usageLimits: {
      checkedAt: "2026-12-12T09:59:00.000Z",
      windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 100 }],
    },
  } as const;

  it("keeps the account the thread is on when Auto is chosen, even with a freer one", () => {
    const poolItem = poolOf([agy("antigravity", "personal", usedUp), agy("antigravity-2", "work")]);
    const pick = { poolItem, model: "gemini-4-neon", nowMs: NOW };
    const [first, second] = poolItem.members.map((member) => member.instanceId);

    // The server moves a thread whose account is used up; naming another account here would pin
    // the choice to what this window last saw.
    expect(resolvePoolTargetInstanceId({ ...pick, choice: "auto", activeInstanceId: first! })).toBe(
      first,
    );
    expect(
      resolvePoolTargetInstanceId({ ...pick, choice: first!, activeInstanceId: second! }),
    ).toBe(first);
  });

  it("leaves an account that lacks the model", () => {
    const poolItem = poolOf([
      agy("antigravity", "personal", {
        models: [{ slug: "other", name: "Other", isCustom: false, capabilities: null }],
      }),
      agy("antigravity-2", "work"),
    ]);
    expect(
      resolveAutoPoolTargetInstanceId({
        poolItem,
        activeInstanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe("antigravity-2");
  });

  it("keeps Auto while no account has reported its sign-in state", () => {
    const poolId = ProviderPoolId.make("ag-explicit");
    const unknown = { auth: { status: "unknown" } } as const;
    const providers = [
      agy("antigravity", "personal", unknown),
      agy("antigravity-2", "work", unknown),
    ];
    const index = buildModelPickerPoolIndex({
      instanceEntries: deriveProviderInstanceEntries(providers),
      settings: {
        providerPools: {
          [poolId]: {
            driver: ProviderDriverKind.make("antigravity"),
            label: "Antigravity",
            mode: "balanced_headroom",
            autoFailover: true,
            softReservePercent: 10,
            preferSameEgressZone: true,
            members: providers.map(({ instanceId }) => ({ instanceId, role: "primary" as const })),
          },
        },
        projectSettingsOverrides: {},
      },
    });
    const poolItem = index.poolItemByPoolId.get(poolId)!;
    const activeInstanceId = providers[0]!.instanceId;
    expect(hasEligibleAutoMember(poolItem)).toBe(false);
    expect(
      poolAccountChoice({
        poolItem,
        route: { mode: "auto", pool: poolItem.pool },
        stripChoice: undefined,
        activeInstanceId,
      }),
    ).toBe("auto");
    expect(
      resolvePoolTargetInstanceId({
        poolItem,
        choice: "auto",
        activeInstanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(activeInstanceId);
  });

  it("lets an Auto thread send past an account that cannot run, but not a pinned one", () => {
    const providers = [
      agy("antigravity", "personal", { auth: { status: "unauthenticated" } }),
      agy("antigravity-2", "work"),
      agy("antigravity-3", "spare"),
    ];
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const input = {
      settings: undefined,
      providers,
      projectId: null,
      selection: { instanceId: providers[0]!.instanceId, model: "gemini-4-neon" },
    };
    expect(autoRoutesPastAccount({ ...input, accountRouting: { mode: "auto", poolId } })).toBe(
      true,
    );
    expect(autoRoutesPastAccount({ ...input, accountRouting: { mode: "pinned", poolId } })).toBe(
      false,
    );
  });

  it("never falls back to paid API-key accounts in Auto mode", () => {
    const apiKeyAgy = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "API Key",
      auth: { status: "authenticated", type: "gemini-api-key" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
    });
    const subAgy = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      displayName: "Personal",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 100 }],
      },
    });
    const poolId = ProviderPoolId.make("ag-explicit");
    const entries = deriveProviderInstanceEntries([apiKeyAgy, subAgy]);
    const index = buildModelPickerPoolIndex({
      instanceEntries: entries,
      settings: {
        providerPools: {
          [poolId]: {
            driver: ProviderDriverKind.make("antigravity"),
            label: "Antigravity",
            mode: "priority_drain",
            autoFailover: false,
            softReservePercent: 10,
            preferSameEgressZone: true,
            members: [
              { instanceId: apiKeyAgy.instanceId, role: "primary" },
              { instanceId: subAgy.instanceId, role: "primary" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
    });
    const poolItem = index.poolItemByPoolId.get(poolId)!;
    expect(hasEligibleAutoMember(poolItem)).toBe(true);
    // Even when subAgy is 100% exhausted so ranking is empty, Auto must never fall back to apiKeyAgy.
    expect(
      resolveAutoPoolTargetInstanceId({
        poolItem,
        activeInstanceId: apiKeyAgy.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(subAgy.instanceId);
  });

  it("shares remembered model options between the accounts of a pool", () => {
    const first = ProviderInstanceId.make("antigravity");
    const second = ProviderInstanceId.make("antigravity-2");
    expect(
      resolvePoolStickyModelOptions({
        stickyOptionsByModelByProvider: {
          [first]: {
            "gemini-4-neon": [{ id: "effort", value: "xhigh" }],
          },
        },
        instanceId: second,
        model: "gemini-4-neon",
        poolMemberInstanceIds: [first, second],
      }),
    ).toEqual([{ id: "effort", value: "xhigh" }]);
  });
});
