import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { turnModelSelection } from "./turnModelSelection";

const thread = { instanceId: ProviderInstanceId.make("claudeAu"), model: "opus" };
// What the composer works out from the thread also fills in the model's own defaults.
const shown = { ...thread, options: [{ id: "effort", value: "high" }] };

it("names a model only when the user picked one or the thread's own is gone", () => {
  const turn = (over: Partial<Parameters<typeof turnModelSelection>[0]> = {}) =>
    turnModelSelection({ started: true, draft: null, thread, shown, ...over });
  expect(turn()).toEqual({});
  expect(turn({ draft: { modelSelectionExplicit: true } })).toEqual({ modelSelection: shown });
  expect(turn({ started: false })).toEqual({ modelSelection: shown });
  const stored = { ...thread, options: [{ id: "effort", value: "ultra" }] };
  expect(turn({ thread: stored })).toEqual({ modelSelection: shown });
  const fallback = { ...shown, model: "sonnet" };
  expect(turn({ shown: fallback })).toEqual({ modelSelection: fallback });
  expect(turn({ shown: fallback, serverPicksAccount: true })).toEqual({});
  expect(turn({ thread: stored, serverPicksAccount: true })).toEqual({});
});
