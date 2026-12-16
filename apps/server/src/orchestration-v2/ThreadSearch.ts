import {
  IsoDateTime,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  ThreadLinkedPullRequest,
  ThreadIssueLink,
  ThreadPullRequestLink,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import {
  EXACT_PHRASE_GAP,
  PHRASE_WORD_ACCENTS,
  messageSearchTokens,
  foldSearchQuery,
  rankMessageMatches,
  rankSearchItems,
  messageMatcher,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@onicode/shared/paletteSearch";
import { STOP_WORDS } from "@onicode/shared/memoryText";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import { threadSearchPullRequests } from "@onicode/shared/threadPullRequests";
import {
  hiddenThreadCondition,
  unaccentedMessageSearchText,
  indexedMessageCondition,
  nonPlaceholderMessageCondition,
  plainSearchText,
  searchableThreadCondition,
} from "./messageSearchIndex.ts";
import { loadOlderSettledThreadsPage } from "./ShellStream.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

// When the user last wrote in the thread aliased `threads`, as the clients
// rank recency; agent notices and scheduled task prompts in the user role do not count.
const latestUserMessageAt = (sql: SqlClient.SqlClient) => sql`(
  SELECT messages.updated_at
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
    AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
  ORDER BY messages.updated_at DESC, messages.message_id DESC
  LIMIT 1
)`;

const hasAnyUserRoleMessage = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
)`;

export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

// Token lists bind as JSON arrays, so any number of them is one parameter.
const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));
const SearchRequest = Schema.Struct({
  /** The FTS5 query, or null to scan messages instead. */
  match: Schema.NullOr(Schema.String),
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        token: Schema.String,
        accentInsensitive: Schema.String,
        needsGlob: Schema.Boolean,
      }),
    ),
  ),
  /** For each short word outside ASCII and folded Latin letters, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** How many of the newest hits to read. */
  hitLimit: Schema.Number,
  projectIds: Schema.NullOr(TokenList),
  /** Threads the caller already lists, left out before the hit limit. */
  excludedThreadIds: TokenList,
});
const SearchRow = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  hasSearchText: Schema.Number,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

const ThreadOpensRow = Schema.Struct({
  threadId: ThreadId,
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
  createdBy: Schema.NullOr(Schema.String),
  settledOverride: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
});
const decodeThreadOpens = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadOpens),
);

const SNIPPET_LENGTH = 240;
// The newest hits read per query. A common word stops here instead of reading
// every message, so time stays flat as history grows.
const MESSAGE_HIT_LIMIT = 2000;
// How many of the newest index hits the filters may pass over to fill that
// limit: a rare short word or hidden threads would otherwise read every hit.
const MESSAGE_CANDIDATE_LIMIT = 10_000;
// Without the index, how many of the newest messages a search scans.
const MESSAGE_SCAN_LIMIT = 20_000;
const NON_ASCII = /[\u0080-\uffff]/;

/** SQLite's lower() folds ASCII only, so a short word is checked as each spelling it can match. */
function shortTokenSpellings(token: string): ReadonlyArray<string> {
  const chars = Array.from(token);
  const forms = (char: string, index: number) => {
    // messageMatcher folds ς into σ. ς only ends a word, and a short word must start
    // one, so only a last letter after the first gains ς; elsewhere it matches mid-word.
    if (char === "σ" || char === "ς") {
      return index > 0 && index === chars.length - 1 ? ["σ", "ς", "Σ"] : [char, "Σ"];
    }
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
    // A plain letter also matches its accented forms, as Turkish "İ" for "i".
    const accented = /^[a-z]$/.test(char) ? (accentedForms.get(char) ?? []) : [];
    return [char, char.toUpperCase(), plain, plain.toUpperCase(), ...accented];
  };
  const spellings = chars.reduce<ReadonlyArray<string>>(
    (prefixes, char, index) =>
      prefixes.flatMap((prefix) => forms(char, index).map((form) => prefix + form)),
    [""],
  );
  // Lowercasing "İ" splits it into "i\u0307", so include NFC forms to match precomposed "İ".
  return [...new Set(spellings.flatMap((spelling) => [spelling, spelling.normalize("NFC")]))];
}

// Latin-1 Supplement and Extended-A/B/Additional letters that fold to ASCII,
// including Romanian and Vietnamese letters SQLite's lower() leaves alone.
const accentedForms = Map.groupBy(
  [
    ...Array.from({ length: 0x250 - 0xc0 }, (_, offset) => String.fromCharCode(0xc0 + offset)),
    ...Array.from({ length: 0x1f00 - 0x1e00 }, (_, offset) => String.fromCharCode(0x1e00 + offset)),
  ].filter((char) => /^[a-z]$/.test(foldSearchQuery(char))),
  (char) => foldSearchQuery(char),
);
const ACCENTED_LATIN = new Set([...accentedForms.values()].flat());
const isLatinSubstringToken = (token: string) =>
  Array.from(token).every((char) => !NON_ASCII.test(char) || ACCENTED_LATIN.has(char));
// For ASCII tokens, only text that may hold an accented letter (by UTF-8
// lead byte) needs the GLOB: lower() already folds ASCII case.
const MESSAGE_HOLDS_ACCENTED_LATIN = [
  ...new Set(Array.from(ACCENTED_LATIN, (char) => Buffer.from(char).toString("hex", 0, 1))),
]
  .map((lead) => `instr(CAST(message.text AS BLOB), x'${lead}') > 0`)
  .join(" OR ");

/** A GLOB pattern for `token` anywhere, in any case and with or without Latin accents. */
function accentInsensitiveGlob(token: string): string {
  const pattern = Array.from(token, (char) => {
    const letter = foldSearchQuery(char);
    if (/^[a-z]$/.test(letter)) {
      return `[${letter}${letter.toUpperCase()}${accentedForms.get(letter)?.join("") ?? ""}]`;
    }
    if (char === "σ" || char === "ς") return "[σςΣ]";
    const upper = char.toUpperCase();
    if (upper !== char && upper.length === char.length) return `[${char}${upper}]`;
    return /[*?[]/.test(char) ? `[${char}]` : char;
  });
  return `*${pattern.join("")}*`;
}

/**
 * The SQL inputs for a message search, or null when the query has no token
 * long enough to search. Tokens of three or more characters go to the
 * trigram index as quoted phrases; shorter ones, and every token when the
 * index cannot serve the query, are checked as substrings of the hits.
 */
function buildMessageSearch(
  query: string,
  hasIndex: boolean,
): Omit<typeof SearchRequest.Type, "projectIds" | "excludedThreadIds"> | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  // Two-character CJK words are too short for trigrams.
  const indexed = hasIndex && long.every((token) => Array.from(token).length >= 3);
  const narrowing = short.filter(isLatinSubstringToken);
  const phrases = long.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
  // An exact query's words sit together, so the index reads only hits that hold them that
  // close. The distance covers the widest phrase the matcher accepts, so it never drops a match.
  const near =
    exact && long.length > 1
      ? words.join(" ").length + (words.length - 1) * (EXACT_PHRASE_GAP + PHRASE_WORD_ACCENTS)
      : null;
  return {
    match: !indexed ? null : near === null ? phrases : `NEAR(${phrases}, ${near})`,
    // The matcher drops most hits that hold a phrase's words but not together, so a
    // phrase reads every candidate: the newest ones would otherwise hide an older match.
    hitLimit: exact && words.length > 1 ? MESSAGE_CANDIDATE_LIMIT : MESSAGE_HIT_LIMIT,
    substrings: (indexed ? narrowing : [...long, ...narrowing]).map((token) => ({
      token,
      accentInsensitive: accentInsensitiveGlob(token),
      needsGlob: Array.from(token).some(
        (char) => ACCENTED_LATIN.has(char) || (NON_ASCII.test(char) && char.toUpperCase() !== char),
      ),
    })),
    shortSpellings: short.filter((token) => !isLatinSubstringToken(token)).map(shortTokenSpellings),
  };
}

// Result rows show one line, so the match must sit near the start to be seen.
const SNIPPET_LEAD = 24;
const SNIPPET_MARKS = /`+|\*\*|\n[^\S\n]*\n/g;

/**
 * `text` from `start` to `end` without the bold and code marks a thread hides. Stars that are
 * not a bold pair stay: inside a code span, with a space on the wrong side, or unpaired.
 * Marks pair over the whole paragraphs around the range, because the excerpt can hold only
 * one end of a span.
 */
function sliceWithoutMarks(text: string, start: number, end: number): string {
  // A missed blank line only widens the context; the scan below finds every paragraph break.
  const from = Math.max(0, text.lastIndexOf("\n\n", start), text.lastIndexOf("\n\r\n", start));
  const breaks = [text.indexOf("\n\n", end - 1), text.indexOf("\n\r\n", end - 1)];
  const to = Math.max(end, Math.min(text.length, ...breaks.filter((index) => index !== -1)));
  const context = text.slice(from, to);
  const marks = Array.from(context.matchAll(SNIPPET_MARKS), (found) => ({
    at: found.index,
    mark: found[0],
  }));
  const codeClosers = new Map<number, number>();
  const laterRuns = new Map<string, number>();
  for (let index = marks.length - 1; index >= 0; index--) {
    const mark = marks[index]!.mark;
    if (mark.startsWith("\n")) {
      laterRuns.clear();
    } else if (mark.startsWith("`")) {
      const closer = laterRuns.get(mark);
      if (closer !== undefined) codeClosers.set(index, closer);
      laterRuns.set(mark, index);
    }
  }
  const hidden = new Set<number>();
  let opener: number | undefined;
  for (let index = 0; index < marks.length; index++) {
    const { at, mark } = marks[index]!;
    if (mark.startsWith("\n")) {
      opener = undefined;
    } else if (mark.startsWith("`")) {
      hidden.add(index);
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.add(closer);
        index = closer;
      }
    } else if (opener !== undefined && /\S/.test(context[at - 1] ?? " ")) {
      hidden.add(opener).add(index);
      opener = undefined;
    } else if (/\S/.test(context[at + 2] ?? " ")) {
      opener = index;
    }
  }
  const last = end - from;
  let cursor = start - from;
  let shown = "";
  for (const index of Array.from(hidden).sort((a, b) => a - b)) {
    const { at, mark } = marks[index]!;
    if (at >= last) break;
    if (at + mark.length <= cursor) continue;
    shown += context.slice(cursor, Math.max(cursor, at));
    cursor = at + mark.length;
  }
  return shown + context.slice(cursor, last);
}

/**
 * Up to 240 characters starting a few words before the match at `matchStart`,
 * whitespace collapsed, with ellipses where the text was cut. The client finds
 * the highlights again in the result.
 */
export function buildSearchSnippet(text: string, matchStart: number): string {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  // Cut between characters: not inside a surrogate pair, flag or ZWJ emoji, nor before a mark.
  const after = graphemeCeil(text, start);
  if (after <= matchStart) {
    start = after;
  } else {
    const before = graphemeFloor(text, start);
    if (matchStart - before <= SNIPPET_LEAD) start = before;
  }
  // Collapsing whitespace shortens the text, so read more of it.
  const rawEnd = graphemeCeil(text, start + SNIPPET_LENGTH * 2);
  const shown = sliceWithoutMarks(text, start, rawEnd).replace(/\s+/g, " ").trim();
  const end = graphemeFloor(shown, SNIPPET_LENGTH - 2);
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}

/** `messages` holds every token, folded as the index folds it; both search halves filter with it. */
const holdsEveryToken = (
  sql: SqlClient.SqlClient,
  substrings: (typeof SearchRequest.Encoded)["substrings"],
  shortSpellings: (typeof SearchRequest.Encoded)["shortSpellings"],
) => sql`
  -- SQLite normalizes each message once per filter, even when json_each has no rows.
  ${
    substrings === "[]"
      ? sql``
      : sql`
        AND NOT EXISTS (
          -- The text read once, not once per check.
          SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
            json_each(${substrings}) AS substring
          WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
            AND NOT (
              (json_extract(substring.value, '$.needsGlob') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
              AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
            )
        )
      `
  }
  ${
    shortSpellings === "[]"
      ? sql``
      : sql`
        AND NOT EXISTS (
          SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
            json_each(${shortSpellings}) AS token
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(token.value) AS spelling
            WHERE instr(message.text, spelling.value) > 0
          )
        )
      `
  }
`;

/** `messages` shows in its thread where find or a jump can reach it. */
const shownInThreadCondition = (sql: SqlClient.SqlClient) => sql`
      -- Answers to an agent's question show inside its question card, where
      -- neither find nor a jump can reach them.
      messages.message_id NOT LIKE 'async-answer:%'
      -- Nor can they reach a rolled-back turn, or a message of a stopped turn
      -- that no shown item carries, such as a queued prompt that never ran.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = messages.run_id
          AND (
            runs.status = 'rolled_back'
            OR (
              runs.status = 'cancelled'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items AS items
                  INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
                -- Seeks the turn items' message ordinal index rather than reading every item of
                -- the run; + drops the column's affinity, which would stop the seek.
                WHERE items.thread_id = messages.thread_id
                  AND items.type IN ('user_message', 'assistant_message')
                  AND json_valid(items.payload_json)
                  AND json_extract(items.payload_json, '$.messageId') = +messages.message_id
                  AND items.run_id = runs.run_id
                  AND (
                    json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
                    OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
                  )
              )
            )
          )
      )
`;

// Settled predicates repeat the active shell index expressions so SQLite filters on the index
// before it reads and parses payload_json.
export const olderSettledTitleCandidatesQuery = (
  sql: SqlClient.SqlClient,
  { before, projectIds }: { readonly before: string; readonly projectIds: string | null },
) => sql`
  SELECT
    threads.thread_id AS id,
    json_extract(threads.payload_json, '$.title') AS title,
    json_extract(threads.payload_json, '$.branch') AS branch,
    json_extract(threads.payload_json, '$.pullRequests') AS "pullRequests",
    json_extract(threads.payload_json, '$.linkedPullRequest') AS "linkedPullRequest",
    json_extract(threads.payload_json, '$.branchPullRequest') AS "branchPullRequest",
    json_extract(threads.payload_json, '$.issues') AS issues,
    json_extract(threads.payload_json, '$.opens') AS opens,
    json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
    json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
    json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt",
    projects.title AS "projectTitle"
  FROM orchestration_v2_projection_threads AS threads
  INNER JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  WHERE (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
    AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
    AND ${searchableThreadCondition(sql, "threads")}
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
`;

// Filter subagents, side chats and workflow steps before the hit limit; JS checks word starts.
// Both paths narrow Latin tokens with Latin-1 and Extended-A/B/Additional accent variants.
// Without FTS5 trigrams, or for two-character CJK words, scan the same eligible messages;
// accented queries and non-Latin case can still miss: "fermée"/"fermee", "ОШИБКА"/"ошибка".
export const messageHitsQuery = (
  sql: SqlClient.SqlClient,
  {
    match,
    substrings,
    shortSpellings,
    hitLimit,
    projectIds,
    excludedThreadIds,
  }: typeof SearchRequest.Encoded,
) => sql`
    WITH eligible AS MATERIALIZED (
      SELECT threads.thread_id, threads.project_id
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
        AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
    )${
      match === null
        ? sql`
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_projection_messages AS messages
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${indexedMessageCondition(sql)}
            -- A scan reads every message it passes, so it stops at the newest ones.
            AND messages.rowid > (
              SELECT coalesce(max(rowid), 0) FROM orchestration_v2_projection_messages
            ) - ${MESSAGE_SCAN_LIMIT}
        `
        : sql`,
          fts_hits AS (
            SELECT orchestration_v2_message_search.rowid AS rowid
            FROM orchestration_v2_message_search
            WHERE orchestration_v2_message_search MATCH ${match}
            ORDER BY orchestration_v2_message_search.rowid DESC
            LIMIT ${MESSAGE_CANDIDATE_LIMIT}
          )
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
            messages.created_at AS "messageCreatedAt"
          FROM fts_hits
          CROSS JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = fts_hits.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${nonPlaceholderMessageCondition(sql)}
        `
    }
      AND ${shownInThreadCondition(sql)}
      ${holdsEveryToken(sql, substrings, shortSpellings)}
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY ${match === null ? sql`messages.rowid` : sql`fts_hits.rowid`} DESC
    LIMIT ${hitLimit}
  `;

const TitleCandidateRow = Schema.Struct({
  thread: Schema.fromJsonString(OrchestrationV2AppThreadJson),
  updatedAt: Schema.DateTimeUtcFromString,
  projectTitle: Schema.String,
});

const LatestUserMessageRow = Schema.Struct({
  threadId: ThreadId,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
});

export interface ThreadSearchHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | OrchestrationThreadSearchSource;
  readonly snippet?: string;
  readonly messageCreatedAt?: string | null;
}

export type ThreadRecallKind = "main" | "archived" | "auxiliary";

/** Transitive score multiplier for auxiliary (subagent, delegated, side-chat, workflow) threads. */
const AUXILIARY_RECALL_SCORE_FACTOR = 0.85;

/** A past thread that mentions what memory recall was asked for. */
export interface ThreadRecallHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: OrchestrationThreadSearchSource;
  readonly snippet: string;
  readonly messageCreatedAt: string | null;
  /** Archived, or a subagent, delegated, side-chat or workflow-step thread. */
  readonly hidden: boolean;
  /** Classification used for recall ranking (`auxiliary` scaled by 0.85; `archived` unscaled). */
  readonly kind?: ThreadRecallKind | undefined;
}

/** What recall reads per query, so a mirror of it can apply the same bounds. */
export const RECALL_LIMITS = {
  /** Word frequencies are counted over the newest this many messages. */
  frequencyWindow: 20_000,
  /** Words are fetched heaviest first until this many of them returned messages. */
  fetchedWords: 8,
  /** Longer queries keep their longest this many words. */
  queryWords: 16,
  /** The newest matching messages of visible threads read per fetched word. */
  messagesPerWord: 500,
  /** Hidden threads are scanned unindexed: the newest this many archived and as many other, by last update… */
  hiddenThreads: 300,
  /** …and the newest this many messages of each… */
  hiddenMessagesPerThread: 50,
  /** …of which a quoted query keeps the newest this many holding its words; one may hold them apart. */
  exactMessagesPerThread: 3,
} as const;

// Models write questions: "staging?" and "`DATABASE_URL`," mean the bare word.
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu;

const FOLDABLE = /^[a-z]{4,}$/;
const VOWEL = /^[aeiou]$/;

/**
 * A lowercase Latin word without its inflection, always a prefix of it: "retries", "retried" and
 * "retry" read "retr", "webhooks" reads "webhook", "running" reads "run". Other words stay whole.
 */
const recallStem = (word: string): string => {
  if (!FOLDABLE.test(word)) return word;
  // "string" keeps its "ing": a stem needs a vowel.
  const cut = (stem: string) => (stem.length >= 3 && /[aeiouy]/.test(stem) ? stem : undefined);
  if (/(?:ies|ied)$/.test(word)) return cut(word.slice(0, -3)) ?? word;
  if (/[^aeiou]ying$/.test(word)) return cut(word.slice(0, -4)) ?? word;
  for (const ending of ["ing", "ed"]) {
    const stem = word.endsWith(ending) ? cut(word.slice(0, -ending.length)) : undefined;
    if (stem === undefined) continue;
    const last = stem.at(-1)!;
    return stem.length >= 4 && last === stem.at(-2) && !VOWEL.test(last) ? stem.slice(0, -1) : stem;
  }
  let stem = word;
  if (/[^siu]s$/.test(stem)) stem = cut(stem.slice(0, -1)) ?? stem;
  if (/(?:e|[^aeiou]y)$/.test(stem)) stem = cut(stem.slice(0, -1)) ?? stem;
  return stem;
};

/**
 * The words recall looks for: quoted, the query's own words together; else each word bare,
 * function words left out unless nothing else is left. Each word's term is what is fetched and
 * counted: its stem, which every inflection of it holds.
 */
export const recallWords = (query: string) => {
  const { long, words, exact } = messageSearchTokens(query);
  if (exact) {
    const unique = [...new Set(long)];
    return { exact, words: unique, terms: unique };
  }
  const bare = words.map((word) => word.replace(EDGE_PUNCTUATION, "")).join(" ");
  const searched = messageSearchTokens(bare).long;
  const meaningful = searched.filter((word) => !STOP_WORDS.has(word));
  // One word per stem: "retry retries" is one word asked twice.
  const byTerm = new Map<string, string>();
  for (const word of meaningful.length > 0 ? meaningful : searched) {
    const term = recallStem(word);
    if (!byTerm.has(term)) byTerm.set(term, word);
  }
  const kept = [...byTerm].map(([term, word]) => ({ term, word }));
  const chosen =
    kept.length <= RECALL_LIMITS.queryWords
      ? kept
      : kept
          .toSorted((left, right) => Array.from(right.word).length - Array.from(left.word).length)
          .slice(0, RECALL_LIMITS.queryWords);
  return {
    exact,
    words: chosen.map(({ word }) => word),
    terms: chosen.map(({ term }) => term),
  };
};

/**
 * Of `messages` sampled, how many hold each of `recallWords(query).terms`, in order, counted
 * without the asking thread's family, which holds the query's own words.
 */
export interface RecallFrequency {
  readonly messages: number;
  readonly holding: ReadonlyArray<number>;
}

// BM25's rarity: a word most messages hold weighs about nothing, a rare one the most.
const rarity = (messages: number, holding: number) => {
  const held = Math.min(holding, messages);
  return Math.log(1 + (messages - held + 0.5) / (held + 0.5));
};

/**
 * Each word's weight (all equal without frequencies), and the order words are fetched in:
 * heaviest first, then longest. Fetching goes on past words that return nothing.
 */
export const recallPlan = (query: string, frequency: RecallFrequency | null) => {
  const { exact, words, terms } = recallWords(query);
  const weights = terms.map((_, index) =>
    frequency === null ? 1 : rarity(frequency.messages, frequency.holding[index] ?? 0),
  );
  const order = words
    .map((_, index) => index)
    .toSorted(
      (left, right) =>
        weights[right]! - weights[left]! ||
        Array.from(words[right]!).length - Array.from(words[left]!).length,
    );
  return { exact, words, terms, weights, order };
};

// A stem followed by one of these ends an inflection of the word; a last consonant may double.
const INFLECTION = "(?:e|es|s|ed|ing|y|ies|ied|ying|er|ers|ion|ions)?";
// An inflection of the word ("retry" for "retries") weighs a bit less than the word itself.
const INFLECTED = 0.9;

/** `messageMatcher` for one word, which also takes a Latin word's inflections. */
const recallWordMatcher = (word: string) => {
  const whole = messageMatcher(word);
  if (!FOLDABLE.test(word)) return whole;
  const stem = recallStem(word);
  const last = stem.at(-1)!;
  const inflected = new RegExp(
    `(?<![\\p{L}\\p{N}])${stem}${VOWEL.test(last) ? "" : `${last}?`}${INFLECTION}(?![\\p{L}\\p{N}])`,
    "iu",
  );
  return (text: string) => {
    const found = whole(text);
    if (found !== null && found.quality >= INFLECTED) return found;
    const hit = inflected.exec(text);
    return hit === null ? found : { quality: INFLECTED, offset: hit.index };
  };
};

/** A message recall may return a thread for: its text as it reads, before links become text. */
export interface RecallCandidate {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: OrchestrationThreadSearchSource;
  readonly text: string;
  readonly messageCreatedAt: string | null;
  readonly hidden: boolean;
  readonly kind?: ThreadRecallKind | undefined;
}

const recallKindOf = (candidate: Pick<RecallCandidate, "hidden" | "kind">): ThreadRecallKind =>
  candidate.kind ?? (candidate.hidden ? "archived" : "main");

/**
 * Threads ranked by the weight of the words their messages and title hold, each at its best match,
 * then by their newest match. A thread holds two of the words, or one when candidates hold only
 * one: a word none holds (one only the asker used) asks nothing. The snippet is the heaviest
 * message's. A quoted query takes only messages that hold its words together.
 */
export const rankRecall = (input: {
  readonly query: string;
  readonly candidates: ReadonlyArray<RecallCandidate>;
  readonly frequency: RecallFrequency | null;
  readonly limit: number;
}): ReadonlyArray<ThreadRecallHit> => {
  const plan = recallPlan(input.query, input.frequency);
  if (plan.words.length === 0) return [];
  const exactMatch = plan.exact ? messageMatcher(input.query) : null;
  const matchers = plan.exact ? [] : plan.words.map(recallWordMatcher);
  type Found = {
    readonly candidate: RecallCandidate;
    readonly text: string;
    readonly weight: number;
    readonly offset: number;
  };
  const threads = new Map<ThreadId, { best: Found; newest: string; qualities: Array<number> }>();
  for (const candidate of input.candidates) {
    // A thread shows a link as its text, so messages are matched as they read. Webhook URL
    // tokens are withheld before matching, so a snippet cut inside the URL has none.
    const text = withoutWebhookUrlToken(plainSearchText(candidate.text));
    let qualities: ReadonlyArray<number>;
    let found: Found;
    if (exactMatch !== null) {
      const match = exactMatch(text);
      if (match === null) continue;
      qualities = plan.words.map(() => match.quality);
      found = { candidate, text, weight: match.quality, offset: match.offset };
    } else {
      const matches = matchers.map((matcher) => matcher(text));
      qualities = matches.map((match) => match?.quality ?? 0);
      let weight = 0;
      let heaviest = 0;
      let offset = 0;
      matches.forEach((match, index) => {
        if (match === null) return;
        const held = plan.weights[index]! * match.quality;
        weight += held;
        if (held > heaviest) {
          heaviest = held;
          offset = match.offset;
        }
      });
      if (weight === 0) continue;
      found = { candidate, text, weight, offset };
    }
    const createdAt = candidate.messageCreatedAt ?? "";
    const thread = threads.get(candidate.threadId);
    if (thread === undefined) {
      // A title often names the topic its messages never repeat.
      const titled =
        exactMatch !== null
          ? []
          : matchers.map((matcher) => matcher(candidate.title)?.quality ?? 0);
      threads.set(candidate.threadId, {
        best: found,
        newest: createdAt,
        qualities: qualities.map((quality, index) => Math.max(quality, titled[index] ?? 0)),
      });
      continue;
    }
    qualities.forEach((quality, index) => {
      thread.qualities[index] = Math.max(thread.qualities[index]!, quality);
    });
    if (createdAt > thread.newest) thread.newest = createdAt;
    if (
      found.weight > thread.best.weight ||
      (found.weight === thread.best.weight &&
        createdAt > (thread.best.candidate.messageCreatedAt ?? ""))
    ) {
      thread.best = found;
    }
  }
  const held = plan.words.filter((_, index) =>
    [...threads.values()].some((thread) => thread.qualities[index]! > 0),
  ).length;
  const needed = plan.exact ? 0 : Math.min(2, held);
  return [...threads.values()]
    .flatMap((thread) => {
      if (thread.qualities.filter((quality) => quality > 0).length < needed) return [];
      const rawScore = plan.exact
        ? thread.best.weight
        : thread.qualities.reduce((sum, quality, index) => sum + plan.weights[index]! * quality, 0);
      const kind = recallKindOf(thread.best.candidate);
      const score = kind === "auxiliary" ? rawScore * AUXILIARY_RECALL_SCORE_FACTOR : rawScore;
      return [{ thread, kind, score }];
    })
    .toSorted(
      (left, right) =>
        right.score - left.score || right.thread.newest.localeCompare(left.thread.newest),
    )
    .slice(0, input.limit)
    .map(({ thread: { best }, kind }) => ({
      threadId: best.candidate.threadId,
      projectId: best.candidate.projectId,
      title: best.candidate.title,
      source: best.candidate.source,
      snippet: buildSearchSnippet(best.text, best.offset),
      messageCreatedAt: best.candidate.messageCreatedAt,
      hidden: best.candidate.hidden,
      kind,
    }));
};

const HiddenRecallKind = Schema.Literals(["archived", "auxiliary"]);

const RecallRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  messageCreatedAt: Schema.NullOr(Schema.String),
  kind: HiddenRecallKind,
});

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    /** Message text matches, for clients that rank their own thread list. */
    readonly search: (
      input: OrchestrationSearchThreadsInput &
        Pick<OrchestrationV2SearchThreadsInput, "projectIds">,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    /**
     * Title, branch, pull request, and project matches ranked as the command
     * palette ranks them, then message matches for the remaining threads.
     */
    readonly searchThreads: (
      input: OrchestrationSearchThreadsInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<{ readonly matches: ReadonlyArray<ThreadSearchHit> }, ThreadSearchError>;
    /**
     * The settled threads before `before` that clients omitting older settled threads should
     * receive for a query: the best title, branch, pull request and project matches, ranked as
     * the palette ranks them, then the older ones among `messageThreadIds`, in their order.
     */
    readonly searchOlderSettled: (input: {
      readonly query: string;
      readonly before: string;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      /** The caller's name for this environment, which its palette also matches. */
      readonly environmentLabel?: string | undefined;
      readonly messageThreadIds: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadSearchError>;
    /**
     * Memory recall: message matches in `projectIds`, including the archived, subagent and
     * delegated threads thread search leaves out, which the message index never holds.
     */
    readonly recall: (input: {
      readonly query: string;
      readonly projectIds: ReadonlyArray<ProjectId>;
      readonly limit: number;
      /**
       * The asking thread, left out with its conversation: the thread it is a subagent, side
       * chat or workflow step of, and everything nested there. Forks stay in.
       */
      readonly callerThreadId?: ThreadId | undefined;
    }) => Effect.Effect<ReadonlyArray<ThreadRecallHit>, ThreadSearchError>;
  }
>()("onicode/orchestration-v2/ThreadSearch") {}

// Title rows a client gets per search: the best ones, since a common word can match every thread.
// Each message hit gets its row: lists show every hit, and the search already caps the hits.
const OLDER_SETTLED_TITLE_ROWS = 15;

// Only the fields the palette scorer reads, so an interactive search does not decode payloads.
const OlderSettledTitleRow = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadPullRequestLink))),
  linkedPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  branchPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  issues: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadIssueLink))),
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  createdBy: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
  projectTitle: Schema.String,
});

const isUntouchedAutomated = (
  createdBy: string | null | undefined,
  latestUserMessageAt: string | null,
  hasAnyUserRoleMessage: number,
  opens: ThreadSearchSubject["opens"],
): boolean =>
  latestUserMessageAt === null &&
  opens === null &&
  ((createdBy !== null && createdBy !== undefined && createdBy !== "user") ||
    hasAnyUserRoleMessage > 0);

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: (request) => messageHitsQuery(sql, request),
  });

  const threadOpens = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: ThreadOpensRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        json_extract(threads.payload_json, '$.opens') AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt",
        ${hasAnyUserRoleMessage(sql)} AS "hasAnyUserRoleMessage",
        json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
        json_extract(threads.payload_json, '$.settledOverride') AS "settledOverride",
        json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const latestUserMessagesByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: LatestUserMessageRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt",
        ${hasAnyUserRoleMessage(sql)} AS "hasAnyUserRoleMessage"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const titleCandidatesQuery = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.NullOr(ProjectId) }),
    Result: TitleCandidateRow,
    execute: ({ projectId }) => sql`
      SELECT
        threads.payload_json AS thread,
        threads.updated_at AS "updatedAt",
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        ${projectId === null ? sql`` : sql`AND threads.project_id = ${projectId}`}
    `,
  });
  const titleCandidates = (request: { readonly projectId: ProjectId | null }) =>
    titleCandidatesQuery(request).pipe(
      Effect.map((rows) =>
        rows.map(({ thread, updatedAt, projectTitle }) => ({
          thread: { ...thread, updatedAt },
          projectTitle,
        })),
      ),
    );

  const olderSettledTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: OlderSettledTitleRow,
    execute: (request) => olderSettledTitleCandidatesQuery(sql, request),
  });

  const olderSettledIds = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      threadIds: TokenList,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ before, threadIds, projectIds }) => sql`
      SELECT threads.thread_id AS id
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
        AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
        AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
        AND ${searchableThreadCondition(sql, "threads")}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
  });

  const threadTitles = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: Schema.Struct({ threadId: ThreadId, title: Schema.String }),
    execute: ({ threadIds }) => sql`
      SELECT threads.thread_id AS "threadId", threads.title AS title
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  // Per word, the newest message of each hidden thread that holds it, so a thread that keeps
  // using one word cannot crowd out the rest; a quoted query keeps the newest holding all words.
  const hiddenRecallRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectIds: TokenList,
      excludedThreadIds: TokenList,
      substrings: SearchRequest.fields.substrings,
      every: Schema.Number,
    }),
    Result: RecallRow,
    execute: ({ projectIds, excludedThreadIds, substrings, every }) => sql`
      -- Archived user threads get their own window so subagent swarms cannot push them out.
      WITH classified AS (
        SELECT
          threads.thread_id,
          threads.project_id,
          threads.title,
          threads.updated_at,
          CASE
            WHEN threads.archived_at IS NOT NULL THEN 'archived'
            WHEN json_valid(threads.payload_json) IS 1 AND (
              json_extract(threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
              OR json_extract(threads.payload_json, '$.lineage.sideChat') IS 1
              OR json_extract(threads.payload_json, '$.lineage.workflowStep') IS 1
              OR json_type(threads.payload_json, '$.delegatedFrom') IS 'object'
            ) THEN 'auxiliary'
            ELSE 'auxiliary'
          END AS kind
        FROM orchestration_v2_projection_threads AS threads
        WHERE threads.project_id IN (SELECT value FROM json_each(${projectIds}))
          AND ${hiddenThreadCondition(sql, "threads")}
          AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
      ),
      hidden AS MATERIALIZED (
        SELECT thread_id, project_id, title, kind
        FROM (
          SELECT
            classified.thread_id,
            classified.project_id,
            classified.title,
            classified.kind,
            ROW_NUMBER() OVER (
              PARTITION BY classified.kind
              ORDER BY classified.updated_at DESC
            ) AS position
          FROM classified
        )
        WHERE position <= ${RECALL_LIMITS.hiddenThreads}
      ),
      recent AS MATERIALIZED (
        SELECT message_id
        FROM (
          SELECT
            messages.message_id,
            ROW_NUMBER() OVER (
              PARTITION BY messages.thread_id
              ORDER BY messages.created_at DESC, messages.message_id DESC
            ) AS position
          FROM hidden
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.thread_id = hidden.thread_id
        )
        WHERE position <= ${RECALL_LIMITS.hiddenMessagesPerThread}
      ),
      scanned AS MATERIALIZED (
        SELECT
          messages.message_id,
          messages.thread_id,
          messages.created_at,
          -- The text read once, not once per word.
          (
            SELECT json_group_array(substring.key)
            FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
              json_each(${substrings}) AS substring
            WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) > 0
              OR (
                (json_extract(substring.value, '$.needsGlob') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
                AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
              )
          ) AS held
        FROM recent
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.message_id = recent.message_id
        WHERE messages.streaming = 0
          AND json_valid(messages.payload_json)
          AND json_type(messages.payload_json, '$.text') = 'text'
          AND (
            messages.role = 'assistant'
            OR (
              messages.role = 'user'
              AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
            )
          )
          AND ${nonPlaceholderMessageCondition(sql)}
          AND ${shownInThreadCondition(sql)}
      ),
      ranked AS (
        SELECT
          scanned.message_id,
          ROW_NUMBER() OVER (
            PARTITION BY scanned.thread_id, word.value
            ORDER BY scanned.created_at DESC, scanned.message_id DESC
          ) AS position
        FROM scanned, json_each(scanned.held) AS word
        WHERE ${every} = 0 OR json_array_length(scanned.held) = json_array_length(${substrings})
      ),
      kept AS (
        SELECT DISTINCT message_id FROM ranked
        WHERE position <= CASE WHEN ${every} = 1 THEN ${RECALL_LIMITS.exactMessagesPerThread} ELSE 1 END
      )
      SELECT
        messages.thread_id AS "threadId",
        hidden.project_id AS "projectId",
        hidden.title AS title,
        messages.role AS source,
        json_extract(messages.payload_json, '$.text') AS text,
        messages.created_at AS "messageCreatedAt",
        hidden.kind AS kind
      FROM kept
      INNER JOIN orchestration_v2_projection_messages AS messages
        ON messages.message_id = kept.message_id
      INNER JOIN hidden ON hidden.thread_id = messages.thread_id
    `,
  });

  // The conversation the caller belongs to: from the caller up through subagents, side chats and
  // workflow steps to the thread that holds them, then that thread and everything nested in it.
  // A fork is its own conversation. Its whole lineage shares one root, whose index bounds the read.
  const callerFamily = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId }),
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ threadId }) => sql`
      WITH RECURSIVE
      lineage AS MATERIALIZED (
        SELECT
          threads.thread_id,
          json_extract(threads.payload_json, '$.lineage.parentThreadId') AS parent,
          (
            json_extract(threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
            OR json_extract(threads.payload_json, '$.lineage.sideChat') IS 1
            OR json_extract(threads.payload_json, '$.lineage.workflowStep') IS 1
          ) AS nested
        FROM orchestration_v2_projection_threads AS threads
        WHERE CASE WHEN json_valid(threads.payload_json)
          THEN json_extract(threads.payload_json, '$.lineage.rootThreadId') END = (
            SELECT CASE WHEN json_valid(caller.payload_json)
              THEN json_extract(caller.payload_json, '$.lineage.rootThreadId') END
            FROM orchestration_v2_projection_threads AS caller
            WHERE caller.thread_id = ${threadId}
          )
      ),
      up(thread_id, parent, nested) AS (
        SELECT thread_id, parent, nested FROM lineage WHERE thread_id = ${threadId}
        UNION
        SELECT lineage.thread_id, lineage.parent, lineage.nested
        FROM up
        INNER JOIN lineage ON lineage.thread_id = up.parent
        WHERE up.nested
      ),
      family(thread_id) AS (
        SELECT thread_id FROM up
        WHERE NOT nested OR parent IS NULL OR parent NOT IN (SELECT thread_id FROM lineage)
        UNION
        SELECT lineage.thread_id
        FROM family
        INNER JOIN lineage ON lineage.parent = family.thread_id AND lineage.nested
      )
      SELECT ${threadId} AS "threadId"
      UNION
      SELECT thread_id FROM family
    `,
  });

  const indexedHolding = SqlSchema.findAll({
    Request: Schema.Struct({
      match: Schema.String,
      from: Schema.Number,
      excludedThreadIds: TokenList,
    }),
    Result: Schema.Struct({ messages: Schema.Number }),
    execute: ({ match, from, excludedThreadIds }) => sql`
      SELECT count(*) AS messages
      FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${match}
        AND orchestration_v2_message_search.rowid > ${from}
        AND orchestration_v2_message_search.rowid NOT IN (
          SELECT messages.rowid FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id IN (SELECT value FROM json_each(${excludedThreadIds}))
        )
    `,
  });

  // How many of the newest messages hold each term, counted in the index without the caller's
  // family: the asking thread holds the query's own words, which past threads may never hold. The
  // sample is a rowid range, so it also holds messages the index leaves out: every word reads rarer.
  const recallFrequency = Effect.fn("ThreadSearch.recallFrequency")(function* (
    terms: ReadonlyArray<string>,
    excludedThreadIds: ReadonlyArray<ThreadId>,
  ) {
    const [newest] = yield* sql<{ readonly top: number }>`
      SELECT coalesce(max(rowid), 0) AS top FROM orchestration_v2_projection_messages
    `;
    const top = newest?.top ?? 0;
    const from = top - RECALL_LIMITS.frequencyWindow;
    const holding = yield* Effect.forEach(terms, (term) =>
      Effect.gen(function* () {
        // Two-character CJK words are too short for trigrams; they count as rare.
        if (Array.from(term).length < 3) return 0;
        const [row] = yield* indexedHolding({
          match: `"${term.replaceAll('"', '""')}"`,
          from,
          excludedThreadIds,
        });
        return row?.messages ?? 0;
      }),
    );
    return {
      messages: Math.min(top, RECALL_LIMITS.frequencyWindow),
      holding,
    } satisfies RecallFrequency;
  });

  const read = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ThreadSearchError({
            operation: Schema.isSchemaError(cause) ? "decode" : "query",
            cause,
          }),
      ),
    );

  // A project scope applies before ranking, so other projects' stronger hits
  // cannot use up the limit.
  const searchMessages = Effect.fn("ThreadSearch.search")(function* (
    input: OrchestrationSearchThreadsInput & {
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      /** Threads the caller already lists, which must not use up the limit. */
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
      /** Off for an agent's search, which has no use for the user's picks. */
      readonly picks?: boolean;
    },
  ) {
    // One message per thread: the best word match, then what the user wrote,
    // since that is what they remember asking, then the newest by when it was
    // written. Row order is not age: imported histories arrive in one batch.
    type Hit = {
      readonly row: typeof SearchRow.Type;
      /** The message as it reads, links as their text. */
      readonly text: string;
      readonly quality: number;
      readonly offset: number;
    };
    const limit = input.limit ?? 50;
    const rows = yield* read(
      Effect.gen(function* () {
        const index = yield* sql`
          SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
        `;
        const messageSearch = buildMessageSearch(input.query, index.length > 0);
        if (messageSearch === null) return [];
        return yield* searchRows({
          ...messageSearch,
          projectIds: input.projectIds,
          excludedThreadIds: [...(input.excludedThreadIds ?? [])],
        });
      }),
    );
    const best = new Map<ThreadId, Hit>();
    // Matching messages per thread at its best quality: a thread that keeps
    // using the word ranks above a passing mention, and weaker hits ("Trust"
    // for "rust") never add to a whole word's count.
    const hitCounts = new Map<ThreadId, number>();
    const hitCount = (threadId: ThreadId) => hitCounts.get(threadId) ?? 1;
    const matchMessage = messageMatcher(input.query);
    for (const row of rows) {
      // A thread shows a link as its text, so messages are matched as they read. Webhook URL
      // tokens are withheld before matching, so a snippet cut inside the URL has none.
      // search_text is already the readable text; streaming rows have none yet.
      const readable = row.hasSearchText === 1 ? row.text : plainSearchText(row.text);
      const text = readable.includes("/hooks/") ? withoutWebhookUrlToken(readable) : readable;
      const match = matchMessage(text);
      if (match === null) continue;
      const current = best.get(row.threadId);
      if (current === undefined || match.quality > current.quality) {
        hitCounts.set(row.threadId, 1);
        best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
      } else if (match.quality === current.quality) {
        hitCounts.set(row.threadId, hitCount(row.threadId) + 1);
        const hitIsUser = row.source === "user";
        const currentIsUser = current.row.source === "user";
        if (
          (hitIsUser && !currentIsUser) ||
          (hitIsUser === currentIsUser &&
            (current.row.messageCreatedAt ?? "").localeCompare(row.messageCreatedAt ?? "") < 0)
        ) {
          best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
        }
      }
    }
    // Ranked as clients rank them, with picks and use, before the limit cuts:
    // a thread picked for this query must come back even when it only
    // matches in a few old messages.
    const opens = best.size === 0 ? [] : yield* read(threadOpens({ threadIds: [...best.keys()] }));
    const subjectById = new Map(
      opens.map((row): [ThreadId, ThreadSearchSubject] => {
        const decodedOpens = Option.getOrNull(decodeThreadOpens(row.opens));
        return [
          row.threadId,
          {
            title: "",
            activityAt: Date.parse(row.latestUserMessageAt ?? row.createdAt),
            opens: decodedOpens,
            untouchedAutomated: isUntouchedAutomated(
              row.createdBy,
              row.latestUserMessageAt,
              row.hasAnyUserRoleMessage,
              decodedOpens,
            ),
            settled: row.settledOverride === "settled",
            pinned: row.pinnedAt !== null,
          },
        ];
      }),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const ranked = rankMessageMatches(
      [...best.values()].map((hit) => ({
        ...hit,
        source: hit.row.source,
        hits: hitCount(hit.row.threadId),
        messageCreatedAt: hit.row.messageCreatedAt,
      })),
      (hit) => subjectById.get(hit.row.threadId),
      foldSearchQuery(input.query),
      now,
      { picks: input.picks ?? true },
    );
    return {
      matches: ranked.slice(0, limit).map(({ row, text, quality, offset }) => ({
        hits: hitCount(row.threadId),
        threadId: row.threadId,
        messageId: row.messageId,
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(text, offset),
        messageCreatedAt: row.messageCreatedAt,
        quality,
      })),
    };
  });

  const search: ThreadSearch["Service"]["search"] = (input) =>
    searchMessages({ ...input, projectIds: input.projectIds ?? null });

  const emptyLatest = { latestUserMessageAt: null, hasAnyUserRoleMessage: 0 } as const;
  const rankTitles = Effect.fn("ThreadSearch.rankTitles")(function* <Row>(input: {
    readonly candidates: ReadonlyArray<Row>;
    readonly idOf: (row: Row) => ThreadId;
    readonly subjectOf: (
      row: Row,
      latest: {
        readonly latestUserMessageAt: string | null;
        readonly hasAnyUserRoleMessage: number;
      },
    ) => ThreadSearchSubject;
    readonly normalizedQuery: string;
    readonly now: number;
    readonly picks: boolean;
  }) {
    // Filter matches first so latestUserMessageAt only scans matched threads, not all history.
    const baseSubjects = new Map<Row, ThreadSearchSubject>();
    const baseSubjectOf = (row: Row) => {
      let subject = baseSubjects.get(row);
      if (subject === undefined) {
        subject = input.subjectOf(row, emptyLatest);
        baseSubjects.set(row, subject);
      }
      return subject;
    };
    const noTypoOptions = { typos: false, picks: input.picks } as const;
    const typoOptions = { typos: true, picks: input.picks } as const;
    const matched = rankSearchItems(input.candidates, (row, options) =>
      scoreThreadSearch(
        input.normalizedQuery,
        baseSubjectOf(row),
        input.now,
        options.typos ? typoOptions : noTypoOptions,
      ),
    );
    if (matched.length <= 1) return matched;
    const latestRows = yield* read(
      latestUserMessagesByThread({ threadIds: matched.map(({ item }) => input.idOf(item)) }),
    );
    if (
      latestRows.every((row) => row.latestUserMessageAt === null && row.hasAnyUserRoleMessage === 0)
    ) {
      return matched;
    }
    const latestById = new Map(latestRows.map((row) => [row.threadId, row] as const));
    return rankSearchItems(
      matched.map(({ item }) => item),
      (row, options) => {
        const latest = latestById.get(input.idOf(row));
        const subject =
          latest === undefined ||
          (latest.latestUserMessageAt === null && latest.hasAnyUserRoleMessage === 0)
            ? baseSubjectOf(row)
            : input.subjectOf(row, latest);
        return scoreThreadSearch(
          input.normalizedQuery,
          subject,
          input.now,
          options.typos ? typoOptions : noTypoOptions,
        );
      },
    );
  });

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = Effect.fn(
    "ThreadSearch.searchThreads",
  )(function* (input) {
    const limit = input.limit ?? 50;
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Agents call this rarely, and a project has hundreds of threads, not
    // millions, so ranking every active thread in memory stays cheap.
    const candidates = yield* read(titleCandidates({ projectId: input.projectId ?? null }));
    const titleById = new Map(candidates.map((row) => [row.thread.id, row.thread.title] as const));
    const titleRanked = yield* rankTitles({
      candidates,
      idOf: (row) => row.thread.id,
      subjectOf: (row, latest) => {
        const opens = row.thread.opens ?? null;
        return {
          id: row.thread.id,
          title: row.thread.title,
          branch: row.thread.branch,
          projectTitle: row.projectTitle,
          pullRequests: threadSearchPullRequests(row.thread),
          ...(row.thread.issues ? { issues: row.thread.issues } : {}),
          // Like the clients: what the user last wrote, else when the thread began.
          activityAt: Date.parse(
            latest.latestUserMessageAt ?? DateTime.formatIso(row.thread.createdAt),
          ),
          opens,
          untouchedAutomated: isUntouchedAutomated(
            row.thread.createdBy,
            latest.latestUserMessageAt,
            latest.hasAnyUserRoleMessage,
            opens,
          ),
          settled: row.thread.settledOverride === "settled",
          pinned: row.thread.pinnedAt != null,
        };
      },
      normalizedQuery,
      now,
      // An agent's search has no use for the user's palette picks.
      picks: false,
    });
    const titleHits: ThreadSearchHit[] = titleRanked.slice(0, limit).map(({ item }) => ({
      threadId: item.thread.id,
      projectId: item.thread.projectId,
      title: item.thread.title,
      source: "title",
    }));
    // The message slots are for threads the titles miss: a weaker title match
    // found again by its messages would push out a better one.
    const shown = new Set(titleRanked.map(({ item }) => item.thread.id));
    const { matches } = yield* searchMessages({
      query: input.query,
      limit: 50,
      projectIds: input.projectId === undefined ? null : [input.projectId],
      excludedThreadIds: shown,
      picks: false,
    });
    const messageHits = matches
      .filter((match) => titleById.has(match.threadId))
      .map(({ quality: _quality, hits: _hits, messageId: _messageId, ...match }) => ({
        ...match,
        title: titleById.get(match.threadId)!,
      }));
    // Titles come first, but a fifth of the slots stay for message matches,
    // as the palette keeps its "In messages" section.
    const messageSlots = Math.min(messageHits.length, Math.floor(limit / 5));
    return {
      matches: [...titleHits.slice(0, limit - messageSlots), ...messageHits].slice(0, limit),
    };
  });

  const searchOlderSettled: ThreadSearch["Service"]["searchOlderSettled"] = Effect.fn(
    "ThreadSearch.searchOlderSettled",
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const candidates = yield* read(
      olderSettledTitleCandidates({ before, projectIds: projectIds ?? null }),
    );
    const ranked = yield* rankTitles({
      candidates,
      idOf: (row) => row.id,
      subjectOf: (row, latest) => {
        const opens = Option.getOrNull(decodeThreadOpens(row.opens));
        return {
          id: row.id,
          title: row.title,
          branch: row.branch,
          projectTitle: row.projectTitle,
          environmentLabel: environmentLabel ?? null,
          pullRequests: threadSearchPullRequests({
            pullRequests: row.pullRequests ?? undefined,
            linkedPullRequest: row.linkedPullRequest,
            branchPullRequest: row.branchPullRequest,
          }),
          ...(row.issues ? { issues: row.issues } : {}),
          // Like the clients: what the user last wrote, else when the thread began.
          activityAt: Date.parse(latest.latestUserMessageAt ?? row.createdAt),
          opens,
          untouchedAutomated: isUntouchedAutomated(
            row.createdBy,
            latest.latestUserMessageAt,
            latest.hasAnyUserRoleMessage,
            opens,
          ),
          settled: true,
          pinned: row.pinnedAt !== null,
        };
      },
      normalizedQuery,
      now,
      picks: true,
    });
    const titleIds = ranked.slice(0, OLDER_SETTLED_TITLE_ROWS).map(({ item }) => item.id);
    const shown = new Set(titleIds);
    const messageCandidates = [...new Set(messageThreadIds)].filter((id) => !shown.has(id));
    const older =
      messageCandidates.length === 0
        ? new Set<ThreadId>()
        : new Set(
            (yield* read(
              olderSettledIds({
                before,
                threadIds: messageCandidates,
                projectIds: projectIds ?? null,
              }),
            )).map((row) => row.id),
          );
    return [...titleIds, ...messageCandidates.filter((id) => older.has(id))];
  });

  // A thin candidate fetch: the newest messages holding each word's term (a quoted query's words
  // together), heaviest first, visible and hidden, which `rankRecall` ranks as any mirror of it does.
  const recall: ThreadSearch["Service"]["recall"] = Effect.fn("ThreadSearch.recall")(
    function* (input) {
      if (input.projectIds.length === 0) return [];
      const { exact, words, terms } = recallWords(input.query);
      if (words.length === 0) return [];
      const projectIds = [...input.projectIds];
      const { candidates, frequency } = yield* read(
        Effect.gen(function* () {
          const index = yield* sql`
            SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
          `;
          const hasIndex = index.length > 0;
          const excludedThreadIds =
            input.callerThreadId === undefined
              ? []
              : (yield* callerFamily({ threadId: input.callerThreadId })).map(
                  (row) => row.threadId,
                );
          const frequency =
            exact || words.length < 2 || !hasIndex
              ? null
              : yield* recallFrequency(terms, excludedThreadIds);
          // A word no past message holds (the caller's own, a misspelling) returns nothing and
          // does not use up the budget, so the next-heaviest words are still fetched.
          const fetched: Array<string> = [];
          const indexed = new Map<MessageId, typeof SearchRow.Type>();
          let returned = 0;
          const queries = exact
            ? [input.query]
            : recallPlan(input.query, frequency).order.map((word) => terms[word]!);
          for (const query of queries) {
            if (returned >= RECALL_LIMITS.fetchedWords) break;
            fetched.push(query);
            const search = buildMessageSearch(query, hasIndex);
            if (search === null) continue;
            const rows = yield* searchRows({
              ...search,
              hitLimit: exact ? search.hitLimit : RECALL_LIMITS.messagesPerWord,
              projectIds,
              excludedThreadIds,
            });
            if (rows.length > 0) returned += 1;
            for (const row of rows) indexed.set(row.messageId, row);
          }
          const titles =
            indexed.size === 0
              ? new Map<ThreadId, string>()
              : new Map(
                  (yield* threadTitles({
                    threadIds: [...new Set([...indexed.values()].map((row) => row.threadId))],
                  })).map((row) => [row.threadId, row.title] as const),
                );
          // Folded as the index folds them, so case outside ASCII and accents match alike.
          const hiddenSearch = buildMessageSearch(fetched.join(" "), false);
          const hidden =
            hiddenSearch === null
              ? []
              : yield* hiddenRecallRows({
                  projectIds,
                  excludedThreadIds,
                  substrings: hiddenSearch.substrings,
                  every: exact ? 1 : 0,
                });
          const candidates: ReadonlyArray<RecallCandidate> = [
            ...[...indexed.values()].map((row) => ({
              threadId: row.threadId,
              projectId: row.projectId,
              title: titles.get(row.threadId) ?? "",
              source: row.source,
              text: row.text,
              messageCreatedAt: row.messageCreatedAt,
              hidden: false,
              kind: "main" as const,
            })),
            ...hidden.map((row) => ({ ...row, hidden: true })),
          ];
          return { candidates, frequency };
        }),
      );
      const hits = rankRecall({ query: input.query, candidates, frequency, limit: input.limit });
      if (hits.length > 0) {
        const counts: Record<ThreadRecallKind, number> = { main: 0, archived: 0, auxiliary: 0 };
        for (const hit of hits) {
          counts[recallKindOf(hit)] += 1;
        }
        for (const kind of ["main", "archived", "auxiliary"] as const) {
          if (counts[kind] > 0) {
            yield* FeatureMetrics.count(FeatureMetrics.memoryRecallHit, { kind }, counts[kind]);
          }
        }
      }
      return hits;
    },
  );

  return ThreadSearch.of({ search, searchThreads, searchOlderSettled, recall });
});

export const layer = Layer.effect(ThreadSearch, make);

/**
 * The client search: message hits, and with `olderSettledBefore`, the rows of the best older
 * settled matches, which shells that omit them do not hold.
 */
export const searchThreadsWithOlderSettledRows = Effect.fn(
  "ThreadSearch.searchThreadsWithOlderSettledRows",
)(function* <E1, E2, E3, E4, E5>(input: {
  readonly request: OrchestrationV2SearchThreadsInput;
  readonly search: (
    input: Parameters<ThreadSearch["Service"]["search"]>[0],
  ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
  readonly searchOlderSettled: (
    input: Parameters<ThreadSearch["Service"]["searchOlderSettled"]>[0],
  ) => Effect.Effect<ReadonlyArray<ThreadId>, E2>;
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
  readonly latestSequence: Effect.Effect<number, E5>;
}) {
  const { olderSettledBefore, environmentLabel, titlesOnly, ...request } = input.request;
  const messages: OrchestrationV2SearchThreadsResult =
    titlesOnly === true ? { matches: [] } : yield* input.search(request);
  if (olderSettledBefore === undefined) return messages;
  // Ranked before the rows' transaction, so scoring never holds the shared reader.
  const threadIds = yield* input.searchOlderSettled({
    query: request.query,
    before: olderSettledBefore,
    projectIds: request.projectIds,
    environmentLabel,
    messageThreadIds: messages.matches.map((match) => match.threadId),
  });
  const older = yield* loadOlderSettledThreadsPage({
    sql: input.sql,
    listThreads: Effect.succeed({ threadIds, counts: [] }),
    readThreads: input.readThreads,
    latestSequence: input.latestSequence,
  });
  return { ...messages, snapshotSequence: older.snapshotSequence, threads: older.threads };
});
