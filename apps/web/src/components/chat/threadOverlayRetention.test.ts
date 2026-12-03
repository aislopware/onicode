import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openThreadHandoffDialog, threadHandoffDialogThreadAtom } from "~/state/threadHandoff";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

it("closes the handoff dialog when the route leaves its thread", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };
  openThreadHandoffDialog(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadA));
  expect(appAtomRegistry.get(threadHandoffDialogThreadAtom)).toEqual(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadB));
  expect(appAtomRegistry.get(threadHandoffDialogThreadAtom)).toBeNull();
  appAtomRegistry.reset();
});
