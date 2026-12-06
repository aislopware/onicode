import {
  type ExecId,
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_NOTES_PER_SCOPE_MAX,
  MEMORY_TITLE_MAX_LENGTH,
  type MemoryConfirmInput,
  MemoryError,
  type MemoryImportInput,
  type MemoryImportResult,
  type MemoryListResult,
  type MemoryMutationResult,
  type MemoryNativeScope,
  type MemoryNote,
  type MemoryNoteRef,
  type MemoryNoteSummary,
  type MemoryNoteType,
  type MemoryPromoteInput,
  type MemoryReadInput,
  type MemoryReadResult,
  type MemoryRestoreInput,
  type MemoryScopeId,
  type MemoryScopeSummary,
  type MemorySetConsolidationInput,
  type MemorySetConsolidationResult,
  type MemorySource,
  type MemoryUndoInput,
  type MemoryWriteInput,
  type ProjectId,
  type ProviderInteractionMode,
  type ScheduledTaskId,
  type ThreadId,
} from "@onicode/contracts";
import { renderNonceFence } from "@onicode/provider-core/server/nonceFence";
import {
  findSecret,
  MEMORY_NAME_PATTERN,
  memoryNameFromText,
  singleLine,
  stripInvisible,
} from "@onicode/shared/memoryText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { InstructionsWriter } from "./InstructionsWriter.ts";
import { byNewest, fitIndex, indexLine, parseNote } from "./MemoryFiles.ts";
import { MemoryProjects, type ProjectMemoryScope } from "./MemoryProjects.ts";
import {
  CLAUDE_NATIVE_HEADING,
  MEMORY_CONSOLIDATION_PROMPT,
  MEMORY_CONSOLIDATION_TITLE,
  MEMORY_INDEX_HEADER,
} from "./memoryPrompts.ts";
import { GLOBAL_SCOPE, type MemoryConfig, MemoryStore, repoKeyOf } from "./MemoryStore.ts";

/** Who asks an agent memory tool to act, as the MCP layer resolved it. */
export interface MemoryAgent {
  /** Absent for an outside client: an OAuth agent, the CLI, a webhook. */
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  /** The thread or client carries a linked environment's origin. */
  readonly linked: boolean;
  /** The scheduled task whose prompt started the running turn. */
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly workflowRun: boolean;
  /** One running turn, for the per-turn write cap. */
  readonly turnKey?: string | undefined;
  /** The `run_code` exec making the call. */
  readonly execId?: ExecId | undefined;
}

export type AgentScopeChoice = "project" | "global";

export interface AgentSaveInput {
  readonly scope?: AgentScopeChoice | undefined;
  readonly name?: string | undefined;
  readonly type: MemoryNoteType;
  readonly title?: string | undefined;
  readonly description: string;
  readonly body: string;
}

export interface AgentUpdateInput {
  readonly scope?: AgentScopeChoice | undefined;
  readonly name: string;
  readonly type?: MemoryNoteType | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly body?: string | undefined;
}

export interface MemoryWriteRef {
  readonly scope: MemoryScopeId;
  readonly name: string;
  readonly revisionId?: string;
  readonly created: boolean;
}

export interface AgentNote extends MemoryNote {
  readonly scope: MemoryScopeId;
  readonly source: MemorySource;
}

export type AgentNoteHit = Omit<AgentNote, "body">;

export const WRITES_PER_TURN = 20;
const CONSOLIDATION_WRITES_PER_TURN = 200;
const NOTE_READS_MAX = 20;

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
  if (agent.scheduledTaskId !== undefined && agent.scheduledTaskId !== consolidationTaskId) {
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
  return summary;
};

/** An agent's edit is not what the user confirmed. */
const unconfirmed = (note: MemoryNote): MemoryNote => {
  const { confirmed: _confirmed, ...rest } = note;
  return rest;
};

const tokensOf = (query: string) =>
  Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}_-]+/u)
        .filter((token) => token.length >= 2),
    ),
  );

/** A small scorer: a store of at most a few thousand notes needs no index. */
export const scoreNote = (
  note: Pick<MemoryNote, "name" | "title" | "description" | "body">,
  tokens: ReadonlyArray<string>,
): number => {
  if (tokens.length === 0) return 0;
  const head = `${note.name} ${note.title}`.toLowerCase();
  const description = note.description.toLowerCase();
  const body = note.body.toLowerCase();
  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    const hit = head.includes(token)
      ? 3
      : description.includes(token)
        ? 2
        : body.includes(token)
          ? 1
          : 0;
    if (hit > 0) matched += 1;
    score += hit;
  }
  return matched * 2 >= tokens.length ? score + matched * 4 : 0;
};

export class MemoryService extends Context.Service<
  MemoryService,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** The `onicode_memory` note for a turn in `projectId`, or undefined while memory is off. */
    readonly indexFor: (input: {
      readonly projectId: ProjectId;
      readonly omitClaudeNative: boolean;
    }) => Effect.Effect<string | undefined>;
    readonly agentSave: (
      agent: MemoryAgent,
      input: AgentSaveInput,
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentUpdate: (
      agent: MemoryAgent,
      input: AgentUpdateInput,
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentDelete: (
      agent: MemoryAgent,
      input: { readonly scope?: AgentScopeChoice | undefined; readonly name: string },
    ) => Effect.Effect<MemoryWriteRef, MemoryError>;
    readonly agentRead: (
      agent: MemoryAgent,
      input: {
        readonly names: ReadonlyArray<string>;
        readonly scope?: AgentScopeChoice | undefined;
        readonly source?: MemorySource | undefined;
      },
    ) => Effect.Effect<
      { readonly notes: ReadonlyArray<AgentNote>; readonly missing: ReadonlyArray<string> },
      MemoryError
    >;
    readonly agentSearch: (
      agent: MemoryAgent,
      input: { readonly query: string; readonly limit?: number | undefined },
    ) => Effect.Effect<
      {
        readonly notes: ReadonlyArray<AgentNoteHit>;
        readonly projectIds: ReadonlyArray<ProjectId>;
      },
      MemoryError
    >;
    /** The writes a `run_code` exec made, once, for its reply. */
    readonly takeExecWrites: (execId: ExecId) => Effect.Effect<ReadonlyArray<MemoryWriteRef>>;
    readonly list: Effect.Effect<MemoryListResult, MemoryError>;
    readonly read: (input: MemoryReadInput) => Effect.Effect<MemoryReadResult, MemoryError>;
    readonly write: (input: MemoryWriteInput) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly remove: (input: MemoryNoteRef) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly restore: (
      input: MemoryRestoreInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly undo: (input: MemoryUndoInput) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly purge: (input: MemoryNoteRef) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly confirm: (
      input: MemoryConfirmInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly importNotes: (
      input: MemoryImportInput,
    ) => Effect.Effect<MemoryImportResult, MemoryError>;
    readonly promote: (
      input: MemoryPromoteInput,
    ) => Effect.Effect<MemoryMutationResult, MemoryError>;
    readonly setConsolidation: (
      input: MemorySetConsolidationInput,
    ) => Effect.Effect<MemorySetConsolidationResult, MemoryError>;
  }
>()("onicode/memory/MemoryService") {}

const storeFailure = (cause: { readonly message: string }) =>
  new MemoryError({ code: "unavailable", message: cause.message });

export const make = Effect.gen(function* () {
  const store = yield* MemoryStore;
  const projects = yield* MemoryProjects;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Both are built above this layer (the orchestration runtime) and reach it through the caller.
  const instructionsWriter = Effect.serviceOption(InstructionsWriter);
  const scheduledTaskService = Effect.serviceOption(ScheduledTasks.ScheduledTaskService);

  const turnWrites = new Map<string, number>();
  const execWrites = new Map<string, Array<MemoryWriteRef>>();
  const claudeDirs = new Map<string, string | undefined>();
  const nativeIndexCache = new Map<string, { readonly mtime: number; readonly text: string }>();

  const enabled = settings.getSettings.pipe(
    Effect.map((value) => value.memoryEnabled),
    Effect.orElseSucceed(() => false),
  );
  const requireEnabled = enabled.pipe(
    Effect.flatMap((on) =>
      on
        ? Effect.void
        : Effect.fail(
            new MemoryError({
              code: "disabled",
              message: "Memory is off. The user can turn it on in Settings → Memory.",
            }),
          ),
    ),
  );

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** A project's scope, moving its notes from the `local:` scope once its repository has a remote. */
  const projectScope = Effect.fn("MemoryService.projectScope")(function* (projectId: ProjectId) {
    const resolved = yield* projects.scopeOf(projectId);
    if (resolved === undefined) {
      return yield* invalid("That project no longer exists.");
    }
    if (resolved.localScope !== resolved.scope) {
      yield* store
        .rekey(resolved.localScope, { scope: resolved.scope, label: resolved.label })
        .pipe(Effect.mapError(storeFailure));
    }
    yield* store
      .ensureScope({ scope: resolved.scope, label: resolved.label })
      .pipe(Effect.mapError(storeFailure));
    return resolved;
  });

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
    return (yield* projectScope(agent.projectId)).scope;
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
      if (!entry.endsWith(".md") || entry === "MEMORY.md" || entry.startsWith(".")) continue;
      const contents = yield* fs
        .readFileString(path.join(dir, entry))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) continue;
      const fallback = memoryNameFromText(entry.slice(0, -".md".length)) ?? "note";
      notes.push(parseNote(contents, fallback, { writer }));
    }
    return notes.sort(byNewest);
  });

  /** Claude's own `MEMORY.md`, cut to Claude's limits, re-read only when it changes. */
  const claudeNativeIndex = Effect.fn("MemoryService.claudeNativeIndex")(function* (dir: string) {
    const file = path.join(dir, "MEMORY.md");
    const mtime = yield* fs.stat(file).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => undefined),
    );
    if (mtime === undefined) return [] as ReadonlyArray<string>;
    const cached = nativeIndexCache.get(file);
    const text =
      cached !== undefined && cached.mtime === mtime
        ? cached.text
        : yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    nativeIndexCache.set(file, { mtime, text });
    return text
      .split(/\r?\n/)
      .map((line) => stripInvisible(line).trimEnd())
      .filter((line) => line.trim().length > 0 && !/^#\s/.test(line));
  });

  const indexFor = Effect.fn("MemoryService.indexFor")(function* (input: {
    readonly projectId: ProjectId;
    readonly omitClaudeNative: boolean;
  }) {
    if (!(yield* enabled)) return undefined;
    const resolved = yield* projectScope(input.projectId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const repoNotes =
      resolved === undefined
        ? []
        : yield* store.notes(resolved.scope).pipe(Effect.orElseSucceed(() => []));
    const globalNotes = yield* store.notes(GLOBAL_SCOPE).pipe(Effect.orElseSucceed(() => []));
    const claudeDir =
      resolved === undefined || input.omitClaudeNative
        ? undefined
        : yield* claudeDirFor(resolved.workspaceRoot);
    const nativeLines = claudeDir === undefined ? [] : yield* claudeNativeIndex(claudeDir);
    const body = fitIndex(
      [
        {
          heading: `This repository${resolved === undefined ? "" : ` (${singleLine(resolved.label)})`}`,
          lines: repoNotes.map(indexLine),
        },
        { heading: "Every repository", lines: globalNotes.map(indexLine) },
        { heading: CLAUDE_NATIVE_HEADING, lines: nativeLines },
      ],
      { maxBytes: MEMORY_INDEX_MAX_BYTES, maxLines: MEMORY_INDEX_MAX_LINES },
    );
    return `${MEMORY_INDEX_HEADER}\n\n${renderNonceFence({
      tag: "onicode_memory",
      body: body.length === 0 ? "No notes yet." : body,
    })}`;
  });

  const consolidationTaskFor = Effect.fn("MemoryService.consolidationTaskFor")(function* (
    scope: MemoryScopeId,
  ) {
    const key = repoKeyOf(scope);
    if (key === undefined) return undefined;
    const config = yield* store.config.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
    return config.consolidation?.[key];
  });

  const checkWriter = Effect.fn("MemoryService.checkWriter")(function* (
    agent: MemoryAgent,
    scope: MemoryScopeId,
  ) {
    yield* requireEnabled;
    const consolidation = yield* consolidationTaskFor(scope);
    const refusal = memoryWriteRefusal(agent, consolidation);
    if (refusal !== undefined) return yield* refused(refusal);
    if (agent.turnKey === undefined) return;
    const cap =
      consolidation !== undefined && agent.scheduledTaskId === consolidation
        ? CONSOLIDATION_WRITES_PER_TURN
        : WRITES_PER_TURN;
    const count = turnWrites.get(agent.turnKey) ?? 0;
    if (count >= cap) {
      return yield* new MemoryError({
        code: "limit",
        message: `This turn already changed ${cap} notes. Finish the turn; save more in a later one.`,
      });
    }
  });

  const recordWrite = (agent: MemoryAgent, ref: MemoryWriteRef) => {
    if (agent.turnKey !== undefined) {
      const count = turnWrites.get(agent.turnKey) ?? 0;
      turnWrites.delete(agent.turnKey);
      turnWrites.set(agent.turnKey, count + 1);
      // Turns end without telling memory; keep the newest few hundred counters.
      if (turnWrites.size > 512) {
        const oldest = turnWrites.keys().next().value;
        if (oldest !== undefined) turnWrites.delete(oldest);
      }
    }
    if (agent.execId === undefined) return;
    const writes = execWrites.get(agent.execId) ?? [];
    writes.push(ref);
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
    MEMORY_NAME_PATTERN.test(name)
      ? Effect.succeed(name)
      : Effect.fail(invalid("A note name is lowercase letters, digits and dashes, at most 64."));

  const agentSave = Effect.fn("MemoryService.agentSave")(function* (
    agent: MemoryAgent,
    input: AgentSaveInput,
  ) {
    const scope = yield* agentScope(agent, input.scope);
    yield* checkWriter(agent, scope);
    const text = yield* screen({
      title: input.title ?? input.name ?? "",
      description: input.description,
      body: input.body,
    });
    const name = yield* validName(input.name ?? memoryNameFromText(text.title) ?? "");
    const notes = yield* store.notes(scope).pipe(Effect.mapError(storeFailure));
    if (notes.some((note) => note.name === name)) {
      return yield* new MemoryError({
        code: "conflict",
        message: `A note named ${name} exists. Read it, then change it with oni_memory_update, or save under another name.`,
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
          ...(agent.providerInstanceId === undefined ? {} : { provider: agent.providerInstanceId }),
          createdAt: at,
          updatedAt: at,
        },
        "save",
      )
      .pipe(Effect.mapError(storeFailure));
    const ref = { scope, name, ...result } satisfies MemoryWriteRef;
    recordWrite(agent, ref);
    return ref;
  });

  const agentUpdate = Effect.fn("MemoryService.agentUpdate")(function* (
    agent: MemoryAgent,
    input: AgentUpdateInput,
  ) {
    const scope = yield* agentScope(agent, input.scope);
    yield* checkWriter(agent, scope);
    const current = yield* store.read(scope, input.name).pipe(Effect.mapError(storeFailure));
    if (current === undefined) return yield* notFound(input.name);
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
          ...(agent.providerInstanceId === undefined ? {} : { provider: agent.providerInstanceId }),
          updatedAt: yield* now,
        },
        "update",
      )
      .pipe(Effect.mapError(storeFailure));
    const ref = { scope, name: input.name, ...result } satisfies MemoryWriteRef;
    recordWrite(agent, ref);
    return ref;
  });

  const agentDelete = Effect.fn("MemoryService.agentDelete")(function* (
    agent: MemoryAgent,
    input: { readonly scope?: AgentScopeChoice | undefined; readonly name: string },
  ) {
    const scope = yield* agentScope(agent, input.scope);
    yield* checkWriter(agent, scope);
    const revisionId = yield* store.remove(scope, input.name).pipe(Effect.mapError(storeFailure));
    if (revisionId === undefined) return yield* notFound(input.name);
    const ref = { scope, name: input.name, revisionId, created: false } satisfies MemoryWriteRef;
    recordWrite(agent, ref);
    return ref;
  });

  /** The stores an agent in `projectId` reads: its repository's, the global one, Claude's native one. */
  const readableStores = Effect.fn("MemoryService.readableStores")(function* (
    projectId: ProjectId | undefined,
  ) {
    const resolved =
      projectId === undefined
        ? undefined
        : yield* projectScope(projectId).pipe(Effect.orElseSucceed(() => undefined));
    const claudeDir =
      resolved === undefined ? undefined : yield* claudeDirFor(resolved.workspaceRoot);
    return { resolved, claudeDir };
  });

  const agentRead = Effect.fn("MemoryService.agentRead")(function* (
    agent: MemoryAgent,
    input: {
      readonly names: ReadonlyArray<string>;
      readonly scope?: AgentScopeChoice | undefined;
      readonly source?: MemorySource | undefined;
    },
  ) {
    yield* requireEnabled;
    if (input.names.length > NOTE_READS_MAX) {
      return yield* invalid(`Read at most ${NOTE_READS_MAX} notes at once.`);
    }
    const { resolved, claudeDir } = yield* readableStores(agent.projectId);
    const notes: Array<AgentNote> = [];
    const missing: Array<string> = [];
    const native =
      input.source === "claude" && claudeDir !== undefined && resolved !== undefined
        ? yield* readDirNotes(claudeDir, "agent")
        : [];
    for (const name of input.names) {
      if (input.source === "claude") {
        const note = native.find((candidate) => candidate.name === name);
        if (note === undefined || resolved === undefined) missing.push(name);
        else notes.push({ ...note, scope: resolved.scope, source: "claude" });
        continue;
      }
      const scopes: ReadonlyArray<MemoryScopeId> =
        input.scope === "global" || resolved === undefined
          ? [GLOBAL_SCOPE]
          : input.scope === "project"
            ? [resolved.scope]
            : [resolved.scope, GLOBAL_SCOPE];
      let found: AgentNote | undefined;
      for (const scope of scopes) {
        const note = yield* store.read(scope, name).pipe(Effect.mapError(storeFailure));
        if (note !== undefined) {
          found = { ...note, scope, source: "onicode" };
          break;
        }
      }
      if (found === undefined) missing.push(name);
      else notes.push(found);
    }
    return { notes, missing };
  });

  const agentSearch = Effect.fn("MemoryService.agentSearch")(function* (
    agent: MemoryAgent,
    input: { readonly query: string; readonly limit?: number | undefined },
  ) {
    yield* requireEnabled;
    const tokens = tokensOf(input.query);
    const { resolved, claudeDir } = yield* readableStores(agent.projectId);
    const candidates: Array<AgentNote> = [];
    if (resolved !== undefined) {
      for (const note of yield* store.notes(resolved.scope).pipe(Effect.mapError(storeFailure))) {
        candidates.push({ ...note, scope: resolved.scope, source: "onicode" });
      }
    }
    for (const note of yield* store.notes(GLOBAL_SCOPE).pipe(Effect.mapError(storeFailure))) {
      candidates.push({ ...note, scope: GLOBAL_SCOPE, source: "onicode" });
    }
    if (claudeDir !== undefined && resolved !== undefined) {
      for (const note of yield* readDirNotes(claudeDir, "agent")) {
        candidates.push({ ...note, scope: resolved.scope, source: "claude" });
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
    const projectIds =
      resolved === undefined
        ? []
        : (yield* projects.all)
            .filter((project) => project.scope === resolved.scope)
            .map((project) => project.projectId);
    return { notes: hits, projectIds };
  });

  const takeExecWrites = (execId: ExecId) =>
    Effect.sync(() => {
      const writes = execWrites.get(execId) ?? [];
      execWrites.delete(execId);
      return writes as ReadonlyArray<MemoryWriteRef>;
    });

  const list = Effect.gen(function* () {
    const stored = yield* store.scopes.pipe(Effect.mapError(storeFailure));
    const projectScopes = yield* projects.all;
    const byScope = new Map<
      MemoryScopeId,
      { label: string; projects: Array<ProjectMemoryScope> }
    >();
    for (const entry of stored) byScope.set(entry.scope, { label: entry.label, projects: [] });
    for (const project of projectScopes) {
      const current = byScope.get(project.scope);
      if (current === undefined) {
        byScope.set(project.scope, { label: project.label, projects: [project] });
      } else {
        current.projects.push(project);
        if (current.label.length === 0) current.label = project.label;
      }
    }
    const config = yield* store.config.pipe(Effect.mapError(storeFailure));
    const scopes: Array<MemoryScopeSummary> = [];
    const native: Array<MemoryNativeScope> = [];
    for (const [scope, entry] of byScope) {
      const notes = yield* store.notes(scope).pipe(Effect.mapError(storeFailure));
      const deleted = yield* store.deleted(scope).pipe(Effect.mapError(storeFailure));
      const key = repoKeyOf(scope);
      const consolidationTaskId = key === undefined ? undefined : config.consolidation?.[key];
      scopes.push({
        scope,
        label: entry.label,
        notes: notes.map(summaryOf),
        deleted,
        ...(key === undefined ? {} : { projectIds: entry.projects.map((p) => p.projectId) }),
        ...(consolidationTaskId === undefined ? {} : { consolidationTaskId }),
      });
      const first = entry.projects[0];
      if (first === undefined) continue;
      const dir = yield* claudeDirFor(first.workspaceRoot);
      if (dir === undefined) continue;
      const nativeNotes = yield* readDirNotes(dir, "agent");
      if (nativeNotes.length === 0) continue;
      native.push({ scope, label: entry.label, directory: dir, notes: nativeNotes.map(summaryOf) });
    }
    return {
      enabled: yield* enabled,
      directory: store.directory,
      scopes,
      native,
      promoteAvailable: Option.isSome(yield* instructionsWriter),
    } satisfies MemoryListResult;
  }).pipe(Effect.withSpan("MemoryService.list"));

  const nativeScopeDir = Effect.fn("MemoryService.nativeScopeDir")(function* (
    scope: MemoryScopeId,
  ) {
    const project = (yield* projects.all).find((candidate) => candidate.scope === scope);
    return project === undefined ? undefined : yield* claudeDirFor(project.workspaceRoot);
  });

  const read = Effect.fn("MemoryService.read")(function* (input: MemoryReadInput) {
    if (input.source === "claude") {
      const dir = yield* nativeScopeDir(input.scope);
      const note =
        dir === undefined
          ? undefined
          : (yield* readDirNotes(dir, "agent")).find((candidate) => candidate.name === input.name);
      if (note === undefined) return yield* notFound(input.name);
      return { note, live: true, revisions: [] } satisfies MemoryReadResult;
    }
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
    return { note, live: current !== undefined, revisions } satisfies MemoryReadResult;
  });

  const write = Effect.fn("MemoryService.write")(function* (input: MemoryWriteInput) {
    const text = yield* screen(input);
    const name = yield* validName(input.name ?? memoryNameFromText(text.title) ?? "");
    const current = yield* store.read(input.scope, name).pipe(Effect.mapError(storeFailure));
    if (input.name === undefined && current !== undefined) {
      return yield* new MemoryError({
        code: "conflict",
        message: `A note named ${name} exists. Pick another title.`,
      });
    }
    if (current === undefined) {
      const count = (yield* store.notes(input.scope).pipe(Effect.mapError(storeFailure))).length;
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
    return { scope: input.scope, name, ...result } satisfies MemoryMutationResult;
  });

  const remove = Effect.fn("MemoryService.remove")(function* (input: MemoryNoteRef) {
    const revisionId = yield* store
      .remove(input.scope, input.name)
      .pipe(Effect.mapError(storeFailure));
    if (revisionId === undefined) return yield* notFound(input.name);
    return { ...input, revisionId } satisfies MemoryMutationResult;
  });

  const restore = Effect.fn("MemoryService.restore")(function* (input: MemoryRestoreInput) {
    const revision = yield* store
      .readRevision(input.scope, input.name, input.revisionId)
      .pipe(Effect.mapError(storeFailure));
    if (revision === undefined) {
      return yield* new MemoryError({ code: "not_found", message: "That revision is gone." });
    }
    const result = yield* store
      .write(input.scope, { ...revision, updatedAt: yield* now }, "restore")
      .pipe(Effect.mapError(storeFailure));
    return { scope: input.scope, name: input.name, ...result } satisfies MemoryMutationResult;
  });

  const undo = Effect.fn("MemoryService.undo")(function* (input: MemoryUndoInput) {
    if (input.revisionId !== undefined) {
      return yield* restore({ ...input, revisionId: input.revisionId });
    }
    // The save created the note: undoing it removes the note again (restorable from Deleted).
    const revisionId = yield* store
      .remove(input.scope, input.name)
      .pipe(Effect.mapError(storeFailure));
    return {
      scope: input.scope,
      name: input.name,
      ...(revisionId === undefined ? {} : { revisionId }),
    } satisfies MemoryMutationResult;
  });

  const purge = Effect.fn("MemoryService.purge")(function* (input: MemoryNoteRef) {
    yield* store.purge(input.scope, input.name).pipe(Effect.mapError(storeFailure));
    return { ...input } satisfies MemoryMutationResult;
  });

  const confirm = Effect.fn("MemoryService.confirm")(function* (input: MemoryConfirmInput) {
    const current = yield* store.read(input.scope, input.name).pipe(Effect.mapError(storeFailure));
    if (current === undefined) return yield* notFound(input.name);
    const result = yield* store
      .write(
        input.scope,
        input.confirmed ? { ...current, confirmed: true } : unconfirmed(current),
        "confirm",
      )
      .pipe(Effect.mapError(storeFailure));
    return { scope: input.scope, name: input.name, ...result } satisfies MemoryMutationResult;
  });

  const codexNotes = Effect.fn("MemoryService.codexNotes")(function* () {
    const dir = yield* projects.codexMemoryDirectory;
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
        title: singleLine(heading ?? `Codex ${stem}`).slice(0, MEMORY_TITLE_MAX_LENGTH),
        description: singleLine(first ?? `Codex memory file ${entry}`).slice(
          0,
          MEMORY_DESCRIPTION_MAX_LENGTH,
        ),
        writer: "import:codex",
        body: contents,
      });
    }
    return notes;
  });

  const importNotes = Effect.fn("MemoryService.importNotes")(function* (input: MemoryImportInput) {
    let scope: MemoryScopeId;
    let candidates: ReadonlyArray<MemoryNote>;
    if (input.source === "claude") {
      if (input.projectId === undefined) {
        return yield* invalid("Pick the project whose Claude Code memory to import.");
      }
      const resolved = yield* projectScope(input.projectId);
      scope = resolved.scope;
      const dir = yield* claudeDirFor(resolved.workspaceRoot);
      candidates =
        dir === undefined
          ? []
          : (yield* readDirNotes(dir, "import:claude")).map((note) => ({
              ...note,
              writer: "import:claude" as const,
            }));
    } else {
      scope = GLOBAL_SCOPE;
      candidates = yield* codexNotes();
    }
    const existing = new Set(
      (yield* store.notes(scope).pipe(Effect.mapError(storeFailure))).map((note) => note.name),
    );
    const imported: Array<string> = [];
    const skipped: Array<string> = [];
    const at = yield* now;
    for (const note of candidates) {
      if (existing.has(note.name) || existing.size >= MEMORY_NOTES_PER_SCOPE_MAX) {
        skipped.push(note.name);
        continue;
      }
      const screened = screenNoteText({
        title: note.title,
        description: note.description.length > 0 ? note.description : note.title,
        body: note.body,
      });
      if (typeof screened === "string") {
        skipped.push(note.name);
        continue;
      }
      yield* store
        .write(
          scope,
          {
            ...note,
            ...screened,
            createdAt: note.createdAt ?? at,
            updatedAt: at,
          },
          "import",
        )
        .pipe(Effect.mapError(storeFailure));
      existing.add(note.name);
      imported.push(note.name);
    }
    return { scope, imported, skipped } as MemoryImportResult;
  });

  const promote = Effect.fn("MemoryService.promote")(function* (input: MemoryPromoteInput) {
    const instructions = yield* instructionsWriter;
    if (Option.isNone(instructions)) {
      return yield* unavailable("This server cannot edit instructions yet.");
    }
    const note = yield* store.read(input.scope, input.name).pipe(Effect.mapError(storeFailure));
    if (note === undefined) return yield* notFound(input.name);
    const text = `- ${note.description}${note.body.length > 0 ? `\n\n${note.body}` : ""}`;
    yield* instructions.value
      .append(input.projectId === undefined ? "env" : { projectId: input.projectId }, text)
      .pipe(Effect.mapError((error) => unavailable(error.message)));
    // Once it is an instruction, the note would only repeat it.
    const revisionId = yield* store
      .remove(input.scope, input.name)
      .pipe(Effect.mapError(storeFailure));
    return {
      scope: input.scope,
      name: input.name,
      ...(revisionId === undefined ? {} : { revisionId }),
    } satisfies MemoryMutationResult;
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
    const current = (yield* store.config.pipe(Effect.mapError(storeFailure))).consolidation?.[key];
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
      return {
        scope: resolved.scope,
        scheduledTaskId: null,
      } satisfies MemorySetConsolidationResult;
    }
    if (input.modelSelection === undefined) {
      return yield* invalid("Pick the model consolidation runs on.");
    }
    const saved = yield* tasks
      .upsert({
        ...(current === undefined ? {} : { id: current }),
        title: MEMORY_CONSOLIDATION_TITLE,
        prompt: MEMORY_CONSOLIDATION_PROMPT,
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "04:00" },
        projectId: input.projectId,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: input.modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        createdBy: "user",
      })
      .pipe(Effect.mapError((error) => unavailable(error.message)));
    yield* store
      .updateConfig((config) => ({
        ...config,
        consolidation: { ...config.consolidation, [key]: saved.task.id },
      }))
      .pipe(Effect.mapError(storeFailure));
    return {
      scope: resolved.scope,
      scheduledTaskId: saved.task.id,
    } satisfies MemorySetConsolidationResult;
  });

  return MemoryService.of({
    enabled,
    indexFor,
    agentSave,
    agentUpdate,
    agentDelete,
    agentRead,
    agentSearch,
    takeExecWrites,
    list,
    read,
    write,
    remove,
    restore,
    undo,
    purge,
    confirm,
    importNotes,
    promote,
    setConsolidation,
  });
});

export const layer = Layer.effect(MemoryService, make);
