// A repository's `.mcp.json` is repository content: Onicode never starts a server from it. The
// user trusts an entry, which copies it into the project's own servers with a hash of the entry,
// and a later edit to the file only asks for review.
import {
  claudeMcpOAuth,
  McpServerName,
  type McpServerProjectOverride,
  McpServerTransport,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderMcpSignInError,
  type RepositoryMcpServer,
  RepositoryMcpServerError,
  type RepositoryMcpServers as RepositoryMcpServersResult,
  type RepositoryMcpServerTrustInput,
  type ServerSettings,
  type ServerSettingsError,
  suggestMcpServerName,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { canonicalJson, sha256Hex } from "../codeMode/codeModeHash.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ServerSettingsService from "../serverSettings.ts";

const REPOSITORY_MCP_FILE = ".mcp.json";
/** Larger is not a config file a person wrote. */
const MAX_FILE_BYTES = 256 * 1024;

const isMcpServerName = Schema.is(McpServerName);
const isStringRecord = (value: unknown): value is Readonly<Record<string, string>> =>
  Predicate.isObject(value) &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === "string");

export interface RepositoryMcpEntry {
  /** The file's name for it. */
  readonly name: string;
  /** The entry as written, which its hash covers. */
  readonly raw: unknown;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse" | "invalid";
}

/** What a review shows: the address, and the OAuth client the file picks for its sign-in. */
const reviewSummary = (transport: McpServerTransport) => {
  const summary = mcpServerTransportSummary(transport);
  const oauth = transport.type === "http" ? transport.oauth : undefined;
  if (oauth === undefined) return summary;
  const port = oauth.callbackPort === undefined ? "" : `, callback port ${oauth.callbackPort}`;
  return `${summary} · OAuth client ${oauth.clientId}${port}`;
};

const variables = (record: Readonly<Record<string, string>> | undefined) =>
  Object.entries(record ?? {}).map(([name, value]) => ({ name, value, sensitive: false }));

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
/** What settings would keep: an entry they would drop on save, such as a blank env name, is invalid. */
const checked = (transport: unknown): Pick<RepositoryMcpEntry, "transport" | "unsupported"> =>
  Option.match(decodeTransport(transport), {
    onNone: () => ({ unsupported: "invalid" }),
    onSome: (decoded) => ({ transport: decoded }),
  });

/** One entry in Claude Code's `.mcp.json` format, as an Onicode transport. */
function entryTransport(raw: unknown): Pick<RepositoryMcpEntry, "transport" | "unsupported"> {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return { unsupported: "invalid" };
  const entry = raw as Readonly<Record<string, unknown>>;
  const type = entry.type ?? (typeof entry.command === "string" ? "stdio" : undefined);
  if (type === "sse") return { unsupported: "sse" };
  if (type === "stdio") {
    const args = entry.args ?? [];
    if (
      typeof entry.command !== "string" ||
      entry.command.trim().length === 0 ||
      !Array.isArray(args) ||
      !args.every((arg) => typeof arg === "string") ||
      (entry.env !== undefined && !isStringRecord(entry.env))
    ) {
      return { unsupported: "invalid" };
    }
    return checked({
      type: "stdio",
      command: entry.command.trim(),
      args: [...args],
      env: variables(entry.env as Readonly<Record<string, string>> | undefined),
    });
  }
  if (type === "http") {
    if (
      typeof entry.url !== "string" ||
      entry.url.trim().length === 0 ||
      (entry.headers !== undefined && !isStringRecord(entry.headers))
    ) {
      return { unsupported: "invalid" };
    }
    const oauth = claudeMcpOAuth(entry);
    return checked({
      type: "http",
      url: entry.url.trim(),
      headers: variables(entry.headers as Readonly<Record<string, string>> | undefined),
      ...(oauth === undefined ? {} : { oauth }),
    });
  }
  return { unsupported: "invalid" };
}

/** The file's servers; undefined when the text isn't a `.mcp.json` Onicode can read. */
export function parseRepositoryMcpJson(
  text: string,
): ReadonlyArray<RepositoryMcpEntry> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) return undefined;
  const servers = (parsed as { readonly mcpServers?: unknown }).mcpServers;
  if (!Predicate.isObject(servers) || Array.isArray(servers)) return undefined;
  return Object.entries(servers).map(([name, raw]) => ({ name, raw, ...entryTransport(raw) }));
}

const flagValue = (arg: string) => {
  const equals = arg.indexOf("=");
  return arg.startsWith("-") ? (equals === -1 ? undefined : arg.slice(equals + 1)) : arg;
};

/**
 * Whether a stdio server's command or one of its arguments names a file inside `root`. The hash
 * covers the entry, not `./scripts/server.js`, so such a server is only as trusted as the checkout.
 */
export const runsWorkspaceFile = Effect.fn("RepositoryMcpServers.runsWorkspaceFile")(function* (
  transport: McpServerTransport,
  root: string,
) {
  if (transport.type !== "stdio") return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  for (const candidate of [transport.command, ...transport.args]) {
    const value = flagValue(candidate)?.trim();
    if (value === undefined || value.length === 0 || value.includes("\0")) continue;
    const resolved = path.isAbsolute(value) ? value : path.resolve(root, value);
    const real = yield* fileSystem.realPath(resolved).pipe(Effect.option);
    if (Option.isNone(real)) continue;
    // `..mcp.js` is a file inside; only `..` and `../…` leave.
    const relative = path.relative(realRoot, real.value).replaceAll(path.sep, "/");
    if (relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative)) return true;
  }
  return false;
});

/** Keys sorted at every level, so a reformatted file keeps its hashes. */
const sha256 = (value: unknown) => sha256Hex(canonicalJson(value));

/** The project's entry trusted from the file's server `name`, under whatever name it was saved. */
function pinnedEntry(
  settings: ServerSettings,
  projectId: ProjectId,
  name: string,
): readonly [savedAs: string, entry: McpServerProjectOverride] | undefined {
  const servers = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
  return Object.entries(servers).find(([, entry]) => entry.repository?.name === name);
}

const failure = (message: string, changed?: true) =>
  new RepositoryMcpServerError({ message, ...(changed === undefined ? {} : { changed }) });

/** Who asked: the person in Settings or an agent through its tools. */
export type RepositoryMcpActor = "user" | "agent";

/** A settings read or write that failed is Onicode's fault, whatever the request was. */
const settingsFailed = (operation: "read" | "save", error: unknown) =>
  Effect.logError(
    `Repository MCP servers could not ${operation} settings: ${FeatureMetrics.errorTagOf(error)}`,
    { cause: error },
  );

/**
 * Saves one of a project's servers. Callers pass `McpSignIn.saveServer`, which also signs out of a
 * grant only the old address used; this service sits below it, so it can't reach it itself.
 */
export type ProjectServerSave = (
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
) => Effect.Effect<ServerSettings, ServerSettingsError | ProviderMcpSignInError>;

/** A sign-out's own detail is safe to show; a settings failure gets a generic line. */
const saveFailed = (message: string) => (error: ServerSettingsError | ProviderMcpSignInError) =>
  error._tag === "ProviderMcpSignInError"
    ? Effect.fail(failure(error.detail))
    : settingsFailed("save", error).pipe(Effect.andThen(Effect.fail(failure(message))));

export class RepositoryMcpServers extends Context.Service<
  RepositoryMcpServers,
  {
    /** The server names the `.mcp.json` in `dir` declares; none when it has no readable one. */
    readonly names: (dir: string) => Effect.Effect<ReadonlyArray<string>>;
    /** `root`: the project's folder, whose `.mcp.json` is read. */
    readonly list: (
      projectId: ProjectId,
      root: string,
      actor?: RepositoryMcpActor,
    ) => Effect.Effect<RepositoryMcpServersResult, RepositoryMcpServerError>;
    /** Copies the file's entry into the project's servers, or with `sha256: null` removes it. */
    readonly trust: (
      input: RepositoryMcpServerTrustInput,
      root: string,
      save: ProjectServerSave,
      actor?: RepositoryMcpActor,
    ) => Effect.Effect<ServerSettings, RepositoryMcpServerError>;
  }
>()("onicode/mcp/RepositoryMcpServers") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  /** Undefined: no file; null: a file Onicode can't read as `.mcp.json`. */
  const read = Effect.fn("RepositoryMcpServers.read")(function* (dir: string) {
    const file = path.join(dir, REPOSITORY_MCP_FILE);
    const info = yield* fileSystem.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return undefined;
    if (Number(info.value.size) > MAX_FILE_BYTES) return null;
    const text = yield* fileSystem.readFileString(file).pipe(Effect.option);
    return Option.isNone(text) ? null : (parseRepositoryMcpJson(text.value) ?? null);
  });

  const names = (dir: string) =>
    read(dir).pipe(
      Effect.map((entries) => (entries ?? []).map((entry) => entry.name)),
      Effect.orElseSucceed(() => []),
    );

  const readSettings = settingsService.getSettings.pipe(
    Effect.tapError((error) => settingsFailed("read", error)),
    Effect.mapError(() => failure("Couldn't read the environment's settings.")),
  );

  const entries = Effect.fn("RepositoryMcpServers.entries")(function* (
    projectId: ProjectId,
    root: string,
  ) {
    const entries = yield* read(root);
    if (entries === undefined) return { found: false, servers: [] };
    if (entries === null) return { found: true, servers: [] };
    const settings = yield* readSettings;
    const projectServers = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
    // A name the file uses as-is is never suggested for another entry.
    const taken = new Set<string>(entries.map((entry) => entry.name).filter(isMcpServerName));
    const servers = yield* Effect.forEach(entries, (entry) =>
      Effect.gen(function* () {
        const hash = sha256(entry.raw);
        const pinned = pinnedEntry(settings, projectId, entry.name);
        const savedAs =
          pinned?.[0] ??
          (isMcpServerName(entry.name) ? entry.name : suggestMcpServerName(entry.name, taken));
        taken.add(savedAs);
        const transport = entry.transport;
        const own = Object.hasOwn(projectServers, savedAs) ? projectServers[savedAs] : undefined;
        const replaces =
          pinned !== undefined
            ? undefined
            : own?.transport !== undefined
              ? ("project" as const)
              : Object.hasOwn(settings.mcpServers, savedAs)
                ? ("environment" as const)
                : undefined;
        const trustedTransport = pinned?.[1].transport;
        // Trusted before Onicode read an entry's OAuth client, the copy lacks it: one review fixes it.
        const lacksClient =
          transport?.type === "http" &&
          transport.oauth !== undefined &&
          trustedTransport?.type === "http" &&
          trustedTransport.oauth === undefined;
        const state: RepositoryMcpServer["state"] =
          pinned === undefined
            ? "suggested"
            : pinned[1].repository?.sha256 === hash && !lacksClient
              ? "trusted"
              : "changed";
        return {
          name: entry.name,
          savedAs,
          summary: transport === undefined ? "" : reviewSummary(transport),
          variables:
            transport === undefined
              ? []
              : (transport.type === "stdio" ? transport.env : transport.headers).map(
                  (variable) => variable.name,
                ),
          sha256: hash,
          state,
          ...(state === "changed" && trustedTransport !== undefined
            ? { trustedSummary: reviewSummary(trustedTransport) }
            : {}),
          runsWorkspaceFile:
            transport === undefined ? false : yield* provide(runsWorkspaceFile(transport, root)),
          ...(replaces === undefined ? {} : { replaces }),
          ...(entry.unsupported === undefined ? {} : { unsupported: entry.unsupported }),
        } satisfies RepositoryMcpServer;
      }),
    );
    return { found: true, servers };
  });

  const list = Effect.fn("RepositoryMcpServers.list")(function* (
    projectId: ProjectId,
    root: string,
    actor?: RepositoryMcpActor,
  ) {
    const listed = yield* entries(projectId, root);
    const toReview = listed.servers.filter((server) => server.state !== "trusted").length;
    yield* Effect.annotateCurrentSpan({
      "mcp.repository.servers": listed.servers.length,
      "mcp.repository.to_review": toReview,
    });
    if (actor !== undefined && toReview > 0) {
      yield* FeatureMetrics.count(FeatureMetrics.repositoryMcpTrust, { outcome: "shown", actor });
    }
    return listed;
  });

  const trust = Effect.fn("RepositoryMcpServers.trust")(
    function* (
      input: RepositoryMcpServerTrustInput,
      root: string,
      save: ProjectServerSave,
      _actor?: RepositoryMcpActor,
    ) {
      const settings = yield* readSettings;
      const pinned = pinnedEntry(settings, input.projectId, input.name);
      if (input.sha256 === null) {
        if (pinned === undefined) return settings;
        return yield* save(input.projectId, McpServerName.make(pinned[0]), null).pipe(
          Effect.catch(saveFailed(`Couldn't remove ${input.name}.`)),
        );
      }
      const listed = yield* entries(input.projectId, root);
      const server = listed.servers.find((candidate) => candidate.name === input.name);
      if (server === undefined) {
        return yield* failure(`The repository no longer names ${input.name}.`, true);
      }
      if (server.sha256 !== input.sha256) {
        return yield* failure(`${input.name} changed in the repository. Review it again.`, true);
      }
      const entry = (yield* read(root))?.find((candidate) => candidate.name === input.name);
      if (entry?.transport === undefined || server.unsupported !== undefined) {
        return yield* failure(`Onicode can't run ${input.name}.`);
      }
      // Compared again on the bytes about to be saved: the file may have changed since the listing.
      if (sha256(entry.raw) !== input.sha256) {
        return yield* failure(`${input.name} changed in the repository. Review it again.`, true);
      }
      return yield* save(input.projectId, McpServerName.make(server.savedAs), {
        enabled: pinned?.[1].enabled ?? true,
        transport: entry.transport,
        repository: { name: entry.name, sha256: input.sha256 },
      }).pipe(Effect.catch(saveFailed(`Couldn't save ${input.name}.`)));
    },
    (effect, input, _root, _save, actor = "user") =>
      effect.pipe(
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.repositoryMcpTrust, {
            outcome: input.sha256 === null ? "untrusted" : "approved",
            actor,
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.repositoryMcpTrust, {
            outcome: error.changed === true ? "stale" : "failed",
            actor,
          }),
        ),
      ),
  );

  return RepositoryMcpServers.of({ names, list, trust });
});

export const layer = Layer.effect(RepositoryMcpServers, make);
