import { isTestChangedFile } from "@onicode/shared/changedFileKind";
import type { ReviewParsedDiff } from "../review/reviewModel";

function keepFiles(parsed: ReviewParsedDiff, keep: (path: string) => boolean): ReviewParsedDiff {
  if (parsed.kind !== "files") return parsed;
  const files = parsed.files.filter((file) => keep(file.path));
  if (files.length === parsed.files.length) return parsed;
  return {
    ...parsed,
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}

/** Whether Hide test files hides `path`: a guide's or link's target stays. */
export function hidesTestFile(path: string, includePath: string | undefined) {
  return path !== includePath && isTestChangedFile(path);
}

export function filterPullRequestTestFiles(
  parsed: ReviewParsedDiff,
  hideTestFiles: boolean,
  includePath?: string,
): ReviewParsedDiff {
  if (!hideTestFiles) return parsed;
  return keepFiles(parsed, (path) => !hidesTestFile(path, includePath));
}

/** Viewed files among `parsed`, and those the filter hides: every one not kept on screen. */
/**
 * The viewed files, those Hide viewed files may hide (`isKept` pins the rest), and those it hides
 * now. The file held on screen stays until the reader moves, so only it differs between the two.
 */
export function viewedFilePaths(
  parsed: ReviewParsedDiff,
  isViewed: (path: string) => boolean,
  isKept: (path: string) => boolean,
  heldPath: string | null = null,
) {
  const viewed =
    parsed.kind === "files" ? parsed.files.map((file) => file.path).filter(isViewed) : [];
  const hidable = viewed.filter((path) => !isKept(path));
  return { viewed, hidable, hidden: hidable.filter((path) => path !== heldPath) };
}

export function filterPullRequestViewedFiles(
  parsed: ReviewParsedDiff,
  hiddenPaths: ReadonlySet<string>,
): ReviewParsedDiff {
  return keepFiles(parsed, (path) => !hiddenPaths.has(path));
}

/**
 * The file a filter change holds the view on: the visible one if the filter keeps it, else the
 * nearest shown file after it, else before it. Null when the filter hides them all.
 */
export function fileKeptThroughFilter(
  paths: ReadonlyArray<string>,
  visiblePath: string,
  hides: (path: string) => boolean,
): string | null {
  const index = paths.indexOf(visiblePath);
  if (index === -1) return hides(visiblePath) ? null : visiblePath;
  for (let position = index; position < paths.length; position++)
    if (!hides(paths[position]!)) return paths[position]!;
  for (let position = index - 1; position >= 0; position--)
    if (!hides(paths[position]!)) return paths[position]!;
  return null;
}

export interface PullRequestFileFilterChoice {
  readonly hideTestFiles: boolean;
  readonly hideViewedFiles: boolean;
}

/**
 * Whether a file jump made under `made` still holds under `now`. A switched filter replaces the
 * native rows only when it changes which files show, so one that hides nothing keeps the scroll.
 */
export function fileJumpHoldsThroughFilters(
  made: PullRequestFileFilterChoice,
  now: PullRequestFileFilterChoice,
  files: {
    readonly loaded: ReadonlyArray<{ readonly path: string }>;
    readonly includePath: string | undefined;
    /** The viewed files Hide viewed files hides when on, `viewedFilePaths().hidden`. */
    readonly hiddenViewedPaths: ReadonlyArray<string>;
  },
): boolean {
  return (
    (made.hideTestFiles === now.hideTestFiles ||
      !files.loaded.some((file) => hidesTestFile(file.path, files.includePath))) &&
    (made.hideViewedFiles === now.hideViewedFiles || files.hiddenViewedPaths.length === 0)
  );
}

/** Patches to load around `index` (or from the top): the next three files the review will show. */
export function shownPatchIndices(
  files: ReadonlyArray<{ readonly path: string }>,
  hideTestFiles: boolean,
  index: number | null,
): ReadonlyArray<number> {
  const isShown = (file: { readonly path: string } | undefined) =>
    file !== undefined && !(hideTestFiles && isTestChangedFile(file.path));
  if (index !== null && !isShown(files[index])) return [index];
  const shown: number[] = [];
  for (let position = index ?? 0; position < files.length && shown.length < 3; position++) {
    if (isShown(files[position])) shown.push(position);
  }
  return shown;
}
