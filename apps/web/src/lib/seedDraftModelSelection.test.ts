import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { expect, it } from "vite-plus/test";

import { retargetAccountRouting } from "./seedDraftModelSelection";

const account = (id: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", type: "oauth-personal", email: `${id}@example.com` },
  checkedAt: "2026-12-12T09:59:00.000Z",
  models: [{ slug: "gemini-4-neon", name: "Gemini", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

it("keeps a moved draft's pin under the new machine's pool, unless the account is not there", () => {
  const pools = resolveEffectiveProviderPools({
    settings: undefined,
    providers: [account("antigravity"), account("antigravity-2")],
  });
  const pin = { mode: "pinned", poolId: ProviderPoolId.make("machine-a-pool") } as const;

  expect(retargetAccountRouting(pin, pools, ProviderInstanceId.make("antigravity"))).toEqual({
    mode: "pinned",
    poolId: "antigravity-accounts",
  });
  expect(retargetAccountRouting(pin, pools, ProviderInstanceId.make("antigravity-9"))).toBeNull();
});
