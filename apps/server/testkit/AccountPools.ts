import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import type { ServerProvider, ServerProviderModel } from "@onicode/contracts/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as Layer from "effect/Layer";

import * as PoolHealthTracker from "../src/provider/PoolHealthTracker.ts";
import * as ProviderPoolRouter from "../src/provider/ProviderPoolRouter.ts";
import * as ProviderRegistryMock from "../src/provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../src/serverSettings.ts";

const model = (slug: string, extra: Partial<ServerProviderModel> = {}): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
  ...extra,
});

const claudeModels = [model("claude-opus-5-5"), model("claude-haiku-4-5")];

const antigravityModels = [
  model("gemini-4-neon", {
    capabilities: {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  }),
  // Both drivers list this one, which is how a stale pool id once crossed drivers.
  model("claude-opus-5-5"),
];

const account = (id: string, driver: "claudeAgent" | "antigravity"): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  status: "ready",
  version: "test",
  auth: {
    status: "authenticated",
    type: driver === "claudeAgent" ? "max" : "oauth-personal",
    email: `${id}@example.com`,
  },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: driver === "claudeAgent" ? claudeModels : antigravityModels,
  slashCommands: [],
  skills: [],
});

/** Two Claude accounts to use freely, one held in reserve, and an Antigravity pool. */
export const accounts = {
  claudeAu: account("claudeAu", "claudeAgent"),
  claudeTeam: account("claudeTeam", "claudeAgent"),
  claudeReserve: account("claudeAgent", "claudeAgent"),
  antigravity2: account("antigravity-2", "antigravity"),
  antigravity3: account("antigravity-3", "antigravity"),
  /** Pays per token, so no pool takes it. */
  claudeApiKey: {
    ...account("claudeApiKey", "claudeAgent"),
    auth: { status: "authenticated", type: "apiKey" },
  } satisfies ServerProvider,
};

export const claudePoolId = ProviderPoolId.make("claude-work");
export const antigravityPoolId = ProviderPoolId.make("antigravity-work");

const member = (provider: ServerProvider, tier: "balanced" | "reserve") => ({
  instanceId: provider.instanceId,
  role: "primary" as const,
  tier,
});

export const providerPools = {
  [claudePoolId]: {
    driver: ProviderDriverKind.make("claudeAgent"),
    mode: "priority_drain" as const,
    autoFailover: true,
    members: [
      member(accounts.claudeAu, "balanced"),
      member(accounts.claudeTeam, "balanced"),
      member(accounts.claudeReserve, "reserve"),
    ],
  },
  [antigravityPoolId]: {
    driver: ProviderDriverKind.make("antigravity"),
    mode: "priority_drain" as const,
    autoFailover: true,
    members: [member(accounts.antigravity2, "balanced"), member(accounts.antigravity3, "balanced")],
  },
};

export const settings = {
  providerPools,
  providerInstances: Object.fromEntries(
    Object.values(accounts).map(({ instanceId, driver }) => [
      instanceId,
      { driver, enabled: true },
    ]),
  ),
};

/** The real router and health tracker over `providers`. */
export const makeLayerRouter = (providers: ReadonlyArray<ServerProvider>) =>
  ProviderPoolRouter.layer.pipe(
    Layer.provideMerge(PoolHealthTracker.layer),
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(settings).pipe(Layer.orDie),
        ProviderRegistryMock.layer(providers),
        Layer.succeed(ProviderHost.ProviderHost, {
          paths: { stateDir: "/tmp/onicode-pools", providerStatusCacheDir: "/tmp/onicode-pools" },
        } as unknown as typeof ProviderHost.ProviderHost.Service),
        NodeServices.layer,
      ),
    ),
  );

export const layerRouter = makeLayerRouter(Object.values(accounts));
