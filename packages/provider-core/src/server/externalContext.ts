/**
 * Text an app or a tool wrote, such as an MCP App's model context, reaches the model fenced as
 * `<external_KEY …>…</external_KEY …>` user input. Its author must not be able to close the fence
 * or open another one, so the text is escaped and each message's fences carry a fresh nonce.
 */
export interface ExternalContextEntry {
  readonly key: string;
  readonly text: string;
  /** ISO time the note was last set, so a resent note reads as earlier state, not news. */
  readonly updatedAt?: string;
}

const escapeMarkup = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The text as it may sit inside a fence: no `<` survives, so no tag can close or open one. */
export const escapeExternalContextText = escapeMarkup;

const escapeAttribute = (value: string) => escapeMarkup(value).replaceAll('"', "&quot;");

const fenceKey = (key: string) => key.replace(/[^\w.-]/g, "_");

/** A fresh fence nonce; one per message, shared by the message's fences. */
const externalContextNonce = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");

/**
 * One fenced entry. Pass no nonce only where the provider wraps the same entries itself without
 * one (Codex's `additionalContext`), so a re-sent copy reads exactly like the provider's own.
 */
export const renderExternalContext = (
  entry: ExternalContextEntry,
  nonce: string | undefined,
): string => {
  const tag = `external_${fenceKey(entry.key)}`;
  const id = nonce === undefined ? "" : ` nonce="${escapeAttribute(nonce)}"`;
  const updatedAt =
    entry.updatedAt === undefined ? "" : ` updated_at="${escapeAttribute(entry.updatedAt)}"`;
  return `<${tag}${id}${updatedAt}>${escapeMarkup(entry.text)}</${tag}${id}>`;
};

/** A message's entries, each fenced, under one fresh nonce. */
export const renderExternalContextBlocks = (
  entries: ReadonlyArray<ExternalContextEntry>,
): ReadonlyArray<string> => {
  if (entries.length === 0) return [];
  const nonce = externalContextNonce();
  return entries.map((entry) => renderExternalContext(entry, nonce));
};
