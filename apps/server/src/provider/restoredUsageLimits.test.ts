import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { mergeProviderSnapshot } from "./ProviderRegistry.ts";
import { hydrateCachedProvider } from "./providerStatusCache.ts";

const limits = (checkedAt: string, usedPercent: number): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [
    {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      usedPercent,
      resetsAt: "2026-12-27T22:00:00.000Z",
    },
  ],
});
const main = { pool: "main", serverUrl: "https://gateway.example" };

const claude = (overrides: Partial<ServerProvider>): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-22T07:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});
const pending = (overrides: Partial<ServerProvider> = {}) =>
  claude({ status: "warning", auth: { status: "unknown" }, ...overrides });
const boot = (cachedProvider: ServerProvider, fallbackProvider: ServerProvider) =>
  hydrateCachedProvider({ cachedProvider, fallbackProvider });

const cachedAt = "2026-12-22T07:00:00.000Z";
const cached = claude({
  managedPool: main,
  usageLimits: {
    ...limits(cachedAt, 100),
    resetCredits: { availableCount: 1, nextCreditId: "spent-since" },
  },
});

describe("usage limits restored at startup", () => {
  it("shows the cached reading with its own time until the account reports one", () => {
    const booted = boot(cached, pending({ managedPool: main }));
    expect(booted.usageLimits).toEqual(limits(cachedAt, 100));

    const failed = mergeProviderSnapshot(
      booted,
      claude({
        managedPool: main,
        usageLimits: {
          checkedAt: "2026-12-22T09:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        },
      }),
    );
    expect(failed.usageLimits).toEqual(limits(cachedAt, 100));

    const fresh = limits("2026-12-22T09:05:00.000Z", 3);
    const live = mergeProviderSnapshot(failed, claude({ managedPool: main, usageLimits: fresh }));
    expect(live.usageLimits).toBe(fresh);
    // From here on the provider decides, so a cleared reading stays cleared.
    expect(mergeProviderSnapshot(live, claude({ managedPool: main })).usageLimits).toBeUndefined();
  });

  it("adds a window streamed before the first full reading", () => {
    const session = { id: "five_hour", kind: "session", label: "Session", usedPercent: 8 } as const;
    const merged = mergeProviderSnapshot(
      boot(cached, pending({ managedPool: main })),
      claude({
        managedPool: main,
        usageLimits: {
          checkedAt: "2026-12-22T09:00:00.000Z",
          windows: [session],
          unavailable: { reason: "probeFailed" },
        },
      }),
    );
    expect(merged.usageLimits?.windows).toEqual([session, ...limits(cachedAt, 100).windows]);
    expect(merged.usageLimits?.unavailable).toBeUndefined();
  });

  it("drops the cached reading of another account", () => {
    expect(
      boot(cached, pending({ managedPool: { ...main, pool: "au" } })).usageLimits,
    ).toBeUndefined();
    const personal = boot(
      claude({
        auth: { status: "authenticated", email: "a@example.com" },
        usageLimits: limits(cachedAt, 100),
      }),
      pending(),
    );
    expect(personal.usageLimits).toBeDefined();
    const switched = claude({ auth: { status: "authenticated", email: "b@example.com" } });
    expect(mergeProviderSnapshot(personal, switched).usageLimits).toBeUndefined();
    const signedOut = claude({ status: "error", auth: { status: "unauthenticated" } });
    expect(mergeProviderSnapshot(personal, signedOut).usageLimits).toBeUndefined();
  });
});
