import { renderExternalContext, renderExternalContextBlocks } from "./externalContext.ts";
import type { ProviderAdapterV2TurnInput } from "./ProviderAdapter.ts";

type AppContext = ProviderAdapterV2TurnInput["appContext"];

const MAX_THREADS = 512;

/** cyrb53: a stable 53-bit hash, enough for a nonce that only has to change with the text. */
const contentHash = (text: string) => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

/**
 * Every note, for providers that resend one instructions value whenever it changes. The nonce
 * comes from the notes themselves, so unchanged notes render the same and are not resent; the
 * escaping, not the nonce, is what keeps a note from closing its fence.
 */
export const appContextBlock = (appContext: AppContext): string => {
  const entries = appContext ?? [];
  if (entries.length === 0) return "";
  const nonce = contentHash(JSON.stringify(entries.map(({ key, text }) => [key, text])));
  return entries.map((entry) => renderExternalContext(entry, nonce)).join("\n\n");
};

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
        prefix:
          unsent.length === 0 ? "" : `${renderExternalContextBlocks(unsent).join("\n\n")}\n\n`,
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
