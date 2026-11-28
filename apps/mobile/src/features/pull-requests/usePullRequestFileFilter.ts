import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";
import type { ReviewParsedDiff } from "../review/reviewModel";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  filterPullRequestTestFiles,
  filterPullRequestViewedFiles,
  viewedFilePaths,
} from "./pullRequestFileFilters";
import type { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";

const PATH_SEPARATOR = "\0";

function usePullRequestFilePreferences() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  return { value: AsyncResult.isSuccess(preferences) ? preferences.value : null, save };
}

function hideTestFilesPreference({
  value,
  save,
}: ReturnType<typeof usePullRequestFilePreferences>) {
  const hideTestFiles = value?.pullRequestHideTestFiles === true;
  return {
    hideTestFiles,
    toggle: () => {
      void save({ pullRequestHideTestFiles: !hideTestFiles });
    },
    showAll: () => {
      void save({ pullRequestHideTestFiles: false });
    },
  };
}

export function useHideTestFilesPreference() {
  return hideTestFilesPreference(usePullRequestFilePreferences());
}

export function usePullRequestFileFilter(
  parsed: ReviewParsedDiff,
  viewed: ReturnType<typeof usePullRequestFilesViewed>,
  includePath?: string,
  keptPaths: readonly string[] = [],
  heldPath: string | null = null,
) {
  const preferences = usePullRequestFilePreferences();
  const savePreferences = preferences.save;
  const preference = hideTestFilesPreference(preferences);
  const { hideTestFiles } = preference;
  const { supported, isViewed, toggledHere } = viewed;
  const hideViewedFiles = supported && preferences.value?.pullRequestHideViewedFiles === true;
  const withoutTests = useMemo(
    () => filterPullRequestTestFiles(parsed, hideTestFiles, includePath),
    [parsed, hideTestFiles, includePath],
  );
  // Callers build the kept list each render; its key keeps the scan to real changes.
  const keptKey = keptPaths.join(PATH_SEPARATOR);
  const {
    viewed: viewedPaths,
    hidable,
    hidden,
  } = useMemo(() => {
    const kept = new Set(keptKey.split(PATH_SEPARATOR));
    return viewedFilePaths(
      withoutTests,
      (path) => supported && isViewed(path),
      // Files marked here stay until the screen closes, so marking one never pulls it out from
      // under you.
      (path) => path === includePath || kept.has(path) || toggledHere(path),
      heldPath,
    );
  }, [withoutTests, supported, isViewed, toggledHere, includePath, keptKey, heldPath]);
  const hiddenViewedPaths = hideViewedFiles ? hidden : [];
  // A string key keeps the same diff object while the hidden set holds, so native rows aren't rebuilt.
  const hiddenViewedKey = hiddenViewedPaths.join(PATH_SEPARATOR);
  const visible = useMemo(
    () =>
      hiddenViewedKey
        ? filterPullRequestViewedFiles(withoutTests, new Set(hiddenViewedKey.split(PATH_SEPARATOR)))
        : withoutTests,
    [withoutTests, hiddenViewedKey],
  );
  const hiddenCount =
    parsed.kind === "files" && withoutTests.kind === "files"
      ? parsed.fileCount - withoutTests.fileCount
      : 0;
  return {
    ...preference,
    parsed: visible,
    hiddenCount,
    hideViewedFiles,
    viewedCount: viewedPaths.length,
    hiddenViewedCount: hiddenViewedPaths.length,
    /** The viewed files Hide viewed files would hide if the reader moved off the held file. */
    hidableViewedPaths: hidable,
    /** The viewed files Hide viewed files hides when on, whether or not it is on now. */
    hiddenViewedPaths: hidden,
    canHideViewedFiles: supported && (viewedPaths.length > 0 || hideViewedFiles),
    toggleViewedFiles: () => {
      void savePreferences({ pullRequestHideViewedFiles: !hideViewedFiles });
    },
    showViewedFiles: () => {
      void savePreferences({ pullRequestHideViewedFiles: false });
    },
  };
}
