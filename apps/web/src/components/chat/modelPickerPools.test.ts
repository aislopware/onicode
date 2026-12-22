import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ServerProvider,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  accountStripHeadroom,
  buildModelPickerPoolIndex,
  hasAutoEligibleModelSupport,
  hasEligibleAutoMember,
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

  it("resolves pool target instance for Auto vs explicit pin and reports model-family Antigravity headroom", () => {
    const agy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Personal",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 95 },
          { id: "3p-5h", kind: "session", label: "3P", usedPercent: 10 },
        ],
      },
    });
    const agy2 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      displayName: "Work",
      auth: { status: "authenticated", type: "oauth-personal", email: "work@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 20 },
          { id: "3p-5h", kind: "session", label: "3P", usedPercent: 80 },
        ],
      },
    });

    const entries = deriveProviderInstanceEntries([agy1, agy2]);
    const index = buildModelPickerPoolIndex({ instanceEntries: entries });
    const poolItem = index.poolItemByInstanceId.get(agy1.instanceId)!;

    // Auto picks Work for Gemini (Personal is above soft reserve at 95% used).
    expect(
      resolvePoolTargetInstanceId({
        poolItem,
        stripChoice: "auto",
        activeInstanceId: agy1.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(agy2.instanceId);

    // Explicit pin overrides Auto.
    expect(
      resolvePoolTargetInstanceId({
        poolItem,
        stripChoice: agy1.instanceId,
        activeInstanceId: agy2.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(agy1.instanceId);

    // Account strip headroom tracks Antigravity's model family.
    expect(
      accountStripHeadroom({ entry: entries[0]!, model: "gemini-4-neon", nowMs: NOW }).percent,
    ).toBe(5);
    expect(
      accountStripHeadroom({ entry: entries[0]!, model: "claude-opus-5-5", nowMs: NOW }).percent,
    ).toBe(90);
  });

  it("never falls back to paid API-key accounts in Auto mode and preserves healthy Auto threads on open", () => {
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
    expect(hasAutoEligibleModelSupport(poolItem, "gemini-4-neon")).toBe(true);
    expect(hasAutoEligibleModelSupport(poolItem, "api-only-model")).toBe(false);
    // Even when subAgy is 100% exhausted so ranking is empty, Auto must never fall back to apiKeyAgy.
    expect(
      resolveAutoPoolTargetInstanceId({
        poolItem,
        activeInstanceId: apiKeyAgy.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(subAgy.instanceId);

    // Opening the picker on an existing healthy Auto thread preserves its active account.
    const healthyAgy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Personal",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 60 }],
      },
    });
    const healthyAgy2 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      displayName: "Work",
      auth: { status: "authenticated", type: "oauth-personal", email: "work@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 10 }],
      },
    });
    const healthyIndex = buildModelPickerPoolIndex({
      instanceEntries: deriveProviderInstanceEntries([healthyAgy1, healthyAgy2]),
    });
    const healthyPool = healthyIndex.poolItemByInstanceId.get(healthyAgy1.instanceId)!;
    expect(
      resolvePoolTargetInstanceId({
        poolItem: healthyPool,
        stripChoice: undefined,
        activeInstanceId: healthyAgy1.instanceId,
        accountRouting: { mode: "auto", poolId: healthyPool.poolId },
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(healthyAgy1.instanceId);

    // Live closed refusal overrides stale green headroom in the inline accordion,
    // even when a concurrent circuit_open mark is also active on the same account.
    const refusedEntry = deriveProviderInstanceEntries([
      {
        ...healthyAgy2,
        poolHealth: [
          {
            scope: "gemini" as never,
            state: "closed",
            kind: "quota_hard",
            strikes: 1,
            epoch: 1,
          },
          {
            scope: "*:circuit" as never,
            state: "closed",
            kind: "circuit_open",
            until: "2026-12-12T10:05:00.000Z",
            strikes: 3,
            epoch: 1,
          },
        ],
      },
    ])[0]!;
    expect(
      accountStripHeadroom({ entry: refusedEntry, model: "gemini-4-neon", nowMs: NOW }),
    ).toEqual({ percent: 0, exhausted: true, stale: false });

    // Opening the picker on an Auto thread whose active account is closed (`quota_hard`) must NOT preserve it.
    const closedActiveIndex = buildModelPickerPoolIndex({
      instanceEntries: deriveProviderInstanceEntries([
        {
          ...healthyAgy1,
          poolHealth: [
            {
              scope: "gemini" as never,
              state: "closed",
              kind: "quota_hard",
              strikes: 1,
              epoch: 1,
            },
          ],
        },
        healthyAgy2,
      ]),
    });
    const closedActivePool = closedActiveIndex.poolItemByInstanceId.get(healthyAgy1.instanceId)!;
    expect(
      resolvePoolTargetInstanceId({
        poolItem: closedActivePool,
        stripChoice: undefined,
        activeInstanceId: healthyAgy1.instanceId,
        accountRouting: { mode: "auto", poolId: closedActivePool.poolId },
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBe(healthyAgy2.instanceId);

    // Sticky effort options are shared across pool sibling accounts.
    expect(
      resolvePoolStickyModelOptions({
        stickyOptionsByModelByProvider: {
          [healthyAgy1.instanceId]: {
            "gemini-4-neon": [{ id: "effort", value: "xhigh" }],
          },
        },
        instanceId: healthyAgy2.instanceId,
        model: "gemini-4-neon",
        poolMemberInstanceIds: [healthyAgy1.instanceId, healthyAgy2.instanceId],
      }),
    ).toEqual([{ id: "effort", value: "xhigh" }]);
  });
});
