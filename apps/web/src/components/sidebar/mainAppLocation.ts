import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return (
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname === "/usage" ||
    pathname === "/usage/"
  );
}

export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") ||
    pathname === "/pull-requests" ||
    pathname === "/issues" ||
    pathname.startsWith("/remote-desktop/") ||
    pathname === "/workflows"
  );
}

let mainAppHref: string | null = null;
let appModalReturnHref: string | null = null;
let appModalReturnHistoryIndex: number | null = null;
let appModalReturnThreadTarget: ThreadRouteTarget | null = null;
let initialHistoryIndex = 0;
let mainAppLocationVersion = 0;
let appModalFocusSettled = false;
let appModalEntryKeys: string[] = [];
// Modal entries left as forward history when a modal closed on the document's first entry. Kept
// in session storage because going Back past that entry and Forward again reloads the document.
const DISMISSED_APP_MODAL_ENTRIES_KEY = "onicode:dismissed-app-modal-entries";

/** Changes each time a page other than Settings or Usage resolves. */
export const getMainAppLocationVersion = () => mainAppLocationVersion;

function readDismissedAppModalEntryKeys(): string[] {
  try {
    const keys: unknown = JSON.parse(
      sessionStorage.getItem(DISMISSED_APP_MODAL_ENTRIES_KEY) ?? "[]",
    );
    return Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function dismissAppModalEntries(keys: readonly string[]) {
  const dismissed = [...readDismissedAppModalEntryKeys(), ...keys].slice(-50);
  try {
    sessionStorage.setItem(DISMISSED_APP_MODAL_ENTRIES_KEY, JSON.stringify(dismissed));
  } catch {}
}

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = () => {
    const { pathname } = router.state.location;
    if (isAppModalPage(pathname)) {
      appModalFocusSettled = false;
      const key = router.state.location.state.__TSR_key;
      if (key) appModalEntryKeys.push(key);
      return;
    }
    mainAppLocationVersion++;
    appModalEntryKeys = [];
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnHref = href;
    // Only an entry that is exactly the return location can be stepped back to.
    appModalReturnHistoryIndex =
      href === router.state.location.href ? router.state.location.state.__TSR_index : null;
    appModalReturnThreadTarget = resolveThreadRouteTarget(
      router.state.matches.at(-1)?.params ?? {},
    );
    if (!isSidebarUtilityPage(pathname)) mainAppHref = href;
  };
  record();
  // Forward onto a dismissed modal returns to the page it closed to instead of reopening it.
  const unsubscribeLoad = router.subscribe("onBeforeLoad", ({ fromLocation, toLocation }) => {
    const key = toLocation.state.__TSR_key;
    if (fromLocation && key && readDismissedAppModalEntryKeys().includes(key)) {
      router.history.go(fromLocation.state.__TSR_index - toLocation.state.__TSR_index);
    }
  });
  const unsubscribeResolved = router.subscribe("onResolved", record);
  return () => {
    unsubscribeLoad();
    unsubscribeResolved();
  };
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  return appModalReturnThreadTarget;
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Set when Settings or Usage closes with focus already placed, by it or by the user; cleared on the next open. */
export const markAppModalFocusSettled = () => {
  appModalFocusSettled = true;
};
export const isAppModalFocusSettled = () => appModalFocusSettled;

/**
 * Leaves Settings or Usage for the page that opened it. False when a newer navigation already
 * left: `closedOn` is the history entry the close started on.
 */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return (closedOn?: string) => {
    // The modal closes after its exit animation. A navigation made meanwhile, even to the other
    // modal, has already left it and may still be loading; returning now would replace it.
    if (
      !isAppModalPage(router.history.location.pathname) ||
      (closedOn !== undefined && router.history.location.state.__TSR_key !== closedOn)
    )
      return false;
    const href = appModalReturnHref ?? mainAppHref ?? "/";
    const returnIndex = appModalReturnHistoryIndex ?? Number.NaN;
    const steps = router.state.location.state.__TSR_index - returnIndex;
    // Written as a negated comparison so a missing (NaN) history index also falls back to
    // client navigation.
    if (!(returnIndex >= initialHistoryIndex && steps > 0)) {
      void navigate({ href, replace: true });
      return true;
    }
    // Stepping back past this document's first entry reloads the page, so return to that entry
    // itself: the modal stays a forward stop rather than becoming a duplicate back stop.
    if (returnIndex === initialHistoryIndex) {
      dismissAppModalEntries(appModalEntryKeys);
      router.history.go(-steps);
      return true;
    }
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    const unsubscribe = router.history.subscribe(() => {
      unsubscribe();
      void navigate({ href });
    });
    router.history.go(-(steps + 1));
    return true;
  };
}
