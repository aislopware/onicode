import * as Effect from "effect/Effect";

import type * as Alerts from "../browser/alerts.ts";
import type { Page } from "../page/model.ts";

/** Drains one-shot degradation advisories from `Alerts` and ambient notices from the page. */
export const drainNotices = Effect.fn("Tools.drainNotices")(function* (
  page: Page,
  alerts: Alerts.Alerts["Service"],
): Effect.fn.Return<ReadonlyArray<string>> {
  const alertNotes = yield* alerts.pendingNotes;
  const pageNotices = page.state.drainNotices();
  const out: Array<string> = [];
  const seen = new Set<string>();

  for (const note of alertNotes) {
    if (note.length > 0 && !seen.has(note)) {
      seen.add(note);
      out.push(note);
    }
  }
  for (const notice of pageNotices) {
    const text = notice.text.trim();
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
});

const formatNoticeLine = (note: string): string =>
  note.startsWith("⚠") || note.startsWith("note:") || note.startsWith("warning:")
    ? note
    : `⚠ ${note}`;

export const appendTextNotices = (text: string, notices: ReadonlyArray<string>): string => {
  if (notices.length === 0) return text;
  const formatted = notices.map(formatNoticeLine).join("\n");
  return text.length === 0 ? formatted : `${text}\n${formatted}`;
};
