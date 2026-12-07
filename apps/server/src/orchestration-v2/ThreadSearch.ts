import {
  IsoDateTime,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  ThreadLinkedPullRequest,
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
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import { threadSearchPullRequests } from "@onicode/shared/threadPullRequests";
import {
  hiddenThreadCondition,
  unaccentedMessageSearchText,
  indexedMessageCondition,
  MARKDOWN_LINK,
  messageSearchText,
  nonPlaceholderMessageCondition,
  searchableThreadCondition,
} from "./messageSearchIndex.ts";
import { loadOlderSettledThreadsPage } from "./ShellStream.ts";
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
        accented: Schema.Boolean,
      }),
    ),
  ),
  /** For each short word outside ASCII, the spellings a hit must contain one of. */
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
  const forms = (char: string) => {
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
    return [char, char.toUpperCase(), plain, plain.toUpperCase()];
  };
  const spellings = Array.from(token).reduce<ReadonlyArray<string>>(
    (prefixes, char) => prefixes.flatMap((prefix) => forms(char).map((form) => prefix + form)),
    [""],
  );
  return [...new Set(spellings)];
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
// Only an accented token, or text that may hold one of those letters (by UTF-8
// lead byte), needs the GLOB: lower() already folds ASCII case.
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
  const narrowing = short.filter((token) => !NON_ASCII.test(token));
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
      accented: Array.from(token).some((char) => ACCENTED_LATIN.has(char)),
    })),
    shortSpellings: short.filter((token) => NON_ASCII.test(token)).map(shortTokenSpellings),
  };
}

// A thread shows a link as its text, so in-thread find cannot reach a match in the address;
// messages are matched as they read.
const linkText = (_link: string, _open: string, label: string) =>
  label.replace(/\\([!-/:-@[-`{-~])/g, "$1");

// Result rows show one line, so the match must sit near the start to be seen.
const SNIPPET_LEAD = 24;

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
  // Emphasis and code marks do not show in a thread either.
  const shown = text
    .slice(start, rawEnd)
    .replace(/\*\*|`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
  NOT EXISTS (
    -- The text read once, not once per check.
    SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
      json_each(${substrings}) AS substring
    WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
      AND NOT (
        (json_extract(substring.value, '$.accented') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
        AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
      json_each(${shortSpellings}) AS token
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(token.value) AS spelling
      WHERE instr(message.text, spelling.value) > 0
    )
  )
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

// Filter subagents, side chats and workflow steps before the hit limit; JS checks word starts.
// Both paths narrow ASCII tokens with Latin-1 and Extended-A/B/Additional accent variants.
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
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
        AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
    )
    ${
      match === null
        ? sql`
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            ${messageSearchText(sql)} AS text,
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_projection_messages AS messages
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${indexedMessageCondition(sql)}
            -- A scan reads every message it passes, so it stops at the newest ones.
            AND messages.rowid > (
              SELECT coalesce(max(rowid), 0) FROM orchestration_v2_projection_messages
            ) - ${MESSAGE_SCAN_LIMIT}
        `
        : sql`
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            ${messageSearchText(sql)} AS text,
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_message_search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = orchestration_v2_message_search.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE orchestration_v2_message_search MATCH ${match}
            AND orchestration_v2_message_search.rowid >= coalesce((
              SELECT orchestration_v2_message_search.rowid FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH ${match}
              ORDER BY orchestration_v2_message_search.rowid DESC
              LIMIT 1 OFFSET ${MESSAGE_CANDIDATE_LIMIT - 1}
            ), 0)
            AND ${nonPlaceholderMessageCondition(sql)}
        `
    }
      AND ${shownInThreadCondition(sql)}
      AND ${holdsEveryToken(sql, substrings, shortSpellings)}
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY ${match === null ? sql`messages.rowid` : sql`orchestration_v2_message_search.rowid`} DESC
    LIMIT ${hitLimit}
  `;

const TitleCandidateRow = Schema.Struct({
  thread: Schema.fromJsonString(OrchestrationV2AppThreadJson),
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
}

/** What recall reads per query, so a mirror of it can apply the same bounds. */
export const RECALL_LIMITS = {
  /** Word frequencies are counted over the newest this many messages. */
  frequencyWindow: 20_000,
  /** At most this many words are fetched, the heaviest first. */
  fetchedWords: 8,
  /** Longer queries keep their longest this many words. */
  queryWords: 16,
  /** The newest matching messages of visible threads read per fetched word. */
  messagesPerWord: 500,
  /** Hidden threads are scanned unindexed: the newest this many archived and as many other, by last update… */
  hiddenThreads: 300,
  /** …and the newest this many messages of each. */
  hiddenMessagesPerThread: 50,
} as const;

// Models write questions: "staging?" and "`DATABASE_URL`," mean the bare word.
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu;

/** The words recall looks for: quoted, the query's own words together; else each word bare. */
export const recallWords = (query: string) => {
  const { long, words, exact } = messageSearchTokens(query);
  if (exact) return { exact, words: [...new Set(long)] };
  const bare = words.map((word) => word.replace(EDGE_PUNCTUATION, "")).join(" ");
  const unique = [...new Set(messageSearchTokens(bare).long)];
  return {
    exact,
    words:
      unique.length <= RECALL_LIMITS.queryWords
        ? unique
        : unique
            .toSorted((left, right) => Array.from(right).length - Array.from(left).length)
            .slice(0, RECALL_LIMITS.queryWords),
  };
};

/** Of `messages` sampled, how many hold each of `recallWords(query).words`, in order. */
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
 * Each word's weight (all equal without frequencies), the key words, at least half as heavy as
 * the heaviest, which a thread must hold two of (one when there is one), and the key words
 * fetched, heaviest first.
 */
export const recallPlan = (query: string, frequency: RecallFrequency | null) => {
  const { exact, words } = recallWords(query);
  const weights = words.map((_, index) =>
    frequency === null ? 1 : rarity(frequency.messages, frequency.holding[index] ?? 0),
  );
  const heaviest = Math.max(0, ...weights);
  const keys = words.flatMap((_, index) => (weights[index]! * 2 >= heaviest ? [index] : []));
  const fetched = keys
    .toSorted(
      (left, right) =>
        weights[right]! - weights[left]! ||
        Array.from(words[right]!).length - Array.from(words[left]!).length,
    )
    .slice(0, RECALL_LIMITS.fetchedWords)
    .map((index) => words[index]!);
  return { exact, words, weights, keys: new Set(keys), fetched };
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
}

/**
 * Threads ranked by the weight of the words they hold across their candidate messages, each word
 * at its best match quality, then by their newest match. The snippet comes from the message that
 * holds the most weight. A quoted query takes only messages that hold its words together.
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
  const matchers = plan.words.map((word) => messageMatcher(word));
  type Found = {
    readonly candidate: RecallCandidate;
    readonly text: string;
    readonly weight: number;
    readonly offset: number;
  };
  const threads = new Map<ThreadId, { best: Found; newest: string; qualities: Array<number> }>();
  for (const candidate of input.candidates) {
    // Webhook URL tokens are withheld before matching, so a snippet cut inside the URL has none.
    const text = withoutWebhookUrlToken(candidate.text.replace(MARKDOWN_LINK, linkText));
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
      threads.set(candidate.threadId, {
        best: found,
        newest: createdAt,
        qualities: [...qualities],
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
  const needed = plan.exact ? 0 : Math.min(2, plan.keys.size);
  return [...threads.values()]
    .flatMap((thread) => {
      const keysHeld = [...plan.keys].filter((index) => thread.qualities[index]! > 0).length;
      if (keysHeld < needed) return [];
      const score = plan.exact
        ? thread.best.weight
        : thread.qualities.reduce((sum, quality, index) => sum + plan.weights[index]! * quality, 0);
      return [{ thread, score }];
    })
    .toSorted(
      (left, right) =>
        right.score - left.score || right.thread.newest.localeCompare(left.thread.newest),
    )
    .slice(0, input.limit)
    .map(({ thread: { best } }) => ({
      threadId: best.candidate.threadId,
      projectId: best.candidate.projectId,
      title: best.candidate.title,
      source: best.candidate.source,
      snippet: buildSearchSnippet(best.text, best.offset),
      messageCreatedAt: best.candidate.messageCreatedAt,
      hidden: best.candidate.hidden,
    }));
};

const RecallRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  messageCreatedAt: Schema.NullOr(Schema.String),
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
      /** The asking thread, left out with its subagents and other descendants. */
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

  const titleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.NullOr(ProjectId) }),
    Result: TitleCandidateRow,
    execute: ({ projectId }) => sql`
      SELECT
        threads.payload_json AS thread,
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        AND (${projectId} IS NULL OR threads.project_id = ${projectId})
    `,
  });

  const olderSettledTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: OlderSettledTitleRow,
    execute: ({ before, projectIds }) => sql`
      SELECT
        threads.thread_id AS id,
        json_extract(threads.payload_json, '$.title') AS title,
        json_extract(threads.payload_json, '$.branch') AS branch,
        json_extract(threads.payload_json, '$.pullRequests') AS "pullRequests",
        json_extract(threads.payload_json, '$.linkedPullRequest') AS "linkedPullRequest",
        json_extract(threads.payload_json, '$.branchPullRequest') AS "branchPullRequest",
        json_extract(threads.payload_json, '$.opens') AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
        json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
        json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt",
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        AND json_extract(threads.payload_json, '$.settledOverride') = 'settled'
        AND json_extract(threads.payload_json, '$.settledAt') < ${before}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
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
        AND ${searchableThreadCondition(sql, "threads")}
        AND json_extract(threads.payload_json, '$.settledOverride') = 'settled'
        AND json_extract(threads.payload_json, '$.settledAt') < ${before}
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
  // using one word cannot crowd out the rest; a quoted query keeps every message holding all words.
  const hiddenRecallRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectIds: TokenList,
      excludedThreadIds: TokenList,
      substrings: SearchRequest.fields.substrings,
      every: Schema.Number,
    }),
    Result: RecallRow,
    execute: ({ projectIds, excludedThreadIds, substrings, every }) => sql`
      -- Archived threads get their own window, so a day of subagent swarms cannot push them out.
      WITH hidden AS MATERIALIZED (
        SELECT thread_id, project_id, title
        FROM (
          SELECT
            threads.thread_id,
            threads.project_id,
            threads.title,
            ROW_NUMBER() OVER (
              PARTITION BY threads.archived_at IS NOT NULL
              ORDER BY threads.updated_at DESC
            ) AS position
          FROM orchestration_v2_projection_threads AS threads
          WHERE threads.project_id IN (SELECT value FROM json_each(${projectIds}))
            AND ${hiddenThreadCondition(sql, "threads")}
            AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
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
                (json_extract(substring.value, '$.accented') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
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
          json_array_length(scanned.held) AS words,
          ROW_NUMBER() OVER (
            PARTITION BY scanned.thread_id, word.value
            ORDER BY scanned.created_at DESC, scanned.message_id DESC
          ) AS position
        FROM scanned, json_each(scanned.held) AS word
      ),
      kept AS (
        SELECT DISTINCT message_id FROM ranked
        WHERE CASE WHEN ${every} = 1
          THEN words = json_array_length(${substrings})
          ELSE position = 1
        END
      )
      SELECT
        messages.thread_id AS "threadId",
        hidden.project_id AS "projectId",
        hidden.title AS title,
        messages.role AS source,
        ${messageSearchText(sql)} AS text,
        messages.created_at AS "messageCreatedAt"
      FROM kept
      INNER JOIN orchestration_v2_projection_messages AS messages
        ON messages.message_id = kept.message_id
      INNER JOIN hidden ON hidden.thread_id = messages.thread_id
    `,
  });

  const callerFamily = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId }),
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ threadId }) => sql`
      WITH RECURSIVE family(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT threads.thread_id
        FROM family
        INNER JOIN orchestration_v2_projection_threads AS threads
          ON json_valid(threads.payload_json)
          AND json_extract(threads.payload_json, '$.lineage.parentThreadId') = family.thread_id
      )
      SELECT thread_id AS "threadId" FROM family
    `,
  });

  const indexedHolding = SqlSchema.findAll({
    Request: Schema.Struct({ match: Schema.String, from: Schema.Number }),
    Result: Schema.Struct({ messages: Schema.Number }),
    execute: ({ match, from }) => sql`
      SELECT count(*) AS messages
      FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${match}
        AND orchestration_v2_message_search.rowid > ${from}
    `,
  });

  // How many of the newest messages hold each word, counted in the index. The sample is a
  // rowid range, so it also holds messages the index leaves out: every word reads a bit rarer.
  const recallFrequency = Effect.fn("ThreadSearch.recallFrequency")(function* (
    words: ReadonlyArray<string>,
  ) {
    const [newest] = yield* sql<{ readonly top: number }>`
      SELECT coalesce(max(rowid), 0) AS top FROM orchestration_v2_projection_messages
    `;
    const top = newest?.top ?? 0;
    const from = top - RECALL_LIMITS.frequencyWindow;
    const holding = yield* Effect.forEach(words, (word) =>
      Effect.gen(function* () {
        // Two-character CJK words are too short for trigrams; they count as rare.
        if (Array.from(word).length < 3) return 0;
        const [row] = yield* indexedHolding({ match: `"${word.replaceAll('"', '""')}"`, from });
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
    const newer = (left: Hit, right: Hit) =>
      (right.row.messageCreatedAt ?? "").localeCompare(left.row.messageCreatedAt ?? "");
    const compareHits = (left: Hit, right: Hit) =>
      right.quality - left.quality ||
      Number(left.row.source !== "user") - Number(right.row.source !== "user") ||
      newer(left, right);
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
      // Webhook URL tokens are withheld before matching, so a snippet cut inside the URL has none.
      const text = withoutWebhookUrlToken(row.text.replace(MARKDOWN_LINK, linkText));
      const match = matchMessage(text);
      if (match === null) continue;
      const hit = { row, text, quality: match.quality, offset: match.offset };
      const current = best.get(row.threadId);
      if (current === undefined || hit.quality > current.quality) {
        hitCounts.set(row.threadId, 1);
      } else if (hit.quality === current.quality) {
        hitCounts.set(row.threadId, hitCount(row.threadId) + 1);
      }
      if (current === undefined || compareHits(hit, current) < 0) best.set(row.threadId, hit);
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
    const matched = rankSearchItems(input.candidates, (row, options) =>
      scoreThreadSearch(input.normalizedQuery, input.subjectOf(row, emptyLatest), input.now, {
        ...options,
        picks: input.picks,
      }),
    );
    if (matched.length <= 1) return matched;
    const latestRows = yield* read(
      latestUserMessagesByThread({ threadIds: matched.map(({ item }) => input.idOf(item)) }),
    );
    const latestById = new Map(latestRows.map((row) => [row.threadId, row] as const));
    return rankSearchItems(
      matched.map(({ item }) => item),
      (row, options) =>
        scoreThreadSearch(
          input.normalizedQuery,
          input.subjectOf(row, latestById.get(input.idOf(row)) ?? emptyLatest),
          input.now,
          { ...options, picks: input.picks },
        ),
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

  // A thin candidate fetch: the newest messages holding each key word (a quoted query's words
  // together), visible and hidden, which `rankRecall` ranks as any mirror of it does.
  const recall: ThreadSearch["Service"]["recall"] = Effect.fn("ThreadSearch.recall")(
    function* (input) {
      if (input.projectIds.length === 0) return [];
      const { exact, words } = recallWords(input.query);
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
            exact || words.length < 2 || !hasIndex ? null : yield* recallFrequency(words);
          const fetched = exact ? [input.query] : recallPlan(input.query, frequency).fetched;
          const indexedRows = yield* Effect.forEach(fetched, (query) =>
            Effect.gen(function* () {
              const search = buildMessageSearch(query, hasIndex);
              if (search === null) return [];
              return yield* searchRows({
                ...search,
                hitLimit: exact ? search.hitLimit : RECALL_LIMITS.messagesPerWord,
                projectIds,
                excludedThreadIds,
              });
            }),
          );
          const indexed = indexedRows.flat();
          const titles =
            indexed.length === 0
              ? new Map<ThreadId, string>()
              : new Map(
                  (yield* threadTitles({
                    threadIds: [...new Set(indexed.map((row) => row.threadId))],
                  })).map((row) => [row.threadId, row.title] as const),
                );
          // Folded as the index folds them, so case outside ASCII and accents match alike.
          const hiddenSearch = buildMessageSearch(exact ? input.query : fetched.join(" "), false);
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
            ...indexed.map((row) => ({
              threadId: row.threadId,
              projectId: row.projectId,
              title: titles.get(row.threadId) ?? "",
              source: row.source,
              text: row.text,
              messageCreatedAt: row.messageCreatedAt,
              hidden: false,
            })),
            ...hidden.map((row) => ({ ...row, hidden: true })),
          ];
          return { candidates, frequency };
        }),
      );
      return rankRecall({ query: input.query, candidates, frequency, limit: input.limit });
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
