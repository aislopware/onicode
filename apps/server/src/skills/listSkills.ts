import {
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerSettings,
  type SkillFileRead,
  type SkillProviderView,
  type SkillRow,
  SkillsError,
  type SkillsList,
  type ThreadId,
  type ThreadToolOverrides,
} from "@onicode/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@onicode/shared/agentTools";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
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
import { ONICODE_SKILL_SCOPE } from "./providerSkills.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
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

/** Providers that apply Onicode's skill switches to their own skills. */
const SWITCHABLE_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "opencode",
  "antigravity",
]);

/** An upstream MCP server's skill (SEP-2640): a `skill://<name>/SKILL.md` resource. */
const MCP_SKILL_URI = /^skill:\/\/([^/]+)\/SKILL\.md$/i;

export interface McpSkill {
  readonly server: string;
  readonly name: string;
  readonly description?: string;
}

function switchUnsupported(
  driver: ProviderDriverKind,
  skill: {
    readonly name: string;
    readonly path: string;
    readonly displayName?: string | undefined;
  },
) {
  if (!SWITCHABLE_DRIVERS.has(driver)) return true;
  if (driver !== "antigravity") return false;
  // agy turns a plugin on or off whole, and its skills.json `exclude` matches folder names only.
  const folder = skill.path.replaceAll("\\", "/").split("/").at(-2);
  return skill.displayName?.includes(":") === true || folder !== skill.name;
}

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
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const switches = (name: string) => ({
    settingsEnabled: !isSkillDisabled(project.disabledSkills, name),
    enabled: !isSkillDisabled(effective.disabledSkills, name),
  });
  interface Row {
    base: Omit<SkillRow, "providers" | "settingsEnabled" | "enabled">;
    readonly providers: Array<SkillProviderView>;
  }
  const installed = new Map<string, Row>();
  const linked = new Map<string, Row>();
  for (const skill of input.stored) {
    const native = skill.source._tag === "native" ? skill.source : undefined;
    (native === undefined ? installed : linked).set(skill.name.toLowerCase(), {
      base: {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        origin: native === undefined ? "onicode" : "native",
        ...(native === undefined
          ? {
              slug: skill.slug,
              installedAt: skill.installedAt,
              updatedAt: skill.updatedAt,
            }
          : { path: native.path, driver: native.driver }),
        source: skill.source,
      },
      providers: [],
    });
  }
  // Rows made from a copy Onicode delivered, which names the provider it went to.
  const deliveredOnly = new Set<string>();
  const linkedRow = (
    provider: ServerProvider,
    skill: ServerProvider["skills"][number],
    delivered = false,
  ): Row => {
    const key = skill.name.toLowerCase();
    const base: Row["base"] = {
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      origin: "native",
      path: skill.path,
      driver: provider.driver,
      source: { _tag: "native", driver: provider.driver, path: skill.path },
    };
    const existing = linked.get(key);
    if (existing !== undefined) {
      // The provider whose own folder holds the skill owns the row, whichever is listed first.
      if (!delivered && deliveredOnly.delete(key)) existing.base = base;
      return existing;
    }
    const row: Row = { base, providers: [] };
    linked.set(key, row);
    if (delivered) deliveredOnly.add(key);
    return row;
  };
  const addView = (row: Row, view: SkillProviderView) => {
    if (!row.providers.some((entry) => entry.instanceId === view.instanceId)) {
      row.providers.push(view);
    }
  };
  for (const provider of input.providers) {
    if (!provider.enabled) continue;
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      const key = skill.name.toLowerCase();
      if (skill.scope === ONICODE_SKILL_SCOPE) {
        const own = installed.get(key);
        if (own !== undefined) addView(own, { instanceId: provider.instanceId });
        else
          addView(linkedRow(provider, skill, true), {
            instanceId: provider.instanceId,
            delivered: true,
          });
        continue;
      }
      if (!skill.enabled) continue;
      const own = installed.get(key);
      if (own !== undefined) addView(own, { instanceId: provider.instanceId, shadowed: true });
      addView(linkedRow(provider, skill), {
        instanceId: provider.instanceId,
        ...(skill.scope === undefined ? {} : { scope: skill.scope }),
        ...(switchUnsupported(provider.driver, skill) ? { switchUnsupported: true } : {}),
      });
    }
  }
  const rows: Array<SkillRow> = [
    ...[...installed.values(), ...linked.values()].map((row): SkillRow => ({
      ...row.base,
      providers: row.providers,
      ...switches(row.base.name),
    })),
    ...(input.mcpSkills ?? []).map((skill): SkillRow => ({
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      origin: "mcp",
      mcpServer: skill.server,
      providers: [],
      ...switches(skill.name),
    })),
  ];
  return {
    revision: input.revision,
    skills: rows.toSorted(
      (left, right) =>
        left.name.localeCompare(right.name) || left.origin.localeCompare(right.origin),
    ),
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

const readAnySkill = Effect.fnUntraced(function* (
  target: SkillsListTarget & { readonly name: string; readonly file?: string | undefined },
) {
  const store = yield* SkillStore;
  const path = yield* Path.Path;
  const key = target.name.toLowerCase();
  const stored = (yield* store.list).find((skill) => skill.name.toLowerCase() === key);
  if (stored !== undefined) {
    const read = yield* store.read(stored.slug, target.file);
    const file: SkillFileRead = {
      name: stored.name,
      origin: stored.source._tag === "native" ? "native" : "onicode",
      directory: stored.directory,
      file: target.file ?? "SKILL.md",
      text: read.text,
      ...(read.truncated ? { truncated: true } : {}),
      files: read.files,
    };
    return { file, sourceKind: skillSourceKind(stored.source) };
  }
  const { cwd, providers } = yield* threadToolsContext(target);
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
    const skill = (workspace?.skills ?? provider.skills).find(
      (candidate) =>
        candidate.name.toLowerCase() === key && candidate.scope !== ONICODE_SKILL_SCOPE,
    );
    if (skill === undefined || path.basename(skill.path).toLowerCase() !== "skill.md") continue;
    const directory = path.dirname(skill.path);
    const read = yield* readSkillFile(directory, target.file);
    const file: SkillFileRead = {
      name: skill.name,
      origin: "native",
      directory,
      file: target.file ?? "SKILL.md",
      text: read.text,
      ...(read.truncated ? { truncated: true } : {}),
      files: read.files,
    };
    return { file, sourceKind: "native" as const };
  }
  const mcp = (yield* listMcpSkills(target.thread?.id)).find(
    (skill) => skill.name.toLowerCase() === key,
  );
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  if (mcp !== undefined && Option.isSome(pool) && target.thread !== undefined) {
    const file = target.file ?? "SKILL.md";
    const result = yield* pool.value
      .readResource(target.thread.id, mcp.server, `skill://${mcp.name}/${file}`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new SkillsError({
              reason: "fetch-failed",
              message: `${mcp.server} couldn't read ${file} of ${mcp.name}.`,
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
    const read: SkillFileRead = { name: mcp.name, origin: "mcp", file, text, files: [] };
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
