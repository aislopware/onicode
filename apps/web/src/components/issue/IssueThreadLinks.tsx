import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@onicode/client-runtime/state/threads";
import { AuthOrchestrationOperateScope, findThreadIssueLink } from "@onicode/contracts";
import { issueLinkWorkspace } from "@onicode/client-runtime/issue-links";
import type {
  EnvironmentId,
  IssueDetail,
  IssueRef,
  ScopedThreadRef,
  ThreadId,
} from "@onicode/contracts";
import { Link2Icon, Link2OffIcon, MessageSquareIcon } from "~/icons";
import { useMessages, msg, T, useGT, plural, part } from "gt-react";
import { useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useQuietThreadShellSelector,
  useServerConfig,
} from "~/state/entities";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { ThreadLinkPicker } from "../ThreadLinkPicker";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * The threads an issue is linked to, and the control that links it to one more: the thread it is
 * shown beside, or one picked from the environment when it is shown on its own.
 */
export function IssueThreadLinks({
  environmentId,
  reference,
  issue,
  threadRef,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef & { readonly host: string };
  issue: Pick<IssueDetail, "url" | "displayKey" | "title">;
  threadRef: ScopedThreadRef | null;
}) {
  const m = useMessages();
  const gt = useGT();
  // Stored under the canonical URL's workspace, as the agent tools store it. After a rename the
  // reference may still name the old key, which an earlier link may be saved under.
  const workspace = issueLinkWorkspace(issue.url) ?? reference.workspace;
  const key = {
    tracker: reference.tracker,
    host: reference.host,
    scope: reference.scope,
    key: reference.key,
    ...(workspace === undefined ? {} : { workspace }),
  };
  const sameEnvThreadRef = threadRef?.environmentId === environmentId ? threadRef : null;
  const linkSnapshot = useQuietThreadShellSelector(sameEnvThreadRef, (shell) => {
    if (shell === null) return "missing";
    const found = findThreadIssueLink(shell.issues ?? [], key, reference.workspace);
    if (found === undefined) return "unlinked";
    return JSON.stringify(
      found.workspace === undefined ? [found.key] : [found.key, found.workspace],
    );
  });
  const threadExists = linkSnapshot !== "missing";
  const linkedParts = linkSnapshot.startsWith("[")
    ? (JSON.parse(linkSnapshot) as [string] | [string, string])
    : null;
  const hereLink =
    linkedParts === null
      ? undefined
      : {
          key: linkedParts[0],
          ...(linkedParts.length > 1 ? { workspace: linkedParts[1]! } : {}),
        };
  const linkedHere = hereLink !== undefined;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsThreads = useServerConfig(environmentId, (config) => config != null);
  const link = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  const unlink = useAtomCommand(threadEnvironment.unlinkIssue, { reportFailure: false });
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const relationsAtom = issueEnvironment.linkedThreads({
    environmentId,
    input: { ...key, url: issue.url },
  });
  const relations = useEnvironmentQuery(listsThreads ? relationsAtom : null);
  // Retain the last count while refresh temporarily clears query data.
  const [lastRelations, setLastRelations] = useState(relations.data);
  if (relations.data !== null && relations.data !== lastRelations) {
    setLastRelations(relations.data);
  }
  const [pending, setPending] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const changeLink = async (threadId: ThreadId, remove: boolean) => {
    if (pending) return;
    setPending(true);
    // The stored spelling and workspace: older servers match an unlink's key case-sensitively,
    // and a link saved before a workspace rename names its old key.
    const { workspace: _workspace, ...unqualified } = key;
    const unlinkKey =
      hereLink === undefined
        ? key
        : {
            ...unqualified,
            key: hereLink.key,
            ...(hereLink.workspace === undefined ? {} : { workspace: hereLink.workspace }),
          };
    const result = await (remove
      ? unlink({ environmentId, input: { threadId, ...unlinkKey } })
      : link({
          environmentId,
          input: {
            threadId,
            ...key,
            projectId: reference.projectId,
            url: issue.url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "manual",
          },
        }));
    setPending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: remove ? m(msg("Could not unlink the issue")) : m(msg("Could not link the issue")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The server refused it.")),
        ),
      });
      return;
    }
    if (listsThreads) appAtomRegistry.refresh(relationsAtom);
    setPickerOpen(false);
  };

  const linkedThreads = visibleLinkedThreads(
    (relations.data ?? lastRelations)?.threads ?? [],
    environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const linkedThreadsLabel =
    linkedThreads.length > 0
      ? gt`${plural({ count: linkedThreads.length }, { one: part`Linked from ${{ count: linkedThreads.length }} thread`, other: part`Linked from ${{ count: linkedThreads.length }} threads` })}`
      : gt`Linked threads`;
  // A first read that failed shows "?", which reads again: thread search does not index issue links.
  const relationsKnown = (relations.data ?? lastRelations) !== null;
  const readFailed = !relationsKnown && relations.error !== null;
  return (
    <>
      {readFailed ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Could not load linked threads. Click to try again.`}
              onClick={relations.refresh}
            >
              <MessageSquareIcon aria-hidden className="size-3.5" />
              <span aria-hidden>?</span>
            </Button>
          }
          label={gt`Could not load linked threads. Click to try again.`}
        />
      ) : linkedThreads.length > 0 ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="xs"
              variant="ghost"
              aria-label={linkedThreadsLabel}
              onClick={() =>
                openCommandPalette({
                  query: issue.url,
                  linkedThreads: { environmentId, threads: linkedThreads },
                })
              }
            >
              <MessageSquareIcon aria-hidden className="size-3.5" />
              <span aria-hidden>{linkedThreads.length}</span>
            </Button>
          }
          label={gt`${{ label: linkedThreadsLabel }}. Search in the command palette.`}
        />
      ) : null}
      {canOperate ? (
        <SharedTooltipTrigger
          render={
            <Button
              ref={triggerRef}
              size="icon-xs"
              variant="ghost"
              aria-label={linkedHere ? gt`Unlink from thread` : gt`Link to thread`}
              aria-pressed={!threadExists ? undefined : linkedHere}
              disabled={pending}
              onClick={() => {
                if (!threadExists || sameEnvThreadRef === null) setPickerOpen(true);
                else void changeLink(sameEnvThreadRef.threadId, linkedHere);
              }}
            />
          }
          label={
            linkedHere ? (
              <T>Unlink from this thread</T>
            ) : !threadExists ? (
              gt`Link to thread`
            ) : (
              <T>Link to this thread</T>
            )
          }
        >
          {linkedHere ? (
            <Link2OffIcon aria-hidden className="size-3.5" />
          ) : (
            <Link2Icon aria-hidden className="size-3.5" />
          )}
        </SharedTooltipTrigger>
      ) : null}
      {pickerOpen ? (
        <Dialog open onOpenChange={setPickerOpen}>
          <DialogPopup className="max-w-md" finalFocus={triggerRef} showCloseButton={false}>
            <DialogTitle className="sr-only">
              <T>Link issue to a thread</T>
            </DialogTitle>
            <ThreadLinkPicker
              environmentId={environmentId}
              pending={pending}
              isLinked={(candidate) =>
                findThreadIssueLink(candidate.issues ?? [], key, reference.workspace) !== undefined
              }
              onSelect={(threadId) => void changeLink(threadId, false)}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
