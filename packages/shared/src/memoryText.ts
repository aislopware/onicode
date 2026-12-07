/**
 * Characters a reader cannot see that still reach a model: C0/C1 controls (tab and line feed
 * stay), zero-width and joiner marks, bidi embeddings, overrides and isolates, the BOM, invisible
 * fillers, variation selectors and Unicode tag characters (which spell hidden ASCII).
 */
const INVISIBLE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￻\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;

/** `text` without invisible, bidi and tag characters; CRLF becomes LF. */
export const stripInvisible = (text: string): string =>
  text.replace(/\r\n?/g, "\n").replace(INVISIBLE, "");

interface SecretPattern {
  readonly label: string;
  readonly pattern: RegExp;
}

const SECRET_PATTERNS: ReadonlyArray<SecretPattern> = [
  { label: "a private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,})\b/ },
  { label: "a GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { label: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { label: "an Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { label: "an OpenAI key", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/ },
  { label: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "a Stripe key", pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
  { label: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  {
    label: "a JSON Web Token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  {
    label: "a credential in a URL",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{6,}@[^\s]+/i,
  },
  {
    label: "a password or key assignment",
    pattern:
      /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?(?=[^\s"'`]*[0-9])(?=[^\s"'`]*[A-Za-z])[^\s"'`<>]{12,}/i,
  },
];

/** What kind of secret `text` holds, for a refusal that says why; undefined when none. */
export const findSecret = (text: string): string | undefined =>
  SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.label;

/** A note name: lowercase words joined by `-`, as Claude names memory files. */
export const MEMORY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A file-safe note name from free text, or undefined when nothing usable remains. */
export const memoryNameFromText = (text: string): string | undefined => {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug.length > 0 ? slug : undefined;
};

/** One line of an index: no line breaks, collapsed spaces. */
export const singleLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Function words a question carries, which memory searches leave out; shorter words go anyway. */
export const STOP_WORDS: ReadonlySet<string> = new Set([
  "about",
  "all",
  "also",
  "and",
  "any",
  "are",
  "but",
  "can",
  "could",
  "did",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "into",
  "its",
  "not",
  "our",
  "should",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "use",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);
