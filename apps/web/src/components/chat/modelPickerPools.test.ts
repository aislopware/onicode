import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  accountStripHeadroom,
  buildModelPickerPoolIndex,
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
});
