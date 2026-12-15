// Onicode is the only MCP path: sessions turn the agents' own servers off, so the servers their
// config files name are copied into Onicode, written values going to the secret store. A copy the
// user has not edited follows later edits of its entry.
import {
  type McpServerConfig,
  McpServerName,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpServerVariable,
  type ProjectId,
  suggestMcpServerName,
} from "@onicode/contracts";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { canonicalJson, sha256Hex } from "../codeMode/codeModeHash.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { configFiles } from "./AgentMcpServers.ts";

const LEDGER_FILE = "native-mcp-imports.json";
/**
 * Each entry a run handled, with the hash of its transport then ("" when not known: switch-offs,
 * and entries from before hashes were kept). Older servers wrote the keys alone.
 */
const Ledger = Schema.fromJsonString(
  Schema.Union([Schema.Array(Schema.String), Schema.Record(Schema.String, Schema.String)]),
);
const decodeLedger = Schema.decodeUnknownOption(Ledger);
const encodeLedger = Schema.encodeSync(Ledger);
const readLedger = (text: string): Map<string, string> =>
  Option.match(decodeLedger(text), {
    onNone: () => new Map(),
    onSome: (ledger) =>
      Array.isArray(ledger)
        ? new Map(ledger.map((key) => [key, ""]))
        : new Map(Object.entries(ledger)),
  });

export interface ShadowedNativeMcpEntry {
  readonly nativeName: string;
  readonly sharedName: string;
  readonly driver: string;
  readonly endpointKey: string;
  readonly status: "shadowed_by_shared";
}

export interface NativeMcpImportResult {
  /** Saved names, copied or updated, environment-wide and per project. */
  readonly environment: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<{ readonly projectId: ProjectId; readonly name: string }>;
  /** Native entries skipped because a synced shared MCP server already targets the same endpoint. */
  readonly shadowed?: ReadonlyArray<ShadowedNativeMcpEntry>;
}

/** Optional source of synced shared MCP servers (live or pending) used to dedupe native imports. */
export class SyncedSharedMcpSource extends Context.Service<
  SyncedSharedMcpSource,
  {
    readonly sharedServers: Effect.Effect<Readonly<Record<string, McpServerConfig>>>;
  }
>()("onicode/mcp/NativeMcpImport/SyncedSharedMcpSource") {}

function normalizeHttpEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const pathname =
      parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
        ? parsed.pathname.slice(0, -1)
        : parsed.pathname;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed;
  }
}

/**
 * Secret-agnostic endpoint identity for an MCP server transport or config. Ignores env values,
 * HTTP headers, and OAuth secrets so synced servers dedupe cleanly against native configs.
 */
export function transportEndpointKey(
  configOrTransport: McpServerTransport | Pick<McpServerConfig, "transport">,
): string {
  const transport =
    "transport" in configOrTransport ? configOrTransport.transport : configOrTransport;
  return canonicalJson(
    transport.type === "stdio"
      ? {
          type: "stdio",
          command: transport.command.trim(),
          args: transport.args,
        }
      : {
          type: "http",
          url: normalizeHttpEndpointUrl(transport.url),
        },
  );
}

/** Checks whether a native MCP transport matches a synced shared MCP server by endpoint. */
function classifyNativeMcpAgainstShared(
  transport: McpServerTransport,
  sharedServers: Readonly<Record<string, Pick<McpServerConfig, "transport">>>,
):
  | {
      readonly status: "shadowed_by_shared";
      readonly sharedName: string;
      readonly endpointKey: string;
    }
  | { readonly status: "unique"; readonly endpointKey: string } {
  const endpointKey = transportEndpointKey(transport);
  for (const [sharedName, server] of Object.entries(sharedServers)) {
    if (transportEndpointKey(server.transport) === endpointKey) {
      return { status: "shadowed_by_shared", sharedName, endpointKey };
    }
  }
  return { status: "unique", endpointKey };
}

type ImportOutcome = NonNullable<
  FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.nativeMcpImports.attributes>["outcome"]
>;

/**
 * What Onicode would run, whatever the name; a server already saved under another name is kept.
 * Saved settings come back with their secrets filled in and marked, so only names and values count.
 */
const transportKey = (transport: McpServerTransport) => {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    variables.map(({ name, value }) => ({ name, value }));
  return canonicalJson(
    transport.type === "stdio"
      ? {
          type: "stdio",
          command: transport.command,
          args: transport.args,
          env: values(transport.env),
        }
      : { type: "http", url: transport.url, headers: values(transport.headers) },
  );
};

/** An OAuth client the user registered on Onicode's copy stays with it over the agent file's. */
const keepOAuth = (
  transport: McpServerTransport,
  current: McpServerTransport | undefined,
): McpServerTransport =>
  transport.type === "http" && current?.type === "http" && current.oauth !== undefined
    ? { ...transport, oauth: current.oauth }
    : transport;

export class NativeMcpImport extends Context.Service<
  NativeMcpImport,
  {
    /**
     * Copies each server the agents' config files name that no earlier run copied. A server the
     * user deleted afterwards is not copied again; a project server waits for its project. An
     * entry edited since its copy updates the copy, unless the user changed or removed it.
     */
    readonly run: Effect.Effect<NativeMcpImportResult>;
    /** {@link run}, if a config file changed since the last run; else only a stat of each. */
    readonly runIfChanged: Effect.Effect<NativeMcpImportResult>;
  }
>()("onicode/mcp/NativeMcpImport") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const initialSharedSource = yield* Effect.serviceOption(SyncedSharedMcpSource);
  // An instance given its own home after startup brings its config file into the next run.
  const currentFiles = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.providerInstances),
    // The run reads the settings again and reports that failure itself.
    Effect.catchCause(() => Effect.succeed({})),
    Effect.flatMap(configFiles),
    Effect.provideService(Path.Path, path),
  );
  const ledgerPath = path.join(config.stateDir, LEDGER_FILE);
  // Startup, each new project and changed files start a run; one at a time, so the ledger is read
  // after it's written.
  const oneRun = yield* Semaphore.make(1);
  /** Each file's modification time and size when the last run read it. */
  const stamps = new Map<string, string>();
  const readStamps = (files: Effect.Success<typeof currentFiles>) =>
    Effect.forEach(files, (file) =>
      fs.stat(file.path).pipe(
        Effect.map((info) => {
          const modified = Option.match(info.mtime, {
            onNone: () => 0,
            onSome: (at) => at.getTime(),
          });
          return `${modified}:${info.size}`;
        }),
        Effect.orElseSucceed(() => "missing"),
        Effect.map((stamp) => [file.path, stamp] as const),
      ),
    );
  // Entries no run can import stay out of the ledger, so a later fix can still import them; this
  // keeps each one counted once per server start instead of on every run.
  const reported = new Set<string>();

  const runUnlocked = Effect.gen(function* () {
    // Read before the files, so a write during the run starts another one. Kept only once the run
    // saved everything, so a failed run is tried again.
    const files = yield* currentFiles;
    const readNow = yield* readStamps(files);
    const ledgerText = yield* fs.readFileString(ledgerPath).pipe(Effect.option);
    const ledger = Option.isNone(ledgerText)
      ? new Map<string, string>()
      : readLedger(ledgerText.value);
    const settings = yield* settingsService.getSettings;
    const sharedSource = Option.isSome(initialSharedSource)
      ? initialSharedSource
      : yield* Effect.serviceOption(SyncedSharedMcpSource);
    const sharedServers = Option.isSome(sharedSource)
      ? yield* sharedSource.value.sharedServers.pipe(
          Effect.orElseSucceed((): Readonly<Record<string, McpServerConfig>> => ({})),
        )
      : {};
    const shadowed: Array<ShadowedNativeMcpEntry> = [];
    const environment: Record<string, McpServerConfig> = {};
    const taken = new Set(Object.keys(settings.mcpServers));
    const saved = new Map(
      Object.entries(settings.mcpServers).map(([name, server]) => [
        transportKey(server.transport),
        name,
      ]),
    );
    const projectServers = new Map<ProjectId, Map<string, McpServerProjectOverride>>();
    /** The saved copy, by name, whose transport hashes to `hash`. */
    const savedWithHash = (hash: string) => {
      for (const [key, name] of saved) if (sha256Hex(key) === hash) return { key, name };
      return undefined;
    };
    const projectOf = (folder: string) =>
      projects.getByWorkspaceRoot(folder).pipe(Effect.orElseSucceed(() => Option.none()));
    let ledgerChanged = false;
    const tally = new Map<string, number>();
    const counted = (driver: string, outcome: ImportOutcome) =>
      tally.set(`${driver}\u0000${outcome}`, (tally.get(`${driver}\u0000${outcome}`) ?? 0) + 1);
    const countedOnce = (key: string, driver: string, outcome: ImportOutcome) => {
      if (reported.has(`${key}\n${outcome}`)) return;
      reported.add(`${key}\n${outcome}`);
      counted(driver, outcome);
    };

    for (const file of files) {
      const text = yield* fs.readFileString(file.path).pipe(Effect.option);
      if (Option.isNone(text)) continue;
      const servers = yield* Effect.try({
        try: () => file.parse(text.value, true),
        catch: () => "unreadable" as const,
      }).pipe(
        Effect.orElseSucceed(() => {
          countedOnce(file.path, file.driver, "unreadable");
          return [];
        }),
      );
      for (const server of servers) {
        const key = [file.path, server.project ?? "", server.name].join("\n");
        if (server.transport === undefined) {
          if (!ledger.has(key)) countedOnce(key, file.driver, "unsupported");
          continue;
        }
        const entry = { enabled: !server.disabled, transport: server.transport };
        const transport = transportKey(server.transport);
        const hash = sha256Hex(transport);
        const previous = ledger.get(key);
        // The client an entry names reaches a copy this importer made before Onicode read it,
        // once: a user who then removes it keeps it removed, through later edits too.
        const oauthKey = `${key}\noauth`;
        const entryTransport = server.transport;
        const entryOAuth = entryTransport.type === "http" ? entryTransport.oauth : undefined;
        const agentOAuth = ledger.has(oauthKey) ? undefined : entryOAuth;
        const userRemovedOAuth = entryOAuth !== undefined && ledger.has(oauthKey);
        const updatedTransport = (current: McpServerTransport | undefined): McpServerTransport => {
          const next = keepOAuth(entryTransport, current);
          if (!userRemovedOAuth || next.type !== "http") return next;
          if (current?.type === "http" && current.oauth !== undefined) return next;
          const { oauth: _removed, ...rest } = next;
          return rest;
        };
        const withAgentOAuth = <Config extends McpServerConfig | McpServerProjectOverride>(
          current: Config,
        ): Config | undefined =>
          agentOAuth !== undefined &&
          previous !== undefined &&
          current.transport?.type === "http" &&
          current.transport.oauth === undefined &&
          transportKey(current.transport) === transport
            ? { ...current, transport: { ...current.transport, oauth: agentOAuth } }
            : undefined;
        const agentOAuthSeen = () => {
          if (agentOAuth === undefined) return;
          ledger.set(oauthKey, "");
          ledgerChanged = true;
        };
        if (server.project === undefined) {
          if (previous === undefined) {
            const sharedMatch = classifyNativeMcpAgainstShared(server.transport, sharedServers);
            ledger.set(key, hash);
            ledgerChanged = true;
            if (sharedMatch.status === "shadowed_by_shared") {
              shadowed.push({
                nativeName: server.name,
                sharedName: sharedMatch.sharedName,
                driver: file.driver,
                endpointKey: sharedMatch.endpointKey,
                status: "shadowed_by_shared",
              });
              counted(file.driver, "already_saved");
              continue;
            }
            if (saved.has(transport)) {
              counted(file.driver, "already_saved");
            } else {
              counted(file.driver, "imported");
              const name = suggestMcpServerName(server.name, taken);
              saved.set(transport, name);
              taken.add(name);
              environment[name] = entry;
            }
          } else if (previous !== hash) {
            ledger.set(key, hash);
            ledgerChanged = true;
            // Recorded before hashes were kept, or saved with these values already: nothing to do.
            const copy = previous === "" || saved.has(transport) ? null : savedWithHash(previous);
            if (copy === undefined) {
              counted(file.driver, "user_edited");
            } else if (copy !== null) {
              const current = Object.hasOwn(environment, copy.name)
                ? environment[copy.name]
                : Object.hasOwn(settings.mcpServers, copy.name)
                  ? settings.mcpServers[copy.name]
                  : undefined;
              environment[copy.name] = {
                enabled: current?.enabled ?? entry.enabled,
                transport: updatedTransport(current?.transport),
              };
              saved.delete(copy.key);
              saved.set(transport, copy.name);
              counted(file.driver, "updated");
            }
          }
          // Switched off in some projects only: those projects get it off, each once.
          const name = saved.get(transport);
          if (name === undefined) continue;
          const savedCopy = Object.hasOwn(environment, name)
            ? environment[name]
            : Object.hasOwn(settings.mcpServers, name)
              ? settings.mcpServers[name]
              : undefined;
          const filled = savedCopy === undefined ? undefined : withAgentOAuth(savedCopy);
          if (filled !== undefined) environment[name] = filled;
          agentOAuthSeen();
          for (const folder of server.disabledIn ?? []) {
            const offKey = [file.path, folder, server.name, "off"].join("\n");
            if (ledger.has(offKey)) continue;
            const project = yield* projectOf(folder);
            if (Option.isNone(project)) continue;
            ledger.set(offKey, "");
            ledgerChanged = true;
            const projectId = project.value.id;
            const own = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
            if (Object.hasOwn(own, name)) continue;
            const pending =
              projectServers.get(projectId) ?? new Map<string, McpServerProjectOverride>();
            pending.set(name, { enabled: false });
            projectServers.set(projectId, pending);
          }
          continue;
        }
        if (previous === hash && agentOAuth === undefined) continue;
        const project = yield* projectOf(server.project);
        if (Option.isNone(project)) {
          if (previous === undefined) countedOnce(key, file.driver, "no_project");
          continue;
        }
        if (agentOAuth !== undefined) {
          const own = settings.projectSettingsOverrides[project.value.id]?.mcpServers ?? {};
          const pending =
            projectServers.get(project.value.id) ?? new Map<string, McpServerProjectOverride>();
          let copied = false;
          for (const [name, copy] of new Map([...Object.entries(own), ...pending])) {
            if (copy.transport === undefined || transportKey(copy.transport) !== transport)
              continue;
            copied = true;
            const filled = withAgentOAuth(copy);
            if (filled !== undefined) pending.set(name, filled);
          }
          if (pending.size > 0) projectServers.set(project.value.id, pending);
          if (copied) agentOAuthSeen();
        }
        if (previous === hash) continue;
        ledger.set(key, hash);
        ledgerChanged = true;
        const projectId = project.value.id;
        const own = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
        const pending =
          projectServers.get(projectId) ?? new Map<string, McpServerProjectOverride>();
        const projectCopies = new Map([...Object.entries(own), ...pending]);
        const keys = new Set(
          [...projectCopies.values()].flatMap((other) =>
            other.transport === undefined ? [] : [transportKey(other.transport)],
          ),
        );
        if (previous !== undefined) {
          if (previous === "" || saved.has(transport) || keys.has(transport)) continue;
          const copy = [...projectCopies].find(
            ([, other]) =>
              other.transport !== undefined &&
              sha256Hex(transportKey(other.transport)) === previous,
          );
          if (copy === undefined) {
            // A copy the environment already had stays the environment's.
            if (savedWithHash(previous) === undefined) counted(file.driver, "user_edited");
            continue;
          }
          const [name, current] = copy;
          pending.set(name, {
            ...current,
            transport: updatedTransport(current.transport),
          });
          projectServers.set(projectId, pending);
          agentOAuthSeen();
          counted(file.driver, "updated");
          continue;
        }
        if (saved.has(transport) || keys.has(transport)) {
          counted(file.driver, "already_saved");
          continue;
        }
        counted(file.driver, "imported");
        const name = suggestMcpServerName(
          server.name,
          new Set([...taken, ...Object.keys(own), ...pending.keys()]),
        );
        pending.set(name, entry);
        agentOAuthSeen();
        projectServers.set(projectId, pending);
      }
    }

    if (Object.keys(environment).length > 0) {
      yield* settingsService.updateSettings({ mcpServers: environment }, { origin: "internal" });
    }
    for (const [projectId, servers] of projectServers) {
      for (const [name, entry] of servers) {
        yield* settingsService.updateProjectMcpServer(projectId, McpServerName.make(name), entry, {
          origin: "internal",
        });
      }
    }
    if (ledgerChanged) {
      // A torn ledger reads as empty, which would copy back every server the user deleted.
      yield* writeFileStringAtomically({
        filePath: ledgerPath,
        contents: encodeLedger(
          Object.fromEntries([...ledger].toSorted(([a], [b]) => a.localeCompare(b))),
        ),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }
    for (const [file, stamp] of readNow) stamps.set(file, stamp);
    for (const [key, amount] of tally) {
      const [driver, outcome] = key.split("\u0000") as [string, ImportOutcome];
      yield* FeatureMetrics.count(
        FeatureMetrics.nativeMcpImports,
        { provider: FeatureMetrics.providerKind(driver), outcome },
        amount,
      );
    }
    yield* Effect.annotateCurrentSpan({
      "mcp.native_import.files": files.length,
      "mcp.native_import.imported":
        Object.keys(environment).length +
        [...projectServers.values()].reduce((total, servers) => total + servers.size, 0),
    });
    const result: NativeMcpImportResult = {
      environment: Object.keys(environment),
      projects: [...projectServers].flatMap(([projectId, servers]) =>
        [...servers.keys()].map((name) => ({ projectId, name })),
      ),
      ...(shadowed.length > 0 ? { shadowed } : {}),
    };
    if (result.environment.length + result.projects.length > 0) {
      yield* Effect.logInfo("Copied the agents' own MCP servers into Onicode.", {
        environment: result.environment,
        projects: result.projects.length,
      });
    }
    return result;
  }).pipe(
    Effect.catchCause((cause) =>
      FeatureMetrics.count(FeatureMetrics.nativeMcpImports, { outcome: "failed" }).pipe(
        Effect.andThen(
          Effect.logError(
            `The agents' own MCP servers could not be copied into Onicode: ${FeatureMetrics.causeTagOf(cause)}`,
            { cause },
          ),
        ),
        Effect.as<NativeMcpImportResult>({ environment: [], projects: [] }),
      ),
    ),
    Effect.withSpan("NativeMcpImport.run"),
  );

  const run = runUnlocked.pipe(oneRun.withPermits(1));
  // Checked again inside the permit, so sessions opening together after one edit run once.
  const runIfChanged = Effect.gen(function* () {
    const now = yield* readStamps(yield* currentFiles);
    if (now.every(([file, stamp]) => stamps.get(file) === stamp)) {
      return { environment: [], projects: [] } satisfies NativeMcpImportResult;
    }
    return yield* runUnlocked;
  }).pipe(oneRun.withPermits(1));

  return NativeMcpImport.of({ run, runIfChanged });
});

export const layer = Layer.effect(NativeMcpImport, make);

/**
 * Copies once the server is up, after startup has made its projects, and again for each new
 * project, whose own servers waited for it.
 */
export const layerStartup = Layer.effectDiscard(
  Effect.gen(function* () {
    const importer = yield* NativeMcpImport;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const run = importer.run;
    yield* forkParked(run);
    yield* forkParked(
      Stream.runForEach(
        Stream.unwrap(
          Effect.map(events.latestApplicationSequence, (afterSequence) =>
            events.streamApplicationEvents({ afterSequence }),
          ),
        ),
        (stored) => (!("event" in stored) && stored.type === "project.created" ? run : Effect.void),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Stopped copying MCP servers for new projects.", { cause }),
        ),
      ),
    );
  }),
);
