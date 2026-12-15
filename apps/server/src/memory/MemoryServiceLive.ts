import {
  CommandId,
  type ExecId,
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_NOTES_PER_SCOPE_MAX,
  MEMORY_TITLE_MAX_LENGTH,
  type MemoryConfirmInput,
  type MemoryConsolidationWarning,
  MemoryError,
  type MemoryListResult,
  type MemoryMutationResult,
  type MemoryNote,
  type MemoryNoteRef,
  type MemoryNoteSummary,
  type MemoryPromoteInput,
  type MemoryReadInput,
  type MemoryReadResult,
  type MemoryRestoreInput,
  type MemoryScopeId,
  type MemoryScopeSummary,
  type MemorySetConsolidationInput,
  type MemorySetConsolidationResult,
  type MemoryTidyInput,
  type MemoryTidyResult,
  type MemoryTidySuggestion,
  type MemoryUndoInput,
  type MemoryWriteInput,
  type ProjectId,
  type RunId,
  type ScheduledTask,
  type ScheduledTaskId,
  ThreadId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  findSecret,
  MEMORY_NAME_PATTERN,
  memoryNameFromText,
  singleLine,
  STOP_WORDS,
  stripInvisible,
} from "@onicode/shared/memoryText";
import { foldStrokeLetters, hasCjkWord } from "@onicode/shared/paletteSearch";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import { screenBackfillInstruction } from "../profileSync/ProfileBackfill.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildTurnMemoryIndex,
  byNewest,
  isReservedNoteName,
  memoryIndexStats,
  noteContentBytes,
  parseNote,
  priorDayUsageCounts,
  utcDayKey,
} from "./MemoryFiles.ts";
import { MemoryProjects, type ProjectMemoryScope } from "./MemoryProjects.ts";
import {
  MEMORY_CONSOLIDATION_PROMPT,
  MEMORY_CONSOLIDATION_TITLE,
  MEMORY_INDEX_HEADER,
} from "./memoryPrompts.ts";
import {
  GLOBAL_SCOPE,
  latestNoteTimestamp,
  maxIso,
  type MemoryConfig,
  MemoryStore,
  type MemoryStoreError,
  type MemoryTidyState,
  parseTimestampMs,
  repoKeyOf,
  repoScope,
  shouldRunNightlyConsolidation,
} from "./MemoryStore.ts";

export { shouldRunNightlyConsolidation } from "./MemoryStore.ts";

import {
  type AgentNote,
  type AgentSaveInput,
  type AgentScopeChoice,
  type AgentUpdateInput,
  type MemoryAgent,
  type MemoryConversation,
  MemoryService,
  type MemoryWriteRef,
} from "./MemoryService.ts";
import * as InstructionsService from "../instructions/InstructionsService.ts";

export const WRITES_PER_TURN = 20;
const CONSOLIDATION_WRITES_PER_TURN = 200;
const NOTE_READS_MAX = 20;
const TIDY_SUGGESTION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** Evaluates whether a repository scope should surface a non-intrusive tidy nudge. */
export const evaluateTidySuggestion = (input: {
  readonly noteCount: number;
  readonly indexCompacted: boolean;
  readonly latestNoteAt: string | undefined;
  readonly lastConsolidationAt: string | undefined;
  readonly dismissedAt: string | undefined;
  readonly nowMs: number;
  readonly hasOwner: boolean;
  readonly hasActiveProject: boolean;
}): MemoryTidySuggestion | undefined => {
  if (input.hasOwner || !input.hasActiveProject) return undefined;
  if (
    !shouldRunNightlyConsolidation({
      noteCount: input.noteCount,
      indexCompacted: input.indexCompacted,
      latestNoteAt: input.latestNoteAt,
      lastConsolidationAt: input.lastConsolidationAt,
    })
  ) {
    return undefined;
  }
  const cooldownAnchor = maxIso(input.lastConsolidationAt, input.dismissedAt);
  const cooldownMs = parseTimestampMs(cooldownAnchor);
  if (cooldownMs !== undefined && input.nowMs - cooldownMs < TIDY_SUGGESTION_COOLDOWN_MS) {
    return undefined;
  }
  return {
    reason: input.indexCompacted ? "index_compacted" : "note_count",
    noteCount: input.noteCount,
  };
};

const consolidationGateScript = (gateFile: string, isWindows: boolean): string => {
  if (isWindows) {
    const escaped = gateFile.replaceAll('"', '""');
    return `if exist "${escaped}" (del /f /q "${escaped}" >nul 2>nul & exit /b 0) else (exit /b 1)`;
  }
  const escaped = gateFile.replaceAll("'", "'\\''");
  return `test -f '${escaped}' && rm -f '${escaped}'`;
};

const refused = (message: string) => new MemoryError({ code: "refused", message });
const invalid = (message: string) => new MemoryError({ code: "invalid", message });
const notFound = (name: string) =>
  new MemoryError({ code: "not_found", message: `No note named ${name}.` });
const unavailable = (message: string) => new MemoryError({ code: "unavailable", message });

/**
 * Why an agent may not write memory now, or undefined when it may. Memory is reference data a
 * later thread trusts, so only a person's live, non-plan thread on this environment writes it;
 * subagents of such a thread may too (deep2 decision 8). A scope's own consolidation task is the
 * one unattended writer.
 */
export const memoryWriteRefusal = (
  agent: MemoryAgent,
  consolidationTaskId: ScheduledTaskId | undefined,
  consolidationTaskIds: ReadonlyArray<ScheduledTaskId> = [],
  scope: MemoryScopeId = GLOBAL_SCOPE,
): string | undefined => {
  if (agent.threadId === undefined) {
    return "Only an agent in an Onicode thread can save memory; outside agents can read and search it.";
  }
  if (agent.linked) {
    return "This thread was started through a linked environment, so it cannot change this environment's memory.";
  }
  if (agent.interactionMode === "plan") {
    return "Plan mode is read-only: memory cannot change until the plan is accepted.";
  }
  if (agent.workflowRun) {
    return "Workflow runs cannot change memory: nobody reviews what they would save.";
  }
  if (
    agent.scheduledTaskId !== undefined &&
    agent.humanSteered !== true &&
    agent.scheduledTaskId !== consolidationTaskId
  ) {
    if (consolidationTaskIds.includes(agent.scheduledTaskId)) {
      return scope === GLOBAL_SCOPE
        ? "A memory consolidation run changes only its own repository's notes; leave global notes as they are."
        : "This memory consolidation run is not this repository's task, so it cannot change these notes.";
    }
    return "Scheduled runs cannot change memory: nobody reviews what they would save. Only the repository's memory consolidation task can.";
  }
  return undefined;
};

interface ScreenedText {
  readonly title: string;
  readonly description: string;
  readonly body: string;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Invisible and bidi characters removed, sizes checked, secrets refused. */
export const screenNoteText = (input: {
  readonly title: string;
  readonly description: string;
  readonly body: string;
}): ScreenedText | string => {
  const title = singleLine(stripInvisible(input.title));
  const description = singleLine(stripInvisible(input.description));
  const body = stripInvisible(input.body).trim();
  if (title.length === 0) return "A note needs a title.";
  if (description.length === 0) return "A note needs a one-line description.";
  if (title.length > MEMORY_TITLE_MAX_LENGTH)
    return `The title is longer than ${MEMORY_TITLE_MAX_LENGTH} characters.`;
  if (description.length > MEMORY_DESCRIPTION_MAX_LENGTH)
    return `The description is longer than ${MEMORY_DESCRIPTION_MAX_LENGTH} characters.`;
  if (utf8Bytes(body) > MEMORY_BODY_MAX_BYTES)
    return `The body is larger than ${MEMORY_BODY_MAX_BYTES / 1024} KB. Keep notes short and link to files instead.`;
  const secret = findSecret(`${title}\n${description}\n${body}`);
  if (secret !== undefined) {
    return `The note holds what looks like ${secret}. Memory is not for secrets: store it with request_secret or the user's secret manager and save only where it lives.`;
  }
  return { title, description, body };
};

const summaryOf = (note: MemoryNote): MemoryNoteSummary => {
  const { body: _body, ...summary } = note;
  return { ...summary, sizeBytes: noteContentBytes(note) };
};

/** An agent's edit is not what the user confirmed. */
const unconfirmed = (note: MemoryNote): MemoryNote => {
  const { confirmed: _confirmed, ...rest } = note;
  return rest;
};

// NFC after dropping accents puts Hangul back together, so a syllable is one character.
// Stroke folding maps Vietnamese `đ`/`Đ` and similar stroked letters that NFKD leaves intact.
const foldedWords = (text: string) =>
  foldStrokeLetters(text.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase())
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);

/** Common 2-character function words (English + folded Vietnamese) excluded from short-token search. */
const SHORT_STOP_WORDS: ReadonlySet<string> = new Set([
  "is",
  "at",
  "to",
  "of",
  "in",
  "on",
  "an",
  "or",
  "be",
  "by",
  "we",
  "it",
  "if",
  "do",
  "no",
  "so",
  "up",
  "my",
  "me",
  "as",
  "us",
  "he",
  "am",
  // Vietnamese (after accent + stroke folding)
  "la",
  "va",
  "co",
  "ma",
  "da",
  "de",
  "ra",
  "vi",
]);

/**
 * The words a note search looks for: 3+ characters (minus stop words), 2-character CJK words,
 * and 2-character technical tokens (`PR`, `CI`, `UI`, `db`, `ts`, `go`, `id`, etc.) minus common
 * 2-char function words.
 */
export const noteSearchTokens = (query: string) => [
  ...new Set(
    foldedWords(query).filter((word) => {
      const length = Array.from(word).length;
      if (length >= 3) return !STOP_WORDS.has(word);
      if (length === 2) return hasCjkWord(word) || !SHORT_STOP_WORDS.has(word);
      return false;
    }),
  ),
];

const sharedPrefix = (left: string, right: string) => {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) {
    length += 1;
  }
  return length;
};

/** A word the token starts; a longer token also matches a word sharing most of its start. */
const wordMatches = (token: string, word: string) =>
  word.startsWith(token) ||
  (token.length >= 5 &&
    word.length >= 4 &&
    sharedPrefix(token, word) >= Math.max(4, Math.min(token.length, word.length) - 2));

interface NoteField {
  readonly words: ReadonlySet<string>;
  readonly text: string;
}

const noteField = (text: string): NoteField => {
  const words = foldedWords(text);
  return { words: new Set(words), text: words.join(" ") };
};

// Chinese and Japanese write no spaces and Korean attaches particles, so a CJK token is
// looked for anywhere in the field. 2-char non-CJK tokens match exact words only so `"pr"` does
// not match `"preview"` or `"process"`.
const holds = (field: NoteField, token: string) => {
  if (hasCjkWord(token)) return field.text.includes(token);
  if (Array.from(token).length <= 2) return field.words.has(token);
  for (const word of field.words) {
    if (wordMatches(token, word)) return true;
  }
  return false;
};

/**
 * A small scorer: a store of at most a few thousand notes needs no index. Ranks by how many of
 * the tokens a note holds, then by where (name and title, description, body).
 */
export const scoreNote = (
  note: Pick<MemoryNote, "name" | "title" | "description" | "body">,
  tokens: ReadonlyArray<string>,
): number => {
  if (tokens.length === 0) return 0;
  const head = noteField(`${note.name} ${note.title}`);
  const description = noteField(note.description);
  const body = noteField(note.body);
  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    const hit = holds(head, token) ? 3 : holds(description, token) ? 2 : holds(body, token) ? 1 : 0;
    if (hit > 0) matched += 1;
    score += hit;
  }
  return matched === 0 ? 0 : score + matched * 4;
};

/**
 * A file name for a note saved in Settings, which asks only for a title: its slug, or one made
 * from a hash of the title when it has no Latin letters or digits.
 */
const settingsNoteName = (title: string): string => {
  const slug = memoryNameFromText(title);
  if (slug !== undefined) return isReservedNoteName(slug) ? `${slug}-note` : slug;
  let hash = 0x811c9dc5;
  for (let index = 0; index < title.length; index += 1) {
    hash = Math.imul(hash ^ title.charCodeAt(index), 0x01000193) >>> 0;
  }
  return `note-${hash.toString(16).padStart(8, "0")}`;
};

/** `text` cut to `max` UTF-16 units without splitting a surrogate pair. */
const cutText = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

/**
 * A native memory file whole, or cut at a line to fit one note with a pointer to the file: Codex's
 * consolidated `MEMORY.md` and long Claude notes grow past a note's size, and dropping them would
 * lose that memory.
 */
const fitNativeBody = (contents: string, file: string): string => {
  if (utf8Bytes(contents.trim()) <= MEMORY_BODY_MAX_BYTES) return contents;
  const pointer = `\n\n(Cut to fit a note. The whole file is ${file}.)`;
  const budget = MEMORY_BODY_MAX_BYTES - utf8Bytes(pointer);
  const kept: Array<string> = [];
  let bytes = 0;
  for (const line of contents.split("\n")) {
    const size = utf8Bytes(line) + 1;
    if (bytes + size > budget) break;
    kept.push(line);
    bytes += size;
  }
  return `${kept.join("\n").trimEnd()}${pointer}`;
};

const storeFailure = (cause: { readonly message: string }) =>
  new MemoryError({ code: "unavailable", message: cause.message });

type MemoryAction = NonNullable<
  FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.memoryActions.attributes>["action"]
>;

type MemoryMetricScope = NonNullable<
  FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.memoryActions.attributes>["scope"]
>;

const metricScope = (scope: MemoryScopeId): MemoryMetricScope =>
  scope === GLOBAL_SCOPE ? "global" : "project";

const agentInputScope = (
  agent: MemoryAgent,
  choice: AgentScopeChoice | undefined,
): MemoryMetricScope | undefined =>
  choice !== undefined ? choice : agent.projectId === undefined ? "global" : undefined;

/**
 * Counts the operation by outcome. `unavailable` is the store failing, a bug rather than a
 * refusal, so it also goes to Sentry, grouped by the action.
 */
const measured =
  <Result = unknown>(
    action: MemoryAction,
    actor: "agent" | "user",
    options?: {
      readonly outcomeOf?: (result: Result) => "hit" | "empty";
      readonly scopeOf?: (result: Result) => MemoryMetricScope;
      readonly failureScope?: MemoryMetricScope | (() => MemoryMetricScope | undefined) | undefined;
    },
  ) =>
  <A extends Result, R>(effect: Effect.Effect<A, MemoryError, R>) =>
    effect.pipe(
      Effect.tap((result) => {
        const scope = options?.scopeOf?.(result);
        return FeatureMetrics.count(FeatureMetrics.memoryActions, {
          action,
          actor,
          outcome: options?.outcomeOf?.(result) ?? "ok",
          ...(scope === undefined ? {} : { scope }),
        });
      }),
      Effect.tapError((error) => {
        const failureScope =
          typeof options?.failureScope === "function"
            ? options.failureScope()
            : options?.failureScope;
        return Effect.andThen(
          error.code === "unavailable"
            ? Effect.logError(`MemoryError: memory ${action} failed`, { error })
            : Effect.void,
          FeatureMetrics.count(FeatureMetrics.memoryActions, {
            action,
            actor,
            outcome: "failed",
            errorCode: error.code,
            ...(failureScope === undefined ? {} : { scope: failureScope }),
          }),
        );
      }),
    );

/** Reads that degrade to nothing still report the store failing. */
const loggedStoreFailure =
  <A>(fallback: A) =>
  (error: MemoryStoreError) =>
    Effect.logError("MemoryStoreError: memory read failed", { error }).pipe(Effect.as(fallback));

export const make = Effect.gen(function* () {
  const store = yield* MemoryStore;
  const projects = yield* MemoryProjects;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instructions = yield* InstructionsService.InstructionsService;
  // Built above this layer (the orchestration runtime and settings); they reach it through the caller.
  const scheduledTaskService = Effect.serviceOption(ScheduledTasks.ScheduledTaskService);
  const profileSyncService = Effect.serviceOption(ProfileSyncService.ProfileSyncService);
  const serverSettings = Effect.serviceOption(ServerSettings.ServerSettingsService);
  const threadLaunchService = Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const projectionStore = Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const idAllocator = Effect.serviceOption(IdAllocator.IdAllocatorV2);

  const turnWrites = new Map<string, number>();
  const shownSuggestions = new Set<MemoryScopeId>();
  const tidyRuns = new Map<
    ThreadId,
    {
      readonly scope: MemoryScopeId;
      readonly turnKey: string | undefined;
      readonly runId: RunId | undefined;
    }
  >();
  type ActiveTidyEntry = { readonly threadId: ThreadId; readonly runId: RunId | undefined };
  const activeTidyByScope = new Map<MemoryScopeId, Array<ActiveTidyEntry>>();
  const recordActiveTidy = (scope: MemoryScopeId, entry: ActiveTidyEntry) => {
    const existing = activeTidyByScope.get(scope) ?? [];
    const next = existing.filter((item) => item.threadId !== entry.threadId);
    next.push(entry);
    activeTidyByScope.set(scope, next);
  };
  const removeActiveTidy = (scope: MemoryScopeId, threadId: ThreadId) => {
    const existing = activeTidyByScope.get(scope);
    if (existing === undefined) return;
    const next = existing.filter((item) => item.threadId !== threadId);
    if (next.length === 0) activeTidyByScope.delete(scope);
    else activeTidyByScope.set(scope, next);
  };
  const execWrites = new Map<string, Array<MemoryWriteRef>>();
  const claudeDirs = new Map<string, string | undefined>();
  // Native memory directories by the modification time they were last imported at.
  const importedAt = new Map<string, number>();
  const scopeLocks = new Map<MemoryScopeId, Semaphore.Semaphore>();
  /** One check-then-write per scope at a time; the store's own lock covers a single file change. */
  const serialized =
    (scope: MemoryScopeId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      let lock = scopeLocks.get(scope);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        scopeLocks.set(scope, lock);
      }
      return lock.withPermits(1)(effect);
    };

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const currentProfileMemberId = Effect.gen(function* () {
    const sync = yield* profileSyncService;
    if (Option.isNone(sync)) return undefined;
    const identity = yield* sync.value.profileIdentity().pipe(Effect.orElseSucceed(() => null));
    return identity?.memberId ?? undefined;
  });

  const succeededTaskLastRunAt = (
    task: Pick<ScheduledTask, "lastRunAt" | "lastRunStatus">,
  ): string | undefined =>
    task.lastRunStatus === "succeeded" &&
    typeof task.lastRunAt === "string" &&
    task.lastRunAt.length > 0
      ? task.lastRunAt
      : undefined;

  const scheduledTaskOverview = Effect.gen(function* () {
    const tasksOpt = yield* scheduledTaskService;
    if (Option.isNone(tasksOpt)) return undefined;
    const tasks = tasksOpt.value;
    const listed = yield* tasks.list().pipe(Effect.option);
    if (Option.isNone(listed)) {
      return {
        tasks,
        enabled: undefined,
        lastRunById: new Map<string, string>(),
        missingGateIds: new Set<string>(),
      };
    }
    const enabled = new Set<string>();
    const lastRunById = new Map<string, string>();
    const missingGateIds = new Set<string>();
    for (const task of listed.value.tasks) {
      if (task.enabled) enabled.add(task.id);
      const succeededAt = succeededTaskLastRunAt(task);
      if (succeededAt !== undefined) {
        lastRunById.set(task.id, succeededAt);
      }
      if (
        task.schedule !== undefined &&
        task.schedule.type !== "webhook" &&
        (task.gateScript === undefined || task.gateScript.trim().length === 0)
      ) {
        missingGateIds.add(task.id);
      }
    }
    return { tasks, enabled, lastRunById, missingGateIds };
  });

  const updateTidyState = (
    key: string,
    update: (current: MemoryTidyState | undefined) => MemoryTidyState,
  ) =>
    store
      .updateConfig((config) => ({
        ...config,
        tidy: { ...config.tidy, [key]: update(config.tidy?.[key]) },
      }))
      .pipe(Effect.mapError(storeFailure));

  const markConsolidationRunObserved = Effect.fnUntraced(function* (
    scope: MemoryScopeId,
    options?: {
      readonly label?: string;
      readonly notes?: ReadonlyArray<MemoryNote>;
      readonly globalNotes?: ReadonlyArray<MemoryNote>;
      readonly runAt?: string;
    },
  ) {
    const key = repoKeyOf(scope);
    if (key === undefined) return;
    const at = options?.runAt ?? (yield* now);
    shownSuggestions.delete(scope);
    const nextConfig = yield* updateTidyState(key, (current) => {
      const { lastShownAt: _shown, ...rest } = current ?? {};
      const lastRunAt = maxIso(rest.lastRunAt, at);
      return { ...rest, ...(lastRunAt === undefined ? {} : { lastRunAt }) };
    }).pipe(Effect.orElseSucceed((): MemoryConfig | undefined => undefined));
    yield* store.syncConsolidationGate(scope, {
      ...(options?.label === undefined ? {} : { label: options.label }),
      ...(options?.notes === undefined ? {} : { notes: options.notes }),
      ...(options?.globalNotes === undefined ? {} : { globalNotes: options.globalNotes }),
      ...(nextConfig === undefined ? {} : { config: nextConfig }),
      taskLastRunAt: at,
    });
  });

  const recordScopeMutationForTidy = Effect.fnUntraced(function* (
    scope: MemoryScopeId,
    options: { readonly isConsolidationRun?: boolean; readonly noteDeleted?: boolean } = {},
  ) {
    const key = repoKeyOf(scope);
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    if (key === undefined) {
      for (const repoKey of Object.keys(config.consolidation ?? {})) {
        yield* store.syncConsolidationGate(repoScope(repoKey), { config });
      }
      return;
    }
    const hasConsolidation = config.consolidation?.[key] !== undefined;
    const hasTidyRecord = config.tidy?.[key] !== undefined;
    let nextConfig = config;
    if (options.isConsolidationRun === true) {
      const at = yield* now;
      shownSuggestions.delete(scope);
      nextConfig = yield* updateTidyState(key, (current) => {
        const { lastShownAt: _shown, ...rest } = current ?? {};
        return { ...rest, lastRunAt: at };
      }).pipe(Effect.orElseSucceed(() => config));
    } else if (options.noteDeleted === true && (hasConsolidation || hasTidyRecord)) {
      const at = yield* now;
      nextConfig = yield* updateTidyState(key, (current) => ({
        ...current,
        lastNoteChangeAt: at,
      })).pipe(Effect.orElseSucceed(() => config));
    }
    if (hasConsolidation) {
      yield* store.syncConsolidationGate(scope, { config: nextConfig });
    }
  });

  const claudeDirFor = Effect.fn("MemoryService.claudeDirFor")(function* (workspaceRoot: string) {
    if (claudeDirs.has(workspaceRoot)) return claudeDirs.get(workspaceRoot);
    const dir = yield* projects.claudeMemoryDirectory(workspaceRoot);
    claudeDirs.set(workspaceRoot, dir);
    return dir;
  });

  const readDirNotes = Effect.fn("MemoryService.readDirNotes")(function* (
    dir: string,
    writer: MemoryNote["writer"],
  ) {
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const notes: Array<MemoryNote> = [];
    for (const entry of entries) {
      const stem = entry.slice(0, -".md".length);
      if (!entry.endsWith(".md") || isReservedNoteName(stem) || entry.startsWith(".")) continue;
      const file = path.join(dir, entry);
      const contents = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) continue;
      const note = parseNote(contents, memoryNameFromText(stem) ?? "note", { writer });
      // Native notes have no size limits; they are cut to fit like Codex's, never dropped.
      notes.push({
        ...note,
        title: cutText(note.title, MEMORY_TITLE_MAX_LENGTH),
        description: cutText(note.description, MEMORY_DESCRIPTION_MAX_LENGTH),
        body: fitNativeBody(note.body, file),
      });
    }
    return notes.sort(byNewest);
  });

  /**
   * Copies a native memory's notes into `scope`, once each: a note already there, or deleted
   * there, stays as Onicode has it. Re-reads the directory only when its listing changes.
   */
  const importNative = Effect.fn("MemoryService.importNative")(function* (
    source: "claude" | "codex",
    dir: string,
    scope: MemoryScopeId,
    readNotes: () => Effect.Effect<ReadonlyArray<MemoryNote>>,
  ) {
    const mtime = yield* fs.stat(dir).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => undefined),
    );
    const key = `${scope}\n${dir}`;
    if (mtime === undefined || importedAt.get(key) === mtime) return;
    yield* serialized(scope)(
      Effect.gen(function* () {
        // A turn and Settings can both start the same import; the second finds it done.
        if (importedAt.get(key) === mtime) return;
        const candidates = yield* readNotes();
        // A store that cannot be listed would look empty, and the import would write over live
        // notes and bring back deleted ones; try again next time instead.
        const stored = yield* Effect.all([store.notes(scope), store.knownNames(scope)]).pipe(
          Effect.map(([live, names]) => ({ count: live.length, known: new Set(names) })),
          Effect.catch((error) =>
            Effect.logError("MemoryStoreError: memory import could not read the store", {
              error,
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (stored === undefined) return;
        const { known } = stored;
        let count = stored.count;
        const at = yield* now;
        const batch: Array<MemoryNote> = [];
        for (const note of candidates) {
          if (
            known.has(note.name) ||
            isReservedNoteName(note.name) ||
            count >= MEMORY_NOTES_PER_SCOPE_MAX
          ) {
            continue;
          }
          const screened = screenNoteText({
            title: note.title,
            description: note.description.length > 0 ? note.description : note.title,
            body: note.body,
          });
          if (typeof screened === "string") {
            yield* Effect.logWarning("memory import skipped a note", {
              source,
              name: note.name,
              reason: screened,
            });
            continue;
          }
          batch.push({ ...note, ...screened, createdAt: note.createdAt ?? at, updatedAt: at });
          known.add(note.name);
          count += 1;
        }
        const failures = yield* store
          .writeMany(scope, batch, "import")
          .pipe(
            Effect.catch((error) =>
              Effect.succeed(batch.map((note) => ({ name: note.name, error }))),
            ),
          );
        if (failures.length > 0) {
          yield* Effect.logError("MemoryStoreError: memory import failed", {
            names: failures.map((failure) => failure.name),
            error: failures[0]?.error,
          });
        }
        const failed = failures.length;
        const imported = batch.length - failed;
        yield* Effect.annotateCurrentSpan({
          "memory.import.candidates": candidates.length,
          "memory.import.imported": imported,
          "memory.import.failed": failed,
        });
        if (imported > 0) {
          yield* FeatureMetrics.count(
            FeatureMetrics.memoryActions,
            { action: "import", outcome: "ok", source, scope: metricScope(scope) },
            imported,
          );
          yield* recordScopeMutationForTidy(scope);
        }
        if (failed > 0) {
          yield* FeatureMetrics.count(
            FeatureMetrics.memoryActions,
            {
              action: "import",
              outcome: "failed",
              source,
              scope: metricScope(scope),
              errorCode: "unavailable",
            },
            failed,
          );
        }
        // A note that failed to save is tried again next time.
        if (failed === 0) importedAt.set(key, mtime);
      }),
    );
  });

  const codexNotes = Effect.fn("MemoryService.codexNotes")(function* (dir: string) {
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const notes: Array<MemoryNote> = [];
    for (const entry of entries.toSorted()) {
      // Raw extractions are what Codex consolidates; its summaries are the memory.
      if (!entry.endsWith(".md") || entry === "raw_memories.md" || entry.startsWith(".")) continue;
      const contents = yield* fs
        .readFileString(path.join(dir, entry))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) continue;
      const stem = entry.slice(0, -".md".length);
      const lines = stripInvisible(contents).split("\n");
      const heading = lines.find((line) => /^#\s/.test(line))?.replace(/^#+\s*/, "");
      const first = lines.find((line) => line.trim().length > 0 && !/^#/.test(line));
      notes.push({
        name: memoryNameFromText(`codex ${stem}`) ?? "codex-memory",
        type: "reference",
        title: cutText(singleLine(heading ?? `Codex ${stem}`), MEMORY_TITLE_MAX_LENGTH),
        description: cutText(
          singleLine(first ?? `Codex memory file ${entry}`),
          MEMORY_DESCRIPTION_MAX_LENGTH,
        ),
        writer: "import:codex",
        body: fitNativeBody(contents, path.join(dir, entry)),
      });
    }
    return notes;
  });

  const importCodex = Effect.gen(function* () {
    const dir = yield* projects.codexMemoryDirectory;
    yield* importNative("codex", dir, GLOBAL_SCOPE, () => codexNotes(dir));
  }).pipe(Effect.withSpan("MemoryService.importCodex"));

  /** A project's scope, moving its notes from the `local:` scope once its repository has a remote. */
  const projectScope = Effect.fn("MemoryService.projectScope")(function* (projectId: ProjectId) {
    const resolved = yield* projects.scopeOf(projectId);
    if (resolved === undefined) {
      return yield* invalid("That project no longer exists.");
    }
    return yield* prepareScope(resolved);
  });

  /**
   * Restores a remembered repository scope ONLY when `found.reason === "unresolved"` and the root
   * was previously bound or standalone. Never overrides `"unlinked"` or fail-closed `"unbound"`.
   */
  const lastKnownScope = (found: ProjectMemoryScope, config: MemoryConfig): ProjectMemoryScope => {
    if (found.reason !== "unresolved") return found;
    const root = repoKeyOf(found.localScope);
    const known = root === undefined ? undefined : config.roots?.[root];
    if (found.scope !== found.localScope || known === undefined) return found;
    if (known.key.startsWith("local:")) return found;
    if (known.reason !== undefined && known.reason !== "bound" && known.reason !== "standalone") {
      return found;
    }
    const { unresolved: _unresolved, ...rest } = found;
    return {
      ...rest,
      scope: repoScope(known.key),
      label: known.label,
      reason: known.reason ?? "standalone",
    };
  };

  const RECALL_PROJECTS_TTL_MS = 30_000;
  const recallProjectsCache = new Map<
    MemoryScopeId,
    { readonly projectIds: ReadonlyArray<ProjectId>; readonly expiresAt: number }
  >();
  // Deferred gateScript rewrites when rekey ran outside a context carrying ScheduledTaskService.
  const pendingGateScriptRekeys = new Map<
    MemoryScopeId,
    { readonly taskId: ScheduledTaskId; readonly label?: string }
  >();

  const syncRekeyedConsolidationTask = Effect.fnUntraced(function* (
    to: MemoryScopeId,
    taskId: ScheduledTaskId,
    label?: string,
    options?: { readonly onlyWhenMissing?: boolean },
  ) {
    const tasksOpt = yield* scheduledTaskService;
    if (Option.isNone(tasksOpt)) {
      if (options?.onlyWhenMissing !== true) {
        pendingGateScriptRekeys.set(to, {
          taskId,
          ...(label === undefined ? {} : { label }),
        });
      }
      return;
    }
    const tasks = tasksOpt.value;
    const listed = yield* tasks.list().pipe(Effect.option);
    if (Option.isNone(listed)) {
      if (options?.onlyWhenMissing !== true) {
        pendingGateScriptRekeys.set(to, {
          taskId,
          ...(label === undefined ? {} : { label }),
        });
      }
      return;
    }
    const existing = listed.value.tasks.find((task) => task.id === taskId);
    if (existing === undefined) {
      pendingGateScriptRekeys.delete(to);
      return;
    }
    const nextGateScript = consolidationGateScript(
      store.consolidationGateFile(to),
      yield* HostProcess.isWindows,
    );
    const needsUpdate =
      existing.schedule !== undefined &&
      existing.schedule.type !== "webhook" &&
      (options?.onlyWhenMissing === true
        ? existing.gateScript === undefined || existing.gateScript.trim().length === 0
        : existing.gateScript !== nextGateScript);
    if (needsUpdate) {
      const updated = yield* tasks
        .upsert(
          {
            id: existing.id,
            requireExisting: true,
            title: existing.title,
            prompt: existing.prompt,
            enabled: existing.enabled,
            schedule: existing.schedule,
            projectId: existing.projectId,
            ...(existing.threadMode === undefined ? {} : { threadMode: existing.threadMode }),
            workspaceStrategy: existing.workspaceStrategy,
            modelSelection: existing.modelSelection,
            runtimeMode: existing.runtimeMode,
            interactionMode: existing.interactionMode,
            gateScript: nextGateScript,
            createdBy: existing.createdBy,
            creationSource: existing.creationSource,
          },
          { keepWorkspace: true, keepModelSelection: true },
        )
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logError("memory could not update consolidation gateScript", {
              taskId: existing.id,
              scope: to,
              error,
            }).pipe(Effect.as(false)),
          ),
        );
      if (!updated) {
        if (options?.onlyWhenMissing !== true) {
          pendingGateScriptRekeys.set(to, {
            taskId,
            ...(label === undefined ? {} : { label }),
          });
        }
        return;
      }
    }
    pendingGateScriptRekeys.delete(to);
    yield* store.syncConsolidationGate(to, {
      ...(label === undefined ? {} : { label }),
      taskLastRunAt: succeededTaskLastRunAt(existing) ?? null,
    });
  });

  const flushPendingGateScriptRekeys = Effect.gen(function* () {
    if (pendingGateScriptRekeys.size === 0) return;
    for (const [scope, pending] of Array.from(pendingGateScriptRekeys.entries())) {
      yield* syncRekeyedConsolidationTask(scope, pending.taskId, pending.label);
    }
  });

  if (store.registerRekeyListener !== undefined) {
    yield* store.registerRekeyListener(({ from, to, label, movedTaskId }) =>
      Effect.gen(function* () {
        shownSuggestions.delete(from);
        shownSuggestions.delete(to);
        pendingGateScriptRekeys.delete(from);
        recallProjectsCache.clear();
        if (movedTaskId !== undefined) {
          yield* syncRekeyedConsolidationTask(to, movedTaskId, label);
        }
      }),
    );
  }

  const stickyScope = Effect.fn("MemoryService.stickyScope")(function* (found: ProjectMemoryScope) {
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    const root = repoKeyOf(found.localScope);
    const key = repoKeyOf(found.scope);
    if (
      root === undefined ||
      key === undefined ||
      found.scope === found.localScope ||
      (found.reason !== "bound" && found.reason !== "standalone")
    ) {
      return lastKnownScope(found, config);
    }
    // A root behind a symlink resolves to the link itself once its target is gone, as when a
    // volume is unmounted; the repository is kept under both.
    const roots = [...new Set([root, `local:${path.resolve(found.workspaceRoot)}`])];
    const stale = roots.some((entry) => {
      const known = config.roots?.[entry];
      return (
        known === undefined ||
        known.key !== key ||
        known.label !== found.label ||
        known.reason !== found.reason
      );
    });
    if (stale) {
      const known = { key, label: found.label, reason: found.reason };
      recallProjectsCache.clear();
      yield* store
        .updateConfig((current) => ({
          ...current,
          roots: { ...current.roots, ...Object.fromEntries(roots.map((alias) => [alias, known])) },
        }))
        .pipe(
          Effect.catch((error) =>
            Effect.logError("MemoryStoreError: memory could not record a repository", { error }),
          ),
        );
    }
    return found;
  });

  const prepareScope = Effect.fn("MemoryService.prepareScope")(function* (
    found: ProjectMemoryScope,
  ) {
    const resolved = yield* stickyScope(found);
    // Its repository is unknown: create and import nothing into a scope that may not be its own.
    if (resolved.unresolved === true) return resolved;
    if (resolved.localScope !== resolved.scope) {
      recallProjectsCache.clear();
      const displaced = yield* store
        .rekey(resolved.localScope, { scope: resolved.scope, label: resolved.label })
        .pipe(Effect.mapError(storeFailure));
      for (const [tid, entry] of tidyRuns.entries()) {
        if (entry.scope === resolved.localScope) {
          tidyRuns.set(tid, { ...entry, scope: resolved.scope });
        }
      }
      const activeLocal = activeTidyByScope.get(resolved.localScope);
      if (activeLocal !== undefined) {
        activeTidyByScope.delete(resolved.localScope);
        for (const entry of activeLocal) {
          recordActiveTidy(resolved.scope, entry);
        }
      }
      const tasks = yield* scheduledTaskService;
      if (displaced !== undefined && Option.isSome(tasks)) {
        yield* tasks.value
          .delete({ id: displaced })
          .pipe(
            Effect.catch((error) =>
              Effect.logError("memory could not delete a replaced consolidation task", { error }),
            ),
          );
      }
    }
    yield* store
      .ensureScope({ scope: resolved.scope, label: resolved.label })
      .pipe(Effect.mapError(storeFailure));
    const claudeDir = yield* claudeDirFor(resolved.workspaceRoot);
    if (claudeDir !== undefined) {
      yield* importNative("claude", claudeDir, resolved.scope, () =>
        readDirNotes(claudeDir, "import:claude"),
      );
    }
    return resolved;
  });

  const writableScope = (resolved: ProjectMemoryScope) =>
    resolved.unresolved === true
      ? Effect.fail(
          refused(
            "This project's folder is missing, so its repository's memory cannot be found. Try again once the folder is back; use scope `global` only for a preference that holds everywhere.",
          ),
        )
      : Effect.succeed(resolved.scope);

  const agentScope = Effect.fn("MemoryService.agentScope")(function* (
    agent: MemoryAgent,
    choice: AgentScopeChoice | undefined,
  ) {
    if (choice === "global" || (choice === undefined && agent.projectId === undefined)) {
      return GLOBAL_SCOPE;
    }
    if (agent.projectId === undefined) {
      return yield* invalid("This caller has no project; save with scope `global`.");
    }
    return yield* writableScope(yield* projectScope(agent.projectId));
  });

  /**
   * An existing note's scope for mutations: omitting `scope` in a project thread targets only
   * that project so a repo edit cannot silently alter or delete a global note.
   */
  const agentNoteScope = Effect.fn("MemoryService.agentNoteScope")(function* (
    agent: MemoryAgent,
    choice: AgentScopeChoice | undefined,
    name: string,
    onScope?: (scope: MemoryMetricScope) => void,
  ) {
    if (choice !== undefined || agent.projectId === undefined) {
      const scope = yield* agentScope(agent, choice);
      const resolvedMetricScope = metricScope(scope);
      onScope?.(resolvedMetricScope);
      yield* Effect.annotateCurrentSpan({ "memory.scope": resolvedMetricScope });
      return scope;
    }
    onScope?.("project");
    const resolved = yield* projectScope(agent.projectId);
    const has = (scope: MemoryScopeId) =>
      store.read(scope, name).pipe(
        Effect.map((note) => note !== undefined),
        Effect.mapError(storeFailure),
      );
    // Its project's notes come first, so with them unknown the name cannot be placed.
    const scope = yield* writableScope(resolved);
    if (yield* has(scope)) {
      yield* Effect.annotateCurrentSpan({ "memory.scope": "project" });
      return scope;
    }
    if (yield* has(GLOBAL_SCOPE)) {
      onScope?.("global");
      yield* Effect.annotateCurrentSpan({ "memory.scope": "global" });
      const { refusal } = yield* writePolicyFor(agent, GLOBAL_SCOPE);
      if (refusal !== undefined) return yield* refused(refusal);
      return yield* invalid(
        `"${name}" is a global note shared across every repository. Pass \`scope: "global"\` explicitly to change or delete it.`,
      );
    }
    yield* Effect.annotateCurrentSpan({ "memory.scope": "project" });
    return scope;
  });

  /** A scope lookup that degrades to none, logging a store failure. */
  const scopeOrNone = (projectId: ProjectId) =>
    projectScope(projectId).pipe(
      Effect.catch((error) =>
        (error.code === "unavailable"
          ? Effect.logError("MemoryError: memory could not resolve the project's scope", { error })
          : Effect.void
        ).pipe(Effect.as(undefined)),
      ),
    );

  const indexFor = Effect.fn("MemoryService.indexFor")(function* (
    projectId: ProjectId,
    driver?: string,
    conversation?: MemoryConversation,
  ) {
    yield* importCodex;
    const resolved = yield* scopeOrNone(projectId);
    const repoNotes =
      resolved === undefined
        ? []
        : yield* store.notes(resolved.scope).pipe(Effect.catch(loggedStoreFailure([])));
    const globalNotes = yield* store.notes(GLOBAL_SCOPE).pipe(Effect.catch(loggedStoreFailure([])));
    if (resolved !== undefined) {
      const key = repoKeyOf(resolved.scope);
      const config =
        key === undefined
          ? undefined
          : yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
      const configured = key === undefined ? undefined : config?.consolidation?.[key];
      if (configured !== undefined) {
        yield* flushPendingGateScriptRekeys;
        let isConsolidationTurn =
          conversation !== undefined &&
          tidyRuns.get(conversation.threadId)?.scope === resolved.scope;
        if (!isConsolidationTurn && conversation !== undefined) {
          const projections = yield* projectionStore;
          if (Option.isSome(projections)) {
            const shell = yield* projections.value
              .getThreadShell(conversation.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            const runId = shell?.activeRunId ?? shell?.latestRunId ?? null;
            if (runId !== null) {
              const prompt = yield* projections.value
                .getRunMessage(conversation.threadId, runId)
                .pipe(Effect.orElseSucceed(() => undefined));
              isConsolidationTurn = prompt?.scheduledTaskId === configured;
            }
          }
        }
        if (isConsolidationTurn) {
          yield* markConsolidationRunObserved(resolved.scope, {
            label: resolved.label,
            notes: repoNotes,
            globalNotes,
          });
        } else {
          const taskOverview = yield* scheduledTaskOverview;
          if (taskOverview?.missingGateIds.has(configured)) {
            yield* syncRekeyedConsolidationTask(resolved.scope, configured, resolved.label, {
              onlyWhenMissing: true,
            });
          }
          if (
            yield* fs
              .exists(store.consolidationGateFile(resolved.scope))
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            const taskLastRunAt = taskOverview?.lastRunById.get(configured);
            const recordedLastRunAt =
              key === undefined ? undefined : config?.tidy?.[key]?.lastRunAt;
            if (
              taskLastRunAt !== undefined &&
              (recordedLastRunAt === undefined || taskLastRunAt > recordedLastRunAt)
            ) {
              yield* markConsolidationRunObserved(resolved.scope, {
                label: resolved.label,
                notes: repoNotes,
                globalNotes,
                runAt: taskLastRunAt,
              });
            }
          }
        }
      }
    }
    const today = utcDayKey(yield* Clock.currentTimeMillis);
    const repoUsage =
      resolved === undefined
        ? undefined
        : priorDayUsageCounts(
            yield* store.usage(resolved.scope).pipe(Effect.orElseSucceed(() => ({}))),
            today,
          );
    const globalUsage = priorDayUsageCounts(
      yield* store.usage(GLOBAL_SCOPE).pipe(Effect.orElseSucceed(() => ({}))),
      today,
    );
    // ISO strings in UTC compare in time order.
    const startedAt =
      conversation === undefined ? undefined : DateTime.formatIso(conversation.startedAt);
    const built = buildTurnMemoryIndex(
      `This repository${resolved === undefined ? "" : ` (${singleLine(resolved.label)})`}`,
      repoNotes,
      globalNotes,
      {
        changed: (note) =>
          startedAt !== undefined &&
          note.originThreadId !== conversation?.threadId &&
          (note.updatedAt ?? note.createdAt ?? "") > startedAt,
        ...(repoUsage === undefined ? {} : { repoUsage }),
        globalUsage,
      },
    );
    // Delivery fences and escapes it as `<external_onicode_memory>` (provider-core externalContext).
    const index = `${MEMORY_INDEX_HEADER}\n\n${built.body.length === 0 ? "No notes yet." : built.body}`;
    const bytes = FeatureMetrics.utf8Bytes(index);
    const headerBytes = FeatureMetrics.utf8Bytes(MEMORY_INDEX_HEADER);
    yield* Effect.annotateCurrentSpan({
      "memory.index.bytes": bytes,
      "memory.index.notes": repoNotes.length + globalNotes.length,
    });
    // Adapters send it again only when it changed; this is its size on every turn that asks.
    yield* FeatureMetrics.sample(FeatureMetrics.contextBytes, bytes, {
      ...(driver === undefined ? {} : { provider: FeatureMetrics.providerKind(driver) }),
      part: "memory_index",
    });
    yield* FeatureMetrics.sample(FeatureMetrics.memoryIndexBytes, headerBytes, { part: "header" });
    yield* FeatureMetrics.sample(FeatureMetrics.memoryIndexBytes, built.partBytes.preferences, {
      part: "preferences",
    });
    yield* FeatureMetrics.sample(FeatureMetrics.memoryIndexBytes, built.partBytes.facts, {
      part: "facts",
    });
    yield* FeatureMetrics.sample(FeatureMetrics.memoryIndexBytes, built.partBytes.tail, {
      part: "tail",
    });
    return index;
  });

  /** The scope's own consolidation task, and every repository's. */
  const consolidationTasks = Effect.fn("MemoryService.consolidationTasks")(function* (
    scope: MemoryScopeId,
  ) {
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    const key = repoKeyOf(scope);
    return {
      own: key === undefined ? undefined : config.consolidation?.[key],
      all: Object.values(config.consolidation ?? {}),
    };
  });

  const countWrite = (turnKey: string, delta: number) => {
    const count = Math.max((turnWrites.get(turnKey) ?? 0) + delta, 0);
    turnWrites.delete(turnKey);
    turnWrites.set(turnKey, count);
    // Turns end without telling memory; keep the newest few hundred counters.
    if (turnWrites.size > 512) {
      const oldest = turnWrites.keys().next().value;
      if (oldest !== undefined) turnWrites.delete(oldest);
    }
  };

  /** Evaluates whether `agent` may write `scope` and whether it is a consolidation run. */
  const writePolicyFor = Effect.fn("MemoryService.writePolicyFor")(function* (
    agent: MemoryAgent,
    scope: MemoryScopeId,
  ) {
    const tasks = yield* consolidationTasks(scope);
    const consolidation = tasks.own;
    const directRefusal = memoryWriteRefusal(agent, consolidation, tasks.all, scope);
    if (directRefusal !== undefined) {
      return { refusal: directRefusal, isConsolidationRun: false };
    }
    const tidyRun = agent.threadId === undefined ? undefined : tidyRuns.get(agent.threadId);
    const isActiveTidyTurn =
      tidyRun !== undefined &&
      (tidyRun.turnKey === undefined ||
        agent.turnKey === undefined ||
        agent.turnKey === tidyRun.turnKey);
    if (isActiveTidyTurn && agent.humanSteered !== true && tidyRun.scope !== scope) {
      return {
        refusal:
          scope === GLOBAL_SCOPE
            ? "A memory consolidation run changes only its own repository's notes; leave global notes as they are."
            : "This memory consolidation run is not this repository's task, so it cannot change these notes.",
        isConsolidationRun: false,
      };
    }
    const isConsolidationRun =
      (consolidation !== undefined && agent.scheduledTaskId === consolidation) ||
      (isActiveTidyTurn && tidyRun.scope === scope);
    return { refusal: undefined, isConsolidationRun };
  });

  /**
   * Runs an agent's change under the scope's lock once the agent may write, counting it against
   * the turn's cap up front so parallel calls from one script cannot pass the cap together.
   */
  const agentWrite = <A>(
    agent: MemoryAgent,
    scope: MemoryScopeId,
    change: Effect.Effect<A, MemoryError>,
    options: { readonly noteDeleted?: boolean } = {},
  ) =>
    serialized(scope)(
      Effect.gen(function* () {
        const { refusal, isConsolidationRun } = yield* writePolicyFor(agent, scope);
        if (refusal !== undefined) return yield* refused(refusal);
        const turnKey = agent.turnKey;
        if (turnKey === undefined) {
          const result = yield* change;
          yield* recordScopeMutationForTidy(scope, {
            isConsolidationRun,
            ...(options.noteDeleted === true ? { noteDeleted: true } : {}),
          });
          return result;
        }
        const writeKey = `${turnKey}:${scope}`;
        const cap = isConsolidationRun ? CONSOLIDATION_WRITES_PER_TURN : WRITES_PER_TURN;
        if ((turnWrites.get(writeKey) ?? 0) >= cap) {
          return yield* new MemoryError({
            code: "limit",
            message: `This turn already changed ${cap} notes. Finish the turn; save more in a later one.`,
          });
        }
        countWrite(writeKey, 1);
        const result = yield* change.pipe(
          Effect.onError(() => Effect.sync(() => countWrite(writeKey, -1))),
        );
        yield* recordScopeMutationForTidy(scope, {
          isConsolidationRun,
          ...(options.noteDeleted === true ? { noteDeleted: true } : {}),
        });
        return result;
      }),
    );

  /** `saved`: a save or update, which the script's transcript row offers to undo. */
  const recordWrite = (agent: MemoryAgent, ref: MemoryWriteRef, saved = true) => {
    if (agent.execId === undefined || !saved) return;
    const writes = execWrites.get(agent.execId) ?? [];
    const index = writes.findIndex((write) => write.scope === ref.scope && write.name === ref.name);
    const first = writes[index];
    if (first === undefined) {
      writes.push(ref);
    } else {
      // One Undo per note returns it to its state before the script: the first write's revision,
      // checked against the last write's time.
      const { revisionId: _later, ...latest } = ref;
      writes[index] = {
        ...latest,
        created: first.created,
        ...(first.revisionId === undefined ? {} : { revisionId: first.revisionId }),
      };
    }
    execWrites.set(agent.execId, writes);
    if (execWrites.size > 256) {
      const oldest = execWrites.keys().next().value;
      if (oldest !== undefined) execWrites.delete(oldest);
    }
  };

  const screen = (input: Parameters<typeof screenNoteText>[0]) => {
    const screened = screenNoteText(input);
    return typeof screened === "string" ? Effect.fail(invalid(screened)) : Effect.succeed(screened);
  };

  const validName = (name: string) =>
    !MEMORY_NAME_PATTERN.test(name)
      ? Effect.fail(invalid("A note name is lowercase letters, digits and dashes, at most 64."))
      : isReservedNoteName(name)
        ? Effect.fail(invalid("The name `memory` belongs to the index file; choose another name."))
        : Effect.succeed(name);

  const agentSave = Effect.fn("MemoryService.agentSave")(
    function* (agent: MemoryAgent, input: AgentSaveInput) {
      const scope = yield* agentScope(agent, input.scope);
      return yield* agentWrite(
        agent,
        scope,
        Effect.gen(function* () {
          const text = yield* screen({
            title: input.title ?? input.name ?? "",
            description: input.description,
            body: input.body,
          });
          const derived = input.name ?? memoryNameFromText(text.title);
          if (derived === undefined) {
            return yield* invalid(
              "This title gives no file name; pass `name` (lowercase letters, digits and dashes).",
            );
          }
          const name = yield* validName(derived);
          const notes = yield* store.notes(scope).pipe(Effect.mapError(storeFailure));
          if (notes.some((note) => note.name === name)) {
            return yield* new MemoryError({
              code: "conflict",
              message: `A note named ${name} exists. Read it, then change it with oni.memory.update, or save under another name.`,
            });
          }
          if (notes.length >= MEMORY_NOTES_PER_SCOPE_MAX) {
            return yield* new MemoryError({
              code: "limit",
              message: `This scope holds ${MEMORY_NOTES_PER_SCOPE_MAX} notes. Merge or delete some before saving more.`,
            });
          }
          const at = yield* now;
          const result = yield* store
            .write(
              scope,
              {
                name,
                type: input.type,
                ...text,
                writer: "agent",
                ...(agent.threadId === undefined ? {} : { originThreadId: agent.threadId }),
                ...(agent.providerInstanceId === undefined
                  ? {}
                  : { provider: agent.providerInstanceId }),
                createdAt: at,
                updatedAt: at,
              },
              "save",
            )
            .pipe(Effect.mapError(storeFailure));
          const ref = { scope, name, ...result, updatedAt: at } satisfies MemoryWriteRef;
          recordWrite(agent, ref);
          return ref;
        }),
      );
    },
    (effect, agent: MemoryAgent, input: AgentSaveInput) =>
      measured("save", "agent", {
        scopeOf: (ref: MemoryWriteRef) => metricScope(ref.scope),
        failureScope: agentInputScope(agent, input.scope) ?? "project",
      })(effect),
  );

  const agentUpdate = Effect.fn("MemoryService.agentUpdate")(function* (
    agent: MemoryAgent,
    input: AgentUpdateInput,
  ) {
    let attemptedScope = agentInputScope(agent, input.scope);
    return yield* Effect.gen(function* () {
      const scope = yield* agentNoteScope(agent, input.scope, input.name, (resolvedScope) => {
        attemptedScope = resolvedScope;
      });
      return yield* agentWrite(
        agent,
        scope,
        Effect.gen(function* () {
          const current = yield* store.read(scope, input.name).pipe(Effect.mapError(storeFailure));
          if (current === undefined) return yield* notFound(input.name);
          const at = yield* now;
          const text = yield* screen({
            title: input.title ?? current.title,
            description: input.description ?? current.description,
            body: input.body ?? current.body,
          });
          const result = yield* store
            .write(
              scope,
              {
                ...unconfirmed(current),
                ...text,
                type: input.type ?? current.type,
                writer: "agent",
                ...(agent.threadId === undefined ? {} : { originThreadId: agent.threadId }),
                ...(agent.providerInstanceId === undefined
                  ? {}
                  : { provider: agent.providerInstanceId }),
                updatedAt: at,
              },
              "update",
            )
            .pipe(Effect.mapError(storeFailure));
          const ref = {
            scope,
            name: input.name,
            ...result,
            updatedAt: at,
          } satisfies MemoryWriteRef;
          recordWrite(agent, ref);
          return ref;
        }),
      );
    }).pipe(
      measured("edit", "agent", {
        scopeOf: (ref: MemoryWriteRef) => metricScope(ref.scope),
        failureScope: () => attemptedScope,
      }),
    );
  });

  const agentDelete = Effect.fn("MemoryService.agentDelete")(function* (
    agent: MemoryAgent,
    input: { readonly scope?: AgentScopeChoice | undefined; readonly name: string },
  ) {
    let attemptedScope = agentInputScope(agent, input.scope);
    return yield* Effect.gen(function* () {
      const scope = yield* agentNoteScope(agent, input.scope, input.name, (resolvedScope) => {
        attemptedScope = resolvedScope;
      });
      return yield* agentWrite(
        agent,
        scope,
        Effect.gen(function* () {
          const revisionId = yield* store
            .remove(scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (revisionId === undefined) return yield* notFound(input.name);
          const ref = {
            scope,
            name: input.name,
            revisionId,
            created: false,
          } satisfies MemoryWriteRef;
          recordWrite(agent, ref, false);
          return ref;
        }),
        { noteDeleted: true },
      );
    }).pipe(
      measured("delete", "agent", {
        scopeOf: (ref: MemoryWriteRef) => metricScope(ref.scope),
        failureScope: () => attemptedScope,
      }),
    );
  });

  const agentProjectScope = Effect.fn("MemoryService.agentProjectScope")(function* (
    projectId: ProjectId | undefined,
  ) {
    yield* importCodex;
    return projectId === undefined ? undefined : yield* scopeOrNone(projectId);
  });

  const recallProjectIdsForScope = Effect.fn("MemoryService.recallProjectIdsForScope")(function* (
    scope: MemoryScopeId,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = recallProjectsCache.get(scope);
    if (cached !== undefined && cached.expiresAt > nowMs) return cached.projectIds;
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    const projectIds = (yield* projects.all)
      .filter((project) => lastKnownScope(project, config).scope === scope)
      .map((project) => project.projectId);
    recallProjectsCache.set(scope, { projectIds, expiresAt: nowMs + RECALL_PROJECTS_TTL_MS });
    if (recallProjectsCache.size > 64) {
      const oldest = recallProjectsCache.keys().next().value;
      if (oldest !== undefined) recallProjectsCache.delete(oldest);
    }
    return projectIds;
  });

  const agentRecallProjectIds = Effect.fn("MemoryService.agentRecallProjectIds")(function* (
    agent: MemoryAgent,
  ) {
    const resolved = yield* agentProjectScope(agent.projectId);
    return resolved === undefined ? [] : yield* recallProjectIdsForScope(resolved.scope);
  });

  const observeConsolidationAgentRead = Effect.fnUntraced(function* (
    agent: MemoryAgent,
    resolved: ProjectMemoryScope | undefined,
  ) {
    if (resolved === undefined) return;
    const isActiveTidy =
      agent.threadId !== undefined && tidyRuns.get(agent.threadId)?.scope === resolved.scope;
    if (agent.scheduledTaskId === undefined && !isActiveTidy) return;
    const key = repoKeyOf(resolved.scope);
    if (key === undefined) return;
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    const configured = config.consolidation?.[key];
    if (isActiveTidy || (configured !== undefined && agent.scheduledTaskId === configured)) {
      yield* markConsolidationRunObserved(resolved.scope, { label: resolved.label });
    }
  });

  const agentRead = Effect.fn("MemoryService.agentRead")(
    function* (
      agent: MemoryAgent,
      input: {
        readonly names: ReadonlyArray<string>;
        readonly scope?: AgentScopeChoice | undefined;
      },
    ) {
      if (input.names.length > NOTE_READS_MAX) {
        return yield* invalid(`Read at most ${NOTE_READS_MAX} notes at once.`);
      }
      const resolved = yield* agentProjectScope(agent.projectId);
      yield* observeConsolidationAgentRead(agent, resolved);
      const scopes: ReadonlyArray<MemoryScopeId> =
        input.scope === "global"
          ? [GLOBAL_SCOPE]
          : input.scope === "project"
            ? resolved === undefined
              ? []
              : [resolved.scope]
            : resolved === undefined
              ? [GLOBAL_SCOPE]
              : [resolved.scope, GLOBAL_SCOPE];
      const otherScope: MemoryScopeId | undefined =
        input.scope === "project"
          ? GLOBAL_SCOPE
          : input.scope === "global"
            ? resolved?.scope
            : undefined;
      const notes: Array<AgentNote> = [];
      const missing: Array<string> = [];
      const foundInOtherScope: Array<{ readonly name: string; readonly scope: MemoryScopeId }> = [];
      for (const name of input.names) {
        let found: AgentNote | undefined;
        for (const scope of scopes) {
          const note = yield* store.read(scope, name).pipe(Effect.mapError(storeFailure));
          if (note !== undefined) {
            found = { ...note, scope };
            break;
          }
        }
        if (found === undefined) {
          missing.push(name);
          if (otherScope !== undefined) {
            const elsewhere = yield* store
              .read(otherScope, name)
              .pipe(Effect.mapError(storeFailure));
            if (elsewhere !== undefined) {
              foundInOtherScope.push({ name: elsewhere.name, scope: otherScope });
            }
          }
        } else {
          notes.push(found);
        }
      }
      if (notes.length > 0) {
        const today = utcDayKey(yield* Clock.currentTimeMillis);
        const byScope = new Map<MemoryScopeId, Array<string>>();
        for (const found of notes) {
          const list = byScope.get(found.scope);
          if (list === undefined) byScope.set(found.scope, [found.name]);
          else list.push(found.name);
        }
        for (const [scope, names] of byScope) {
          yield* store.recordUsage(scope, names, today).pipe(Effect.ignore);
        }
      }
      return {
        notes,
        missing,
        ...(foundInOtherScope.length > 0 ? { foundInOtherScope } : {}),
      };
    },
    measured("recall", "agent", {
      outcomeOf: (result: { readonly notes: ReadonlyArray<unknown> }) =>
        result.notes.length > 0 ? "hit" : "empty",
    }),
  );

  const agentSearch = Effect.fn("MemoryService.agentSearch")(
    function* (
      agent: MemoryAgent,
      input: {
        readonly query: string;
        readonly limit?: number | undefined;
        readonly includeProjectIds?: boolean | undefined;
      },
    ) {
      const tokens = noteSearchTokens(input.query);
      const resolved = yield* agentProjectScope(agent.projectId);
      yield* observeConsolidationAgentRead(agent, resolved);
      const candidates: Array<AgentNote> = [];
      for (const scope of resolved === undefined
        ? [GLOBAL_SCOPE]
        : [resolved.scope, GLOBAL_SCOPE]) {
        for (const note of yield* store.notes(scope).pipe(Effect.mapError(storeFailure))) {
          candidates.push({ ...note, scope });
        }
      }
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const hits = candidates
        .map((note) => ({ note, score: scoreNote(note, tokens) }))
        .filter((hit) => hit.score > 0)
        .sort((left, right) => right.score - left.score || byNewest(left.note, right.note))
        .slice(0, limit)
        .map(({ note }) => {
          const { body: _body, ...hit } = note;
          return hit;
        });
      yield* Effect.annotateCurrentSpan({
        "memory.search.candidates": candidates.length,
        "memory.search.hits": hits.length,
      });
      const projectIds =
        input.includeProjectIds === false || resolved === undefined
          ? []
          : yield* recallProjectIdsForScope(resolved.scope);
      return { notes: hits, projectIds };
    },
    measured("search", "agent", {
      outcomeOf: (result: { readonly notes: ReadonlyArray<unknown> }) =>
        result.notes.length > 0 ? "hit" : "empty",
    }),
  );

  const takeExecWrites = (execId: ExecId) =>
    Effect.sync(() => {
      const writes = execWrites.get(execId) ?? [];
      execWrites.delete(execId);
      return writes as ReadonlyArray<MemoryWriteRef>;
    });

  const hasRemoteConsolidationOwner = Effect.fnUntraced(function* (
    tasks: ScheduledTasks.ScheduledTaskService["Service"] | undefined,
    key: string,
    localMemberId: string | undefined,
  ) {
    if (tasks === undefined) return false;
    if (tasks.checkMemoryConsolidationDuplicates !== undefined) {
      const warnings = yield* tasks
        .checkMemoryConsolidationDuplicates(key, localMemberId)
        .pipe(Effect.orElseSucceed(() => []));
      return warnings.some(
        (warning) => localMemberId === undefined || warning.ownerMemberId !== localMemberId,
      );
    }
    if (tasks.listRemoteSchedules !== undefined) {
      const remotes = yield* tasks.listRemoteSchedules().pipe(Effect.orElseSucceed(() => []));
      return remotes.some(
        (replica) =>
          replica.enabled &&
          replica.isMemoryConsolidation === true &&
          replica.repoScopeKey === key &&
          (localMemberId === undefined || replica.ownerMemberId !== localMemberId),
      );
    }
    return false;
  });

  const list = Effect.gen(function* () {
    yield* importCodex;
    const allProjects = yield* projects.all;
    const projectScopes = yield* Effect.forEach(
      allProjects,
      (project) => prepareScope(project).pipe(Effect.orElseSucceed(() => project)),
      { concurrency: 4 },
    );
    const stored = yield* store.scopes.pipe(Effect.mapError(storeFailure));
    const byScope = new Map<
      MemoryScopeId,
      { label: string; projects: Array<ProjectMemoryScope> }
    >();
    for (const entry of stored) byScope.set(entry.scope, { label: entry.label, projects: [] });
    for (const project of projectScopes) {
      const current = byScope.get(project.scope);
      // A missing folder's guessed `local:` scope gets no empty section to save into.
      if (current === undefined && project.unresolved === true) continue;
      if (current === undefined) {
        byScope.set(project.scope, { label: project.label, projects: [project] });
      } else {
        current.projects.push(project);
        if (current.label.length === 0) current.label = project.label;
      }
    }
    yield* flushPendingGateScriptRekeys;
    const config = yield* store.config.pipe(Effect.mapError(storeFailure));
    const taskOverview = yield* scheduledTaskOverview;
    const runningTasks = taskOverview?.enabled;
    const localMemberId = yield* currentProfileMemberId;
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const today = utcDayKey(nowMs);
    const globalNotes = yield* store.notes(GLOBAL_SCOPE).pipe(Effect.mapError(storeFailure));
    const globalUsage = priorDayUsageCounts(
      yield* store.usage(GLOBAL_SCOPE).pipe(Effect.orElseSucceed(() => ({}))),
      today,
    );
    const scopes = yield* Effect.forEach(
      [...byScope.entries()],
      ([scope, entry]) =>
        Effect.gen(function* () {
          const notes = scope === GLOBAL_SCOPE ? globalNotes : yield* store.notes(scope);
          const deleted = yield* store.deleted(scope, notes);
          const key = repoKeyOf(scope);
          const configured = key === undefined ? undefined : config.consolidation?.[key];
          // Turned off or deleted in Scheduled tasks: the switch here says off too.
          const consolidationTaskId =
            configured !== undefined && (runningTasks === undefined || runningTasks.has(configured))
              ? configured
              : undefined;
          const repoUsage =
            scope === GLOBAL_SCOPE
              ? undefined
              : priorDayUsageCounts(
                  yield* store.usage(scope).pipe(Effect.orElseSucceed(() => ({}))),
                  today,
                );
          const index =
            scope === GLOBAL_SCOPE
              ? memoryIndexStats(null, [], globalNotes, { globalUsage })
              : memoryIndexStats(
                  `This repository (${singleLine(entry.label)})`,
                  notes,
                  globalNotes,
                  {
                    ...(repoUsage === undefined ? {} : { repoUsage }),
                    globalUsage,
                  },
                );
          let tidySuggestion: MemoryTidySuggestion | undefined;
          if (key !== undefined) {
            const taskLastRunAt =
              configured === undefined ? undefined : taskOverview?.lastRunById.get(configured);
            const tidyState = config.tidy?.[key];
            const lastConsolidationAt = maxIso(tidyState?.lastRunAt, taskLastRunAt);
            const latestNoteAt = latestNoteTimestamp(notes, tidyState?.lastNoteChangeAt);
            if (consolidationTaskId !== undefined) {
              if (taskOverview?.missingGateIds.has(consolidationTaskId)) {
                yield* syncRekeyedConsolidationTask(scope, consolidationTaskId, entry.label, {
                  onlyWhenMissing: true,
                });
              }
              let gateConfig = config;
              if (
                taskLastRunAt !== undefined &&
                (tidyState?.lastRunAt === undefined || taskLastRunAt > tidyState.lastRunAt)
              ) {
                gateConfig = yield* updateTidyState(key, (current) => {
                  const { lastShownAt: _shown, ...rest } = current ?? {};
                  const lastRunAt = maxIso(rest.lastRunAt, taskLastRunAt);
                  return { ...rest, ...(lastRunAt === undefined ? {} : { lastRunAt }) };
                }).pipe(Effect.orElseSucceed(() => config));
              }
              yield* store.syncConsolidationGate(scope, {
                label: entry.label,
                notes,
                globalNotes,
                config: gateConfig,
                taskLastRunAt: taskLastRunAt ?? null,
              });
            }
            const hasRemoteOwner =
              consolidationTaskId !== undefined
                ? false
                : yield* hasRemoteConsolidationOwner(taskOverview?.tasks, key, localMemberId);
            tidySuggestion = evaluateTidySuggestion({
              noteCount: notes.length,
              indexCompacted: index.compacted,
              latestNoteAt,
              lastConsolidationAt,
              dismissedAt: tidyState?.dismissedAt,
              nowMs,
              hasOwner: consolidationTaskId !== undefined || hasRemoteOwner,
              hasActiveProject: entry.projects.length > 0,
            });
            if (tidySuggestion !== undefined) {
              if (!shownSuggestions.has(scope)) {
                shownSuggestions.add(scope);
                yield* FeatureMetrics.count(FeatureMetrics.memoryTidySuggestion, {
                  action: "shown",
                });
                const anchor = maxIso(lastConsolidationAt, tidyState?.dismissedAt);
                if (
                  tidyState?.lastShownAt === undefined ||
                  (anchor !== undefined && tidyState.lastShownAt < anchor)
                ) {
                  yield* updateTidyState(key, (current) => ({
                    ...current,
                    lastShownAt: nowIso,
                  })).pipe(Effect.ignore);
                }
              }
            } else {
              shownSuggestions.delete(scope);
            }
          }
          return {
            scope,
            label: entry.label,
            notes: notes.map(summaryOf),
            deleted,
            indexBytes: index.bytes,
            indexOmitted: index.omitted,
            ...(key === undefined ? {} : { projectIds: entry.projects.map((p) => p.projectId) }),
            ...(consolidationTaskId === undefined ? {} : { consolidationTaskId }),
            ...(tidySuggestion === undefined ? {} : { tidySuggestion }),
          } satisfies MemoryScopeSummary;
        }).pipe(Effect.mapError(storeFailure)),
      { concurrency: 4 },
    );
    return {
      directory: store.directory,
      scopes,
      promoteAvailable: true,
    } satisfies MemoryListResult;
  }).pipe(Effect.withSpan("MemoryService.list"));

  const read = Effect.fn("MemoryService.read")(function* (input: MemoryReadInput) {
    const revisions = yield* store
      .revisions(input.scope, input.name)
      .pipe(Effect.mapError(storeFailure));
    const current = yield* store.read(input.scope, input.name).pipe(Effect.mapError(storeFailure));
    const note =
      input.revisionId !== undefined
        ? yield* store
            .readRevision(input.scope, input.name, input.revisionId)
            .pipe(Effect.mapError(storeFailure))
        : (current ??
          (revisions[0] === undefined
            ? undefined
            : yield* store
                .readRevision(input.scope, input.name, revisions[0].id)
                .pipe(Effect.mapError(storeFailure))));
    if (note === undefined) return yield* notFound(input.name);
    if (current !== undefined && input.revisionId === undefined) {
      const today = utcDayKey(yield* Clock.currentTimeMillis);
      yield* store.recordUsage(input.scope, [current.name], today).pipe(Effect.ignore);
    }
    return { note, live: current !== undefined, revisions } satisfies MemoryReadResult;
  });

  const write = Effect.fn("MemoryService.write")(
    function* (input: MemoryWriteInput) {
      return yield* serialized(input.scope)(
        Effect.gen(function* () {
          const text = yield* screen(input);
          const name = yield* validName(input.name ?? settingsNoteName(text.title));
          const current = yield* store.read(input.scope, name).pipe(Effect.mapError(storeFailure));
          if (input.name === undefined && current !== undefined) {
            return yield* new MemoryError({
              code: "conflict",
              message: `A note named ${name} exists. Pick another title.`,
            });
          }
          if (current === undefined) {
            const count = (yield* store.notes(input.scope).pipe(Effect.mapError(storeFailure)))
              .length;
            if (count >= MEMORY_NOTES_PER_SCOPE_MAX) {
              return yield* new MemoryError({
                code: "limit",
                message: `This scope holds ${MEMORY_NOTES_PER_SCOPE_MAX} notes. Delete some first.`,
              });
            }
          }
          const at = yield* now;
          const result = yield* store
            .write(
              input.scope,
              {
                ...current,
                name,
                type: input.type,
                ...text,
                writer: current?.writer ?? "user",
                createdAt: current?.createdAt ?? at,
                updatedAt: at,
                confirmed: true,
              },
              current === undefined ? "save" : "update",
            )
            .pipe(Effect.mapError(storeFailure));
          yield* recordScopeMutationForTidy(input.scope);
          return { scope: input.scope, name, ...result } satisfies MemoryMutationResult;
        }),
      );
    },
    (effect, input: MemoryWriteInput) =>
      measured(input.name === undefined ? "save" : "edit", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const remove = Effect.fn("MemoryService.remove")(
    function* (input: MemoryNoteRef) {
      const revisionId = yield* serialized(input.scope)(
        Effect.gen(function* () {
          const rev = yield* store
            .remove(input.scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (rev !== undefined) {
            yield* recordScopeMutationForTidy(input.scope, { noteDeleted: true });
          }
          return rev;
        }),
      );
      if (revisionId === undefined) return yield* notFound(input.name);
      return { ...input, revisionId } satisfies MemoryMutationResult;
    },
    (effect, input: MemoryNoteRef) =>
      measured("delete", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const restoreRevision = Effect.fnUntraced(function* (input: MemoryRestoreInput) {
    if (input.onlyIfDeleted === true) {
      const current = yield* store
        .read(input.scope, input.name)
        .pipe(Effect.mapError(storeFailure));
      if (current !== undefined) {
        return yield* new MemoryError({
          code: "conflict",
          message: "This note was already restored or recreated.",
        });
      }
    }
    const revision = yield* store
      .readRevision(input.scope, input.name, input.revisionId)
      .pipe(Effect.mapError(storeFailure));
    if (revision === undefined) {
      return yield* new MemoryError({ code: "not_found", message: "That revision is gone." });
    }
    const result = yield* store
      .write(input.scope, { ...revision, updatedAt: yield* now }, "restore")
      .pipe(Effect.mapError(storeFailure));
    yield* recordScopeMutationForTidy(input.scope);
    return { scope: input.scope, name: input.name, ...result } satisfies MemoryMutationResult;
  });

  const restore = Effect.fn("MemoryService.restore")(
    function* (input: MemoryRestoreInput) {
      return yield* serialized(input.scope)(restoreRevision(input));
    },
    (effect, input: MemoryRestoreInput) =>
      measured("restore", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const undo = Effect.fn("MemoryService.undo")(
    function* (input: MemoryUndoInput) {
      return yield* serialized(input.scope)(
        Effect.gen(function* () {
          if (input.updatedAt !== undefined) {
            const live = yield* store
              .read(input.scope, input.name)
              .pipe(Effect.mapError(storeFailure));
            if (live?.updatedAt !== input.updatedAt) {
              return yield* new MemoryError({
                code: "conflict",
                message:
                  "This note changed after the save, or the save was already undone. Ask Onicode in a thread to update or remove it.",
              });
            }
          }
          if (input.revisionId !== undefined) {
            return yield* restoreRevision({ ...input, revisionId: input.revisionId });
          }
          // The save created the note: undoing it removes the note again (restorable from Deleted).
          const revisionId = yield* store
            .remove(input.scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (revisionId !== undefined) {
            yield* recordScopeMutationForTidy(input.scope, { noteDeleted: true });
          }
          return {
            scope: input.scope,
            name: input.name,
            ...(revisionId === undefined ? {} : { revisionId }),
          } satisfies MemoryMutationResult;
        }),
      );
    },
    (effect, input: MemoryUndoInput) =>
      measured("undo", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const purge = Effect.fn("MemoryService.purge")(
    function* (input: MemoryNoteRef) {
      yield* serialized(input.scope)(
        Effect.gen(function* () {
          yield* store.purge(input.scope, input.name).pipe(Effect.mapError(storeFailure));
          yield* recordScopeMutationForTidy(input.scope, { noteDeleted: true });
        }),
      );
      return { ...input } satisfies MemoryMutationResult;
    },
    (effect, input: MemoryNoteRef) =>
      measured("purge", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const confirm = Effect.fn("MemoryService.confirm")(
    function* (input: MemoryConfirmInput) {
      return yield* serialized(input.scope)(
        Effect.gen(function* () {
          const current = yield* store
            .read(input.scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (current === undefined) return yield* notFound(input.name);
          const result = yield* store
            .write(
              input.scope,
              input.confirmed ? { ...current, confirmed: true } : unconfirmed(current),
              "confirm",
            )
            .pipe(Effect.mapError(storeFailure));
          return { scope: input.scope, name: input.name, ...result } satisfies MemoryMutationResult;
        }),
      );
    },
    (effect, input: MemoryConfirmInput) =>
      measured("confirm", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const promote = Effect.fn("MemoryService.promote")(
    function* (input: MemoryPromoteInput) {
      return yield* serialized(input.scope)(
        Effect.gen(function* () {
          if (input.projectId === undefined && repoKeyOf(input.scope) !== undefined) {
            return yield* invalid(
              "A repository's note moves into one of its projects' instructions: pick the project.",
            );
          }
          const note = yield* store
            .read(input.scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (note === undefined) return yield* notFound(input.name);
          // One paragraph, so appending the same note twice adds it once.
          const body = note.body.replace(/\n\s*\n/gu, "\n").trim();
          const paragraphText = body.length > 0 ? `${note.description}\n${body}` : note.description;
          const mapInstructionsError = (error: {
            readonly reason: string;
            readonly message: string;
          }) =>
            new MemoryError({
              code:
                error.reason === "project_not_found"
                  ? "not_found"
                  : error.reason === "conflict"
                    ? "conflict"
                    : error.reason === "too_large"
                      ? "invalid"
                      : "unavailable",
              message: error.message,
            });
          const syncOpt = yield* profileSyncService;
          const syncIdentity = Option.isSome(syncOpt)
            ? yield* syncOpt.value
                .profileIdentity()
                .pipe(Effect.orElseSucceed(() => ({ profileId: null, memberId: null })))
            : { profileId: null, memberId: null };
          const isLocalOnlyScope = input.scope.startsWith("repo:local:");
          const screenedForSync = screenBackfillInstruction(paragraphText);
          const hasActiveSyncProfile =
            Option.isSome(syncOpt) &&
            syncIdentity.profileId !== null &&
            !isLocalOnlyScope &&
            screenedForSync.ok;
          if (hasActiveSyncProfile && input.projectId === undefined) {
            const written = yield* instructions
              .appendShared({
                scope: { type: "shared" },
                text: paragraphText,
              })
              .pipe(Effect.mapError(mapInstructionsError));
            yield* syncOpt.value
              .publishLocalSharedInstruction({
                scope: "shared",
                text: written.entry.text,
                fromLocalStore: true,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Failed to publish promoted memory note to shared profile instructions",
                    { error },
                  ),
                ),
              );
          } else if (hasActiveSyncProfile && input.projectId !== undefined) {
            const currentRead = yield* instructions
              .read({ projectId: input.projectId })
              .pipe(Effect.mapError(mapInstructionsError));
            if (currentRead.repoScopeKey !== undefined) {
              const repoScopeKey = currentRead.repoScopeKey;
              const written = yield* instructions
                .appendShared({
                  scope: { type: "repo", projectId: input.projectId },
                  repoScopeKey,
                  text: paragraphText,
                })
                .pipe(Effect.mapError(mapInstructionsError));
              yield* syncOpt.value
                .publishLocalSharedInstruction({
                  scope: "repo",
                  repoScopeKey,
                  text: written.entry.text,
                  fromLocalStore: true,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Failed to publish promoted memory note to synced repo instructions",
                      { error },
                    ),
                  ),
                );
            } else {
              yield* instructions
                .append({
                  scope: { type: "project", projectId: input.projectId },
                  text: paragraphText,
                })
                .pipe(Effect.mapError(mapInstructionsError));
            }
          } else {
            yield* instructions
              .append({
                scope:
                  input.projectId === undefined
                    ? { type: "environment" }
                    : { type: "project", projectId: input.projectId },
                text: paragraphText,
              })
              .pipe(Effect.mapError(mapInstructionsError));
          }
          // Once it is an instruction, the note would only repeat it.
          const revisionId = yield* store
            .remove(input.scope, input.name)
            .pipe(Effect.mapError(storeFailure));
          if (revisionId !== undefined) {
            yield* recordScopeMutationForTidy(input.scope, { noteDeleted: true });
          }
          return {
            scope: input.scope,
            name: input.name,
            ...(revisionId === undefined ? {} : { revisionId }),
          } satisfies MemoryMutationResult;
        }),
      );
    },
    (effect, input: MemoryPromoteInput) =>
      measured("promote", "user", {
        scopeOf: (result: MemoryMutationResult) => metricScope(result.scope),
        failureScope: metricScope(input.scope),
      })(effect),
  );

  const defaultModelSelection = Effect.fn("MemoryService.defaultModelSelection")(function* (
    projectId: ProjectId,
  ) {
    const settingsService = yield* serverSettings;
    if (Option.isNone(settingsService)) return null;
    const settings = yield* settingsService.value.getSettings.pipe(
      Effect.mapError((error) => unavailable(error.message)),
    );
    return resolveProjectSettings(settings, projectId).settings.defaultModelSelection;
  });

  const setConsolidation = Effect.fn("MemoryService.setConsolidation")(function* (
    input: MemorySetConsolidationInput,
  ) {
    const scheduledTasks = yield* scheduledTaskService;
    if (Option.isNone(scheduledTasks)) {
      return yield* unavailable("Scheduled tasks are not available on this server.");
    }
    const tasks = scheduledTasks.value;
    const resolved = yield* projectScope(input.projectId);
    const key = repoKeyOf(resolved.scope);
    if (key === undefined) return yield* invalid("Consolidation runs per repository.");
    if (input.enabled) yield* writableScope(resolved);
    // Two clients turning it on at once must not schedule two tasks.
    return yield* serialized(resolved.scope)(
      Effect.gen(function* () {
        const currentConfig = yield* store.config.pipe(Effect.mapError(storeFailure));
        const current = currentConfig.consolidation?.[key];
        if (!input.enabled) {
          if (current !== undefined) {
            yield* tasks.delete({ id: current }).pipe(Effect.catch(() => Effect.void));
          }
          yield* store
            .updateConfig((config) => {
              const { [key]: _removed, ...rest } = config.consolidation ?? {};
              return { ...config, consolidation: rest };
            })
            .pipe(Effect.mapError(storeFailure));
          yield* fs
            .remove(store.consolidationGateFile(resolved.scope), { force: true })
            .pipe(Effect.ignore);
          pendingGateScriptRekeys.delete(resolved.scope);
          return {
            scope: resolved.scope,
            scheduledTaskId: null,
          } satisfies MemorySetConsolidationResult;
        }
        const modelSelection =
          input.modelSelection ?? (yield* defaultModelSelection(input.projectId));
        if (modelSelection === null) {
          return yield* invalid(
            "Pick a default model in Settings first; consolidation runs on it.",
          );
        }
        const localMemberId = yield* currentProfileMemberId;
        const duplicateWarnings: ReadonlyArray<MemoryConsolidationWarning> =
          tasks.checkMemoryConsolidationDuplicates === undefined
            ? []
            : (yield* tasks
                .checkMemoryConsolidationDuplicates(key, localMemberId)
                .pipe(Effect.orElseSucceed(() => []))).filter(
                (warning) => localMemberId === undefined || warning.ownerMemberId !== localMemberId,
              );
        if (duplicateWarnings.length > 0) {
          yield* Effect.logWarning(
            "Memory consolidation is already enabled on another synced machine",
            {
              scope: resolved.scope,
              warnings: duplicateWarnings.map((entry) => entry.warning),
            },
          );
        }
        const hadSuggestion =
          shownSuggestions.has(resolved.scope) ||
          currentConfig.tidy?.[key]?.lastShownAt !== undefined;
        const gateScript = consolidationGateScript(
          store.consolidationGateFile(resolved.scope),
          yield* HostProcess.isWindows,
        );
        const saved = yield* tasks
          .upsert({
            ...(current === undefined ? {} : { id: current }),
            title: MEMORY_CONSOLIDATION_TITLE,
            prompt: MEMORY_CONSOLIDATION_PROMPT,
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "04:00" },
            gateScript,
            projectId: input.projectId,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "auto",
            interactionMode: "default",
            createdBy: "user",
          })
          .pipe(Effect.mapError((error) => unavailable(error.message)));
        const updatedConfig = yield* store
          .updateConfig((config) => {
            const existingTidy = config.tidy?.[key];
            const nextTidy =
              existingTidy === undefined
                ? config.tidy
                : (() => {
                    const { lastShownAt: _shown, ...restTidy } = existingTidy;
                    return { ...config.tidy, [key]: restTidy };
                  })();
            return {
              ...config,
              consolidation: { ...config.consolidation, [key]: saved.task.id },
              ...(nextTidy === undefined ? {} : { tidy: nextTidy }),
            };
          })
          .pipe(Effect.mapError(storeFailure));
        pendingGateScriptRekeys.delete(resolved.scope);
        yield* store.syncConsolidationGate(resolved.scope, {
          label: resolved.label,
          config: updatedConfig,
        });
        if (hadSuggestion) {
          shownSuggestions.delete(resolved.scope);
          yield* FeatureMetrics.count(FeatureMetrics.memoryTidySuggestion, { action: "accepted" });
        }
        return {
          scope: resolved.scope,
          scheduledTaskId: saved.task.id,
          ...(duplicateWarnings.length > 0 ? { duplicateWarnings } : {}),
        } satisfies MemorySetConsolidationResult;
      }),
    );
  });

  const dismissTidySuggestion = Effect.fn("MemoryService.dismissTidySuggestion")(function* (
    projectId: ProjectId,
  ) {
    const resolved = yield* projectScope(projectId);
    const key = repoKeyOf(resolved.scope);
    if (key === undefined) return yield* invalid("Tidying runs per repository.");
    yield* writableScope(resolved);
    return yield* serialized(resolved.scope)(
      Effect.gen(function* () {
        const at = yield* now;
        yield* updateTidyState(key, (current) => {
          const { lastShownAt: _shown, ...rest } = current ?? {};
          return { ...rest, dismissedAt: at };
        });
        shownSuggestions.delete(resolved.scope);
        yield* FeatureMetrics.count(FeatureMetrics.memoryTidySuggestion, { action: "dismissed" });
        return { scope: resolved.scope, threadId: null } satisfies MemoryTidyResult;
      }),
    );
  });

  const runTidy = Effect.fn("MemoryService.tidy")(
    function* (input: MemoryTidyInput) {
      const resolved = yield* projectScope(input.projectId);
      const key = repoKeyOf(resolved.scope);
      if (key === undefined) return yield* invalid("Tidying runs per repository.");
      yield* writableScope(resolved);
      return yield* serialized(resolved.scope)(
        Effect.gen(function* () {
          const projections = yield* projectionStore;
          const activeList = activeTidyByScope.get(resolved.scope);
          if (activeList !== undefined && activeList.length > 0) {
            const stillActive: Array<ActiveTidyEntry> = [];
            if (Option.isSome(projections)) {
              for (const entry of activeList) {
                const shell = yield* projections.value
                  .getThreadShell(entry.threadId)
                  .pipe(Effect.orElseSucceed(() => null));
                if (
                  shell !== null &&
                  shell.activeRunId !== null &&
                  (entry.runId === undefined || shell.activeRunId === entry.runId)
                ) {
                  stillActive.push(entry);
                }
              }
            }
            if (stillActive.length > 0) {
              activeTidyByScope.set(resolved.scope, stillActive);
              return yield* new MemoryError({
                code: "conflict",
                message: "Memory tidying is already running for this repository.",
              });
            }
            activeTidyByScope.delete(resolved.scope);
          }
          const config = yield* store.config.pipe(Effect.mapError(storeFailure));
          const hadSuggestion =
            shownSuggestions.has(resolved.scope) || config.tidy?.[key]?.lastShownAt !== undefined;
          const recordTidyRun = Effect.gen(function* () {
            const at = yield* now;
            const nextConfig = yield* updateTidyState(key, (current) => {
              const { lastShownAt: _shown, ...rest } = current ?? {};
              return { ...rest, lastRunAt: at };
            }).pipe(Effect.orElseSucceed(() => config));
            shownSuggestions.delete(resolved.scope);
            if (hadSuggestion) {
              yield* FeatureMetrics.count(FeatureMetrics.memoryTidySuggestion, {
                action: "accepted",
              });
            }
            yield* store.syncConsolidationGate(resolved.scope, {
              label: resolved.label,
              config: nextConfig,
            });
          });
          const configured = config.consolidation?.[key];
          const scheduledTasks = yield* scheduledTaskService;
          if (
            configured !== undefined &&
            input.modelSelection === undefined &&
            Option.isSome(scheduledTasks)
          ) {
            const listed = yield* scheduledTasks.value.list().pipe(Effect.option);
            const matchedTask = Option.isSome(listed)
              ? listed.value.tasks.find(
                  (task) =>
                    task.id === configured && task.enabled && task.projectId === input.projectId,
                )
              : undefined;
            if (matchedTask !== undefined) {
              const run = yield* scheduledTasks.value.runNow({ id: configured }).pipe(
                Effect.mapError(
                  (error) =>
                    new MemoryError({
                      code: error.message.toLowerCase().includes("already running")
                        ? "conflict"
                        : "unavailable",
                      message: error.message,
                    }),
                ),
              );
              if (run.threadId !== null) {
                const shell = Option.isSome(projections)
                  ? yield* projections.value
                      .getThreadShell(run.threadId)
                      .pipe(Effect.orElseSucceed(() => null))
                  : null;
                recordActiveTidy(resolved.scope, {
                  threadId: run.threadId,
                  runId: shell?.activeRunId ?? undefined,
                });
                yield* recordTidyRun;
              }
              return { scope: resolved.scope, threadId: run.threadId } satisfies MemoryTidyResult;
            }
          }
          const launcher = yield* threadLaunchService;
          if (Option.isNone(launcher)) {
            return yield* unavailable("Thread launching is not available on this server.");
          }
          const modelSelection =
            input.modelSelection ?? (yield* defaultModelSelection(input.projectId));
          if (modelSelection === null) {
            return yield* invalid("Pick a default model in Settings first; tidying runs on it.");
          }
          const ids = yield* idAllocator;
          const allocatedThreadId = Option.isSome(ids)
            ? yield* ids.value.allocate
                .thread({ projectId: input.projectId })
                .pipe(
                  Effect.catch(() =>
                    Effect.map(randomUuidV4, (uuid) => ThreadId.make(`thread:${uuid}`)),
                  ),
                )
            : ThreadId.make(`thread:${yield* randomUuidV4}`);
          // Install the scope fence before launch dispatches the first turn so early writes cannot escape.
          tidyRuns.delete(allocatedThreadId);
          tidyRuns.set(allocatedThreadId, {
            scope: resolved.scope,
            turnKey: undefined,
            runId: undefined,
          });
          if (tidyRuns.size > 64) {
            const oldest = tidyRuns.keys().next().value;
            if (oldest !== undefined) tidyRuns.delete(oldest);
          }
          recordActiveTidy(resolved.scope, {
            threadId: allocatedThreadId,
            runId: undefined,
          });
          const launched = yield* launcher.value
            .launch({
              commandId: CommandId.make(`memory-tidy:${yield* randomUuidV4}`),
              threadId: allocatedThreadId,
              projectId: input.projectId,
              title: MEMORY_CONSOLIDATION_TITLE,
              titleRenamed: true,
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                text: MEMORY_CONSOLIDATION_PROMPT,
                attachments: [],
              },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  tidyRuns.delete(allocatedThreadId);
                  removeActiveTidy(resolved.scope, allocatedThreadId);
                }),
              ),
              Effect.mapError((error) =>
                error._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? invalid(error.message)
                  : unavailable(error.message),
              ),
            );
          if (launched.threadId !== allocatedThreadId) {
            tidyRuns.delete(allocatedThreadId);
            removeActiveTidy(resolved.scope, allocatedThreadId);
          }
          const launchedRunId = launched.projection?.runs?.[0]?.id;
          const turnKey =
            launchedRunId === undefined ? undefined : `${launched.threadId}:${launchedRunId}`;
          tidyRuns.delete(launched.threadId);
          tidyRuns.set(launched.threadId, {
            scope: resolved.scope,
            turnKey,
            runId: launchedRunId,
          });
          if (tidyRuns.size > 64) {
            const oldest = tidyRuns.keys().next().value;
            if (oldest !== undefined) tidyRuns.delete(oldest);
          }
          recordActiveTidy(resolved.scope, {
            threadId: launched.threadId,
            runId: launchedRunId,
          });
          yield* recordTidyRun;
          return { scope: resolved.scope, threadId: launched.threadId } satisfies MemoryTidyResult;
        }),
      );
    },
    measured("tidy", "user", {
      scopeOf: (result: MemoryTidyResult) => metricScope(result.scope),
      failureScope: "project",
    }),
  );

  const tidy = (input: MemoryTidyInput) =>
    input.dismiss === true ? dismissTidySuggestion(input.projectId) : runTidy(input);

  return MemoryService.of({
    indexFor,
    agentSave,
    agentUpdate,
    agentDelete,
    agentRead,
    agentSearch,
    agentRecallProjectIds,
    takeExecWrites,
    list,
    read,
    write,
    remove,
    restore,
    undo,
    purge,
    confirm,
    promote,
    setConsolidation,
    tidy,
  });
});

export const layer = Layer.effect(MemoryService, make);
