import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type SkillFileRead,
  SkillsError,
  type SkillsList,
  type ThreadId,
  type ThreadToolOverrides,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { UpstreamMcpPool } from "../codeMode/upstream/UpstreamMcpPool.ts";
import {
  type AgentToolsThread,
  threadToolsContext as readToolsContext,
} from "../mcp/resolveAgentTools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { type McpSkill, resolveSkillCatalog, resolveSkillReadTarget } from "./resolveSkills.ts";
import { recordSkillAction, skillSourceKind } from "./skillTelemetry.ts";
import { readSkillFile } from "./skillTree.ts";
import { SkillStore, type StoredSkill } from "./SkillStore.ts";

const threadToolsContext = (input: Parameters<typeof readToolsContext>[0]) =>
  readToolsContext(input).pipe(
    Effect.mapError(
      (cause) =>
        new SkillsError({ reason: "io", message: "Couldn't read Onicode's settings.", cause }),
    ),
  );

/** An upstream MCP server's skill (SEP-2640): a `skill://<name>/SKILL.md` resource. */
const MCP_SKILL_URI = /^skill:\/\/([^/]+)\/SKILL\.md$/i;

/**
 * One row per skill: the store's installed skills, the skills linked from providers' folders, and
 * the thread's upstream MCP skills. Each row says how every provider gets it: from its own
 * folder (`scope`), delivered by Onicode, or hidden by the provider's own skill of that name.
 */
export function buildSkillsList(input: {
  readonly revision: number;
  readonly stored: ReadonlyArray<StoredSkill>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly cwd: string | undefined;
  readonly mcpSkills?: ReadonlyArray<McpSkill>;
}): SkillsList {
  return {
    revision: input.revision,
    skills: resolveSkillCatalog(input).rows,
  };
}

/** The skills the thread's hub-routed MCP servers offer; a server that fails to list adds none. */
const listMcpSkills = Effect.fn("Skills.listMcp")(function* (threadId: ThreadId | undefined) {
  if (threadId === undefined) return [];
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  if (Option.isNone(pool)) return [];
  const servers = yield* pool.value.serversForThread(threadId);
  const listed = pool.value.listed(threadId);
  const perServer = yield* Effect.forEach(
    servers.filter((server) => listed.get(server)?.resources === true),
    (server) =>
      pool.value.listResources(threadId, server).pipe(
        Effect.map((resources) =>
          resources.flatMap((resource): ReadonlyArray<McpSkill> => {
            const match = MCP_SKILL_URI.exec(resource.uri);
            if (match === null) return [];
            return [
              {
                server,
                name: match[1]!,
                ...(resource.description === undefined
                  ? {}
                  : { description: resource.description }),
              },
            ];
          }),
        ),
        Effect.orElseSucceed((): ReadonlyArray<McpSkill> => []),
      ),
    { concurrency: 4 },
  );
  return perServer.flat();
});

export interface SkillsListTarget {
  readonly projectId: ProjectId | null;
  readonly thread?: (AgentToolsThread & { readonly id: ThreadId }) | undefined;
}

/** The thread asked about, or the project, as `SkillsListInput` names them. */
export const skillsTarget = Effect.fn("Skills.target")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
}) {
  if (input.threadId === undefined) {
    return { projectId: input.projectId ?? null } satisfies SkillsListTarget;
  }
  const threadId = input.threadId;
  const { thread } = yield* (yield* ThreadManagementService.ThreadManagementService)
    .getLiveThreadRecords(threadId, [])
    .pipe(
      Effect.mapError(
        (cause) =>
          new SkillsError({ reason: "not-found", message: `No thread ${threadId}.`, cause }),
      ),
    );
  return { projectId: thread.projectId, thread } satisfies SkillsListTarget;
});

const buildList = Effect.fnUntraced(function* (
  target: SkillsListTarget,
  options?: { readonly rescan?: boolean },
) {
  const store = yield* SkillStore;
  const { cwd, settings, providers } = yield* threadToolsContext({
    ...target,
    ...(options?.rescan === false ? { rescan: false } : {}),
  });
  return buildSkillsList({
    revision: yield* store.revision,
    stored: yield* store.list,
    providers,
    settings,
    projectId: target.projectId,
    overrides: target.thread?.toolOverrides,
    cwd,
    mcpSkills: yield* listMcpSkills(target.thread?.id),
  });
});

/**
 * What clients and agents list: for a thread, its folder's skills and its own switches. `actor`
 * tells an agent's tool call from a client's view, for the list metric.
 */
export const listSkills = Effect.fn("Skills.list")(
  function* (target: SkillsListTarget, _actor: "agent" | "user") {
    const list = yield* buildList(target);
    yield* Effect.annotateCurrentSpan({
      "skills.count": list.skills.length,
      "skills.enabled_count": list.skills.filter((skill) => skill.enabled).length,
    });
    return list;
  },
  (effect, _target, actor) => recordSkillAction<SkillsList>("list", undefined, actor)(effect),
);

const decoder = new TextDecoder();

/** A file of any listed skill by name: Onicode's first, then a provider's own, then MCP. */
export const readSkill = Effect.fn("Skills.read")(function* (
  target: SkillsListTarget & { readonly name: string; readonly file?: string | undefined },
) {
  const { file } = yield* readAnySkill(target).pipe(
    recordSkillAction("read", (read) => read.sourceKind),
  );
  yield* Effect.annotateCurrentSpan({
    "skills.read_bytes": FeatureMetrics.utf8Bytes(file.text),
    "skills.read_truncated": file.truncated === true,
  });
  return file;
});

export const readAnySkill = Effect.fnUntraced(function* (
  target: SkillsListTarget & { readonly name: string; readonly file?: string | undefined },
) {
  const store = yield* SkillStore;
  const path = yield* Path.Path;
  const stored = yield* store.list;
  const storedMatch = resolveSkillReadTarget(
    resolveSkillCatalog({
      stored,
      providers: [],
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      overrides: undefined,
    }),
    target.name,
  );
  if (storedMatch?.kind === "onicode") {
    const read = yield* store.read(storedMatch.slug, target.file);
    const file: SkillFileRead = {
      name: storedMatch.name,
      origin: "onicode",
      ...(storedMatch.originLabel === undefined ? {} : { originLabel: storedMatch.originLabel }),
      ...(storedMatch.originDetail === undefined ? {} : { originDetail: storedMatch.originDetail }),
      directory: storedMatch.directory,
      file: target.file ?? "SKILL.md",
      text: read.text,
      ...(read.truncated ? { truncated: true } : {}),
      files: read.files,
    };
    return { file, sourceKind: skillSourceKind(storedMatch.source) };
  }
  const { cwd, settings, providers } = yield* threadToolsContext(target);
  const mcpSkills = yield* listMcpSkills(target.thread?.id);
  const match = resolveSkillReadTarget(
    resolveSkillCatalog({
      stored,
      providers,
      settings,
      projectId: target.projectId,
      overrides: target.thread?.toolOverrides,
      cwd,
      mcpSkills,
    }),
    target.name,
  );
  if (match?.kind === "native") {
    const directory = path.dirname(match.path);
    const read = yield* readSkillFile(directory, target.file);
    const file: SkillFileRead = {
      name: match.name,
      origin: "native",
      ...(match.originLabel === undefined ? {} : { originLabel: match.originLabel }),
      ...(match.originDetail === undefined ? {} : { originDetail: match.originDetail }),
      directory,
      file: target.file ?? "SKILL.md",
      text: read.text,
      ...(read.truncated ? { truncated: true } : {}),
      files: read.files,
    };
    return { file, sourceKind: "native" as const };
  }
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  if (match?.kind === "mcp" && Option.isSome(pool) && target.thread !== undefined) {
    const file = target.file ?? "SKILL.md";
    const result = yield* pool.value
      .readResource(target.thread.id, match.server, `skill://${match.name}/${file}`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new SkillsError({
              reason: "fetch-failed",
              message: `${match.server} couldn't read ${file} of ${match.name}.`,
              cause,
            }),
        ),
      );
    const text = result.contents
      .map((content) =>
        "text" in content && typeof content.text === "string"
          ? content.text
          : "blob" in content && typeof content.blob === "string"
            ? decoder.decode(Buffer.from(content.blob, "base64"))
            : "",
      )
      .join("\n");
    const read: SkillFileRead = {
      name: match.name,
      origin: "mcp",
      ...(match.originLabel === undefined ? {} : { originLabel: match.originLabel }),
      ...(match.originDetail === undefined ? {} : { originDetail: match.originDetail }),
      file,
      text,
      files: [],
    };
    return { file: read, sourceKind: undefined };
  }
  return yield* new SkillsError({
    reason: "not-found",
    message: `No skill called ${target.name} is listed here.`,
  });
});

/**
 * The list now and again after each store, settings or provider change. Only the first list
 * rescans the folder; a rescan publishes a provider change of its own.
 */
export const watchSkills = Effect.fn("Skills.watch")(function* (target: SkillsListTarget) {
  {
    const store = yield* SkillStore;
    const settings = yield* ServerSettingsService.ServerSettingsService;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const changes = Stream.mergeAll(
      [
        store.changes.pipe(
          Stream.drop(1),
          Stream.map(() => undefined),
        ),
        settings.streamChanges.pipe(Stream.map(() => undefined)),
        registry.streamChanges.pipe(Stream.map(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );
    return Stream.concat(
      Stream.fromEffect(listSkills(target, "user")),
      changes.pipe(
        Stream.debounce("200 millis"),
        Stream.mapEffect(() => buildList(target, { rescan: false })),
      ),
    ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)));
  }
});
