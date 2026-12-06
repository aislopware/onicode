// Onicode is the only MCP path: sessions turn the agents' own servers off, so the servers their
// config files name are copied into Onicode once, written values going to the secret store.
import {
  type McpServerConfig,
  McpServerName,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpServerVariable,
  type ProjectId,
  suggestMcpServerName,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { canonicalJson } from "../codeMode/codeModeHash.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { configFiles } from "./AgentMcpServers.ts";

const LEDGER_FILE = "native-mcp-imports.json";
const Ledger = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeLedger = Schema.decodeUnknownOption(Ledger);
const encodeLedger = Schema.encodeSync(Ledger);

export interface NativeMcpImportResult {
  /** Saved names, environment-wide and per project. */
  readonly environment: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<{ readonly projectId: ProjectId; readonly name: string }>;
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

export class NativeMcpImport extends Context.Service<
  NativeMcpImport,
  {
    /**
     * Copies each server the agents' config files name that no earlier run copied. A server the
     * user deleted afterwards is not copied again; a project server waits for its project.
     */
    readonly run: Effect.Effect<NativeMcpImportResult>;
  }
>()("onicode/mcp/NativeMcpImport") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const files = yield* configFiles;
  const ledgerPath = path.join(config.stateDir, LEDGER_FILE);
  // Startup and each new project start a run; one at a time, so the ledger is read after it's written.
  const oneRun = yield* Semaphore.make(1);
  // Entries no run can import stay out of the ledger, so a later fix can still import them; this
  // keeps each one counted once per server start instead of on every run.
  const reported = new Set<string>();

  const run = Effect.gen(function* () {
    const ledgerText = yield* fs.readFileString(ledgerPath).pipe(Effect.option);
    const ledger = new Set(
      Option.isNone(ledgerText) ? [] : Option.getOrElse(decodeLedger(ledgerText.value), () => []),
    );
    const settings = yield* settingsService.getSettings;
    const environment: Record<string, McpServerConfig> = {};
    const taken = new Set(Object.keys(settings.mcpServers));
    const saved = new Map(
      Object.entries(settings.mcpServers).map(([name, server]) => [
        transportKey(server.transport),
        name,
      ]),
    );
    const projectServers = new Map<ProjectId, Map<string, McpServerProjectOverride>>();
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
        if (server.project === undefined) {
          if (!ledger.has(key)) {
            ledger.add(key);
            ledgerChanged = true;
            if (saved.has(transportKey(server.transport))) {
              counted(file.driver, "already_saved");
            } else {
              counted(file.driver, "imported");
              const name = suggestMcpServerName(server.name, taken);
              saved.set(transportKey(server.transport), name);
              taken.add(name);
              environment[name] = entry;
            }
          }
          // Switched off in some projects only: those projects get it off, each once.
          const name = saved.get(transportKey(server.transport));
          if (name === undefined) continue;
          for (const folder of server.disabledIn ?? []) {
            const offKey = [file.path, folder, server.name, "off"].join("\n");
            if (ledger.has(offKey)) continue;
            const project = yield* projectOf(folder);
            if (Option.isNone(project)) continue;
            ledger.add(offKey);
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
        if (ledger.has(key)) continue;
        const project = yield* projectOf(server.project);
        if (Option.isNone(project)) {
          countedOnce(key, file.driver, "no_project");
          continue;
        }
        ledger.add(key);
        ledgerChanged = true;
        const projectId = project.value.id;
        const own = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
        const pending =
          projectServers.get(projectId) ?? new Map<string, McpServerProjectOverride>();
        const keys = new Set(
          [...Object.values(own), ...pending.values()].flatMap((other) =>
            other.transport === undefined ? [] : [transportKey(other.transport)],
          ),
        );
        if (saved.has(transportKey(server.transport)) || keys.has(transportKey(server.transport))) {
          counted(file.driver, "already_saved");
          continue;
        }
        counted(file.driver, "imported");
        const name = suggestMcpServerName(
          server.name,
          new Set([...taken, ...Object.keys(own), ...pending.keys()]),
        );
        pending.set(name, entry);
        projectServers.set(projectId, pending);
      }
    }

    if (Object.keys(environment).length > 0) {
      yield* settingsService.updateSettings({ mcpServers: environment });
    }
    for (const [projectId, servers] of projectServers) {
      for (const [name, entry] of servers) {
        yield* settingsService.updateProjectMcpServer(projectId, McpServerName.make(name), entry);
      }
    }
    if (ledgerChanged) {
      yield* fs.makeDirectory(path.dirname(ledgerPath), { recursive: true });
      yield* fs.writeFileString(ledgerPath, encodeLedger([...ledger].toSorted()));
    }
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
    return {
      environment: Object.keys(environment),
      projects: [...projectServers].flatMap(([projectId, servers]) =>
        [...servers.keys()].map((name) => ({ projectId, name })),
      ),
    };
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
    oneRun.withPermits(1),
  );

  return NativeMcpImport.of({ run });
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
    const run = importer.run.pipe(
      Effect.tap(({ environment, projects }) =>
        environment.length + projects.length === 0
          ? Effect.void
          : Effect.logInfo("Copied the agents' own MCP servers into Onicode.", {
              environment,
              projects: projects.length,
            }),
      ),
    );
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
