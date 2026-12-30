import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import type { ServerConfig } from "@onicode/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@onicode/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRoutingForModelPick,
  isSendModelUnavailable,
  planThreadModelPick,
} from "./accountRoute";

const provider = (instanceId: string, status: "authenticated" | "unauthenticated") => ({
  instanceId,
  driver: "antigravity",
  enabled: true,
  installed: true,
  auth: { status, type: "oauth-personal", email: `${instanceId}@gmail.com` },
  models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
});
const poolId = ProviderPoolId.make("google-accounts");
const configWith = (second: "authenticated" | "unauthenticated", policy = {}) =>
  ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        ["antigravity", "antigravity-2"].map((id) => [
          id,
          { driver: "antigravity", enabled: true },
        ]),
      ),
      providerPools: {
        [poolId]: {
          driver: "antigravity",
          mode: "balanced_headroom",
          autoFailover: true,
          members: ["antigravity", "antigravity-2"].map((instanceId) => ({
            instanceId,
            role: "primary",
            tier: "balanced",
          })),
        },
      },
    },
    providers: [provider("antigravity", "unauthenticated"), provider("antigravity-2", second)],
    ...policy,
  }) as unknown as ServerConfig;
const config = configWith("authenticated");
const first = ProviderInstanceId.make("antigravity");
const second = ProviderInstanceId.make("antigravity-2");
const selection = { instanceId: first, model: "gemini-4-neon" };

describe("account routes", () => {
  it("sends past a signed-out account only on Auto with another account that can run", () => {
    expect(isSendModelUnavailable(config, selection, null, null)).toBe(false);
    expect(isSendModelUnavailable(config, selection, null, { mode: "auto", poolId })).toBe(false);
    expect(isSendModelUnavailable(config, selection, null, { mode: "pinned", poolId })).toBe(true);
    expect(isSendModelUnavailable(configWith("unauthenticated"), selection, null, null)).toBe(true);
    const denied = configWith("authenticated", {
      managedPolicy: { limits: { providers: { allowedDrivers: ["codex"] } } },
    });
    expect(isSendModelUnavailable(denied, selection, null, null)).toBe(true);
  });

  it("keeps a pin inside its pool, whatever pool the stored routing names", () => {
    const stale = ProviderPoolId.make("another-pool");
    const pick = (mode: "auto" | "pinned", instanceId: ProviderInstanceId) =>
      accountRoutingForModelPick(
        { config, projectId: null, instanceId: first, accountRouting: { mode, poolId: stale } },
        instanceId,
      );
    expect(pick("pinned", second)).toEqual({ mode: "pinned", poolId });
    expect(pick("auto", second)).toEqual({ mode: "auto", poolId });
    expect(pick("auto", ProviderInstanceId.make("codex"))).toBeNull();
  });
});

const current = { instanceId: ProviderInstanceId.make("claude-a"), model: "claude-opus-5-5" };
const other = { ...current, instanceId: ProviderInstanceId.make("claude-b") };
const auto = { mode: "auto", poolId } as const;
const pinned = { mode: "pinned", poolId } as const;

describe("planThreadModelPick", () => {
  it("saves Auto without naming the account the phone last saw", () => {
    const plan = (accountRouting: typeof auto | typeof pinned | null) =>
      planThreadModelPick({
        thread: { modelSelection: current, accountRouting },
        hasDraftPick: false,
        modelSelection: { ...current },
        accountRouting: auto,
      });
    expect(plan(pinned)).toEqual({
      keepInDraft: false,
      save: { modelSelection: current, accountRouting: auto, keepModelSelection: true },
    });
    expect(plan(auto)).toEqual({ keepInDraft: false, save: null });
  });

  it("keeps an unsent pick and its routing together, and saves it only on the same account", () => {
    const plan = (modelSelection: typeof current, hasDraftPick = false) =>
      planThreadModelPick({
        thread: { modelSelection: current, accountRouting: auto },
        hasDraftPick,
        modelSelection,
        accountRouting: pinned,
      });
    expect(plan(other)).toEqual({ keepInDraft: true, save: null });
    expect(plan(current)).toEqual({
      keepInDraft: true,
      save: { modelSelection: current, accountRouting: pinned },
    });
    expect(
      planThreadModelPick({
        thread: { modelSelection: current, accountRouting: pinned },
        hasDraftPick: true,
        modelSelection: current,
        accountRouting: auto,
      }).keepInDraft,
    ).toBe(true);
  });
});
