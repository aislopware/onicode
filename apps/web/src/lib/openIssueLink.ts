import type {
  EnvironmentId,
  IssueRef,
  IssueTrackerConnectionList,
  IssueTrackerKind,
  ProjectId,
  ScopedThreadRef,
} from "@onicode/contracts";
import { resolveIssueLinkTarget } from "@onicode/client-runtime/issue-links";
import { useNavigate } from "@tanstack/react-router";
import type { MouseEvent } from "react";

import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import { issuePanelReference } from "../components/issue/useIssueIntentPrefetch";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  type IssueSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShell } from "../state/entities";
import { environmentPresentations } from "../state/presentation";

/** What an issue tab reads, keeping the workspace its link named. */
export function issueSurfaceRef(surface: IssueSurface): IssueRef {
  return issuePanelReference({
    projectId: surface.projectId as ProjectId,
    tracker: surface.tracker as IssueTrackerKind,
    host: surface.host,
    scope: surface.scope,
    key: surface.key,
    url: surface.url,
  });
}

/**
 * Opens an issue link beside the thread, and says whether it did. Anything else — a host no
 * project here is on, a link that merely looks like one — is left alone for the caller to handle
 * as the ordinary link it is. Mirrors `useOpenChangeRequestLink`: a reader following a link the
 * agent wrote is reading the thread, and should still be reading it afterwards.
 */
export function useOpenIssueLink(
  threadRef?: ScopedThreadRef,
  panelRef?: ScopedThreadRef,
): (
  event: Pick<
    MouseEvent<HTMLElement>,
    "preventDefault" | "stopPropagation" | "metaKey" | "ctrlKey"
  > &
    Partial<Pick<MouseEvent<HTMLElement>, "shiftKey" | "altKey">>,
  targetUrl: string,
  targetEnvironmentId?: EnvironmentId,
  trackers?: IssueTrackerConnectionList,
) => boolean {
  const navigate = useNavigate();
  return (event, targetUrl, targetEnvironmentId, trackers) => {
    // Shift and Alt keep their browser meaning (new window, download), as on commit links.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    const resolvedPanelRef = panelRef ?? threadRef;
    // A list page's panel ref is a placeholder, not an environment; the link names its own.
    const environmentId = threadRef?.environmentId ?? targetEnvironmentId;
    if (resolvedPanelRef === undefined || environmentId === undefined) return false;
    // Read at click time: every message renders this hook, and both change with any environment.
    const configs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
    if (configs.get(environmentId)?.environment.capabilities.issues !== true) return false;
    const target = resolveIssueLinkTarget({
      url: targetUrl,
      projects: readProjects().filter((project) => project.environmentId === environmentId),
      preferredProjectId: threadRef ? readThreadShell(threadRef)?.projectId : undefined,
      trackers,
    });
    if (target === null || target.namesPlace) return false;
    event.preventDefault();
    event.stopPropagation();
    const surface = {
      projectId: target.ref.projectId,
      tracker: target.ref.tracker,
      ...(target.ref.host === undefined ? {} : { host: target.ref.host }),
      scope: target.ref.scope,
      key: target.ref.key,
      url: targetUrl,
    };
    // A list page's panel is the Issues page's: the pull request list's own panel shows pull
    // requests only. Opening the tab here, not only through the URL, also brings back one that
    // is already open.
    if (resolvedPanelRef === PULL_REQUESTS_PANEL_REF || resolvedPanelRef === ISSUES_PANEL_REF) {
      useRightPanelStore.getState().openIssue(ISSUES_PANEL_REF, { ...surface, environmentId });
      const selection = {
        selectedEnvironmentId: environmentId,
        selectedProjectId: target.ref.projectId,
        ...(target.ref.host === undefined ? {} : { selectedHost: target.ref.host }),
        tracker: target.ref.tracker,
        scope: target.ref.scope,
        key: target.ref.key,
        selectedIssueUrl: targetUrl,
      };
      // Already on the Issues page, the list keeps the filters it is showing.
      if (window.location.pathname === "/issues") {
        void navigate({
          from: "/issues",
          to: "/issues",
          search: (previous) => ({ ...previous, ...selection }),
        });
      } else {
        void navigate({ to: "/issues", search: { ...readIssueListPreferences(), ...selection } });
      }
      return true;
    }
    useRightPanelStore.getState().openIssue(resolvedPanelRef, {
      ...(resolvedPanelRef.environmentId === environmentId ? {} : { environmentId }),
      ...surface,
    });
    return true;
  };
}
