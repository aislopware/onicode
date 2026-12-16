import { i18n, type DiffsMessageKey } from "@pierre/diffs";
import { getLocale, getMessages, msg, type Msg } from "gt-react";

// Pierre compiles a subset of ICU: `#` in plural branches and no arguments inside them.
export const DIFFS_MESSAGES = {
  unmodifiedLines: msg("{count, plural, one {# unmodified line} other {# unmodified lines}}"),
  unknownUnmodifiedLines: msg("More unchanged context may be available"),
  loadingUnchangedLines: msg("Loading lines…"),
  failedToLoadUnchangedLines: msg("Failed to load lines"),
  expandAll: msg("Expand all"),
  expandLine: msg("Show full line"),
  noNewlineAtEndOfFile: msg("No newline at end of file"),
  acceptCurrentChange: msg("Accept current change"),
  acceptIncomingChange: msg("Accept incoming change"),
  acceptBoth: msg("Accept both"),
  searchPlaceholder: msg({ context: "text search field placeholder" })`Search`,
  replacePlaceholder: msg({ context: "replacement text field placeholder" })`Replace`,
  searching: msg("Searching…"),
  searchResultCount: msg("{count, plural, one {# result} other {# results}}"),
  matchCase: msg("Match Case"),
  wholeWord: msg("Whole Word"),
  regularExpression: msg({ context: "regular expression search toggle" })`Regexp`,
  replaceMatch: msg({ context: "button that replaces one search match" })`Replace`,
  replaceAllMatches: msg("Replace All"),
  previousMatch: msg({ context: "previous search match" })`Previous`,
  nextMatch: msg({ context: "next search match" })`Next`,
  closeSearch: msg({ context: "closes the search panel" })`Close`,
  toggleReplace: msg("Toggle Replace"),
} satisfies Partial<Record<DiffsMessageKey, string | Msg>>;

/** Pierre keeps its strings in a module-level singleton, which every diff and code view reads. */
export async function applyDiffsMessages(): Promise<void> {
  const m = await getMessages();
  const locale = getLocale();
  const messages = Object.fromEntries(
    Object.entries(DIFFS_MESSAGES).map(([key, message]) => [key, m(message)]),
  );
  try {
    i18n.set({ locale, messages });
  } catch (cause) {
    // A translation Pierre cannot compile must not take the diff views down with it.
    console.error("Diff view translations rejected", cause);
    i18n.set({ locale });
  }
}
