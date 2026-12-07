import * as Effect from "effect/Effect";

import { type ExternalContextEntry, renderExternalContextBlocks } from "./externalContext.ts";
import type { ProviderAdapterV2TurnInput } from "./ProviderAdapter.ts";

type AppContext = ProviderAdapterV2TurnInput["appContext"];
type AppContextEntry = NonNullable<AppContext>[number];

const MAX_THREADS = 512;

export const APP_CONTEXT_DELTA_HEADER =
  'Update to the index sent earlier in this conversation: apply these changes to it, the rest still stands. "+" lines are new or replace the line with the same link in their section; "-" lines are no longer listed.';

interface IndexLine {
  readonly heading: string;
  readonly line: string;
}

const indexLines = (text: string): ReadonlyArray<IndexLine> => {
  const lines: Array<IndexLine> = [];
  let heading = "";
  let listed = false;
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      // A blank line after a section's lines ends it: the index's closing count is in no section.
      if (listed) heading = "";
      continue;
    }
    if (line.startsWith("#")) {
      heading = line;
      listed = false;
    } else {
      lines.push({ heading, line });
      listed = true;
    }
  }
  return lines;
};

const lineId = ({ heading, line }: IndexLine) => `${heading}\n${line}`;

const linkId = ({ heading, line }: IndexLine) => {
  const link = /\]\(([^)\s]+)\)/.exec(line)?.[1];
  return link === undefined ? undefined : `${heading}\n${link}`;
};

const missingFrom = (lines: ReadonlyArray<IndexLine>, other: ReadonlyArray<IndexLine>) => {
  const counts = new Map<string, number>();
  for (const line of other) counts.set(lineId(line), (counts.get(lineId(line)) ?? 0) + 1);
  return lines.filter((line) => {
    const count = counts.get(lineId(line)) ?? 0;
    if (count > 0) counts.set(lineId(line), count - 1);
    return count === 0;
  });
};

/** The lines that changed, each section's under its heading; empty when only order or blank lines did. */
const lineDelta = (previous: string, next: string): string => {
  const before = indexLines(previous);
  const after = indexLines(next);
  const added = missingFrom(after, before);
  const replaced = new Set(added.map(linkId));
  const removed = missingFrom(before, after).filter((line) => {
    const link = linkId(line);
    return link === undefined || !replaced.has(link);
  });
  if (added.length === 0 && removed.length === 0) return "";
  // Lines above any heading first, so none reads as part of a section.
  const sections = new Map<string, Array<string>>([["", []]]);
  for (const [sign, lines] of [
    ["-", removed],
    ["+", added],
  ] as const) {
    for (const { heading, line } of lines) {
      const section = sections.get(heading) ?? [];
      section.push(`${sign}${line}`);
      sections.set(heading, section);
    }
  }
  return [
    APP_CONTEXT_DELTA_HEADER,
    ...[...sections].flatMap(([heading, lines]) =>
      lines.length === 0 ? [] : heading === "" ? lines : [heading, ...lines],
    ),
  ].join("\n");
};

/**
 * The entry as a thread whose last copy of its key is `lastSent` should get it: nothing when it
 * holds this text, the changed lines when the entry opts in and they are at most half its size,
 * otherwise the whole text. Record `entry.text` as the thread's copy once the provider takes it.
 */
export const appContextToSend = (
  entry: AppContextEntry,
  lastSent: string | undefined,
): ExternalContextEntry | undefined => {
  if (lastSent === entry.text) return undefined;
  if (entry.lineDelta !== true || lastSent === undefined) return entry;
  const delta = lineDelta(lastSent, entry.text);
  if (delta === "") return undefined;
  return delta.length * 2 <= entry.text.length ? { ...entry, text: delta } : entry;
};

/**
 * App notes for providers that take no keyed context: each native thread gets a note's text once,
 * and again when it changes (only the changed lines for notes that opt in), at the start of its next
 * prompt. `commit` records the notes as seen once the provider accepted that prompt, and
 * `delivered` is the turn's `appContextDelivered` when that prompt carried any.
 */
export const makeAppContextPrefix = () => {
  const sent = new Map<string, Map<string, string>>();
  return {
    take: (
      nativeThreadId: string,
      appContext: AppContext,
      appContextDelivered?: ProviderAdapterV2TurnInput["appContextDelivered"],
    ) => {
      const seen = sent.get(nativeThreadId);
      const unsent = (appContext ?? []).flatMap((entry) => {
        const send = appContextToSend(entry, seen?.get(entry.key));
        return send === undefined ? [] : [{ entry, send }];
      });
      return {
        prefix:
          unsent.length === 0
            ? ""
            : `${renderExternalContextBlocks(unsent.map(({ send }) => send)).join("\n\n")}\n\n`,
        delivered:
          unsent.length === 0 || appContextDelivered === undefined
            ? Effect.void
            : appContextDelivered,
        commit: () => {
          if (unsent.length === 0) return;
          const next = new Map(seen);
          for (const { entry } of unsent) next.set(entry.key, entry.text);
          sent.delete(nativeThreadId);
          sent.set(nativeThreadId, next);
          if (sent.size > MAX_THREADS) {
            const oldest = sent.keys().next().value;
            if (oldest !== undefined) sent.delete(oldest);
          }
        },
      };
    },
    /** The native thread lost its history (a new session, a compaction): send every note again. */
    forget: (nativeThreadId: string) => void sent.delete(nativeThreadId),
  };
};
