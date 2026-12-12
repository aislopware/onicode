import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openThreadHandoffDialog, threadHandoffDialog } from "~/state/threadHandoff";
import { openThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "~/state/threadWorkspace";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

it("closes the handoff and workspace dialogs when the route leaves their thread", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };
  openThreadHandoffDialog(threadA);
  openThreadWorkspaceDialog(threadA, "project");

  retainThreadOverlaysForThread(scopedThreadKey(threadA));
  expect(appAtomRegistry.get(threadHandoffDialog.atom)?.threadRef).toEqual(threadA);
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toMatchObject({
    thread: threadA,
    mode: "project",
  });

  retainThreadOverlaysForThread(scopedThreadKey(threadB));
  expect(appAtomRegistry.get(threadHandoffDialog.atom)).toBeNull();
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  appAtomRegistry.reset();
});
