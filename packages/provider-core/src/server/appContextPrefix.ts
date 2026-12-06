import type { ProviderAdapterV2TurnInput } from "./ProviderAdapter.ts";

type AppContext = ProviderAdapterV2TurnInput["appContext"];

const MAX_THREADS = 512;

const formatEntry = (entry: NonNullable<AppContext>[number]) => {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>\n${entry.text}\n</external_${entry.key}>`;
};

/** Every note, for providers that resend one instructions value whenever it changes. */
export const appContextBlock = (appContext: AppContext): string =>
  (appContext ?? []).map(formatEntry).join("\n\n");

/**
 * App notes for providers that take no keyed context: each native thread gets a note's text once,
 * and again when it changes, at the start of its next prompt. `commit` records the notes as seen
 * once the provider accepted that prompt.
 */
export const makeAppContextPrefix = () => {
  const sent = new Map<string, Map<string, string>>();
  return {
    take: (nativeThreadId: string, appContext: AppContext) => {
      const seen = sent.get(nativeThreadId);
      const unsent = (appContext ?? []).filter((entry) => seen?.get(entry.key) !== entry.text);
      return {
        prefix: unsent.length === 0 ? "" : `${unsent.map(formatEntry).join("\n\n")}\n\n`,
        commit: () => {
          if (unsent.length === 0) return;
          const next = new Map(seen);
          for (const entry of unsent) next.set(entry.key, entry.text);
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
