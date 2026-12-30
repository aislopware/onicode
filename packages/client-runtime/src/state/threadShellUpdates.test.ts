import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { setModelSelection } from "./threadShellUpdates.ts";

it("shows a saved account routing at once and keeps the account on a routing-only save", () => {
  const now = DateTime.makeUnsafe("2026-12-12T10:00:00.000Z");
  const poolId = ProviderPoolId.make("claude-managed");
  const selection = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "opus" });
  const thread = {
    modelSelection: selection("claudeAgent"),
    accountRouting: { mode: "pinned", poolId },
  } as never;
  const auto = { mode: "auto", poolId } as const;

  expect(
    setModelSelection({
      modelSelection: selection("claudeAu"),
      accountRouting: auto,
      keepModelSelection: true,
    })(thread, now, false),
  ).toEqual({ modelSelection: selection("claudeAgent"), accountRouting: auto });
  expect(setModelSelection({ modelSelection: selection("claudeAu") })(thread, now, false)).toEqual({
    modelSelection: selection("claudeAu"),
    accountRouting: { mode: "pinned", poolId },
  });
});
