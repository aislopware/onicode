// Onicode is the only MCP path: sessions turn the agents' own servers off, so the servers their
// config files name are copied into Onicode once, written values going to the secret store.
import {
  type McpServerConfig,
  McpServerName,
  type McpServerTransport,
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

import { canonicalJson } from "../codeMode/codeModeHash.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectService from "../project/ProjectService.ts";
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

/** What Onicode would run, whatever the name; a server already saved under another name is kept. */
const transportKey = (transport: McpServerTransport) => canonicalJson(transport);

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

  const run = Effect.gen(function* () {
    const ledgerText = yield* fs.readFileString(ledgerPath).pipe(Effect.option);
    const ledger = new Set(
      Option.isNone(ledgerText) ? [] : Option.getOrElse(decodeLedger(ledgerText.value), () => []),
    );
    const settings = yield* settingsService.getSettings;
    const environment: Record<string, McpServerConfig> = {};
    const taken = new Set(Object.keys(settings.mcpServers));
    const saved = new Set(
      Object.values(settings.mcpServers).map((server) => transportKey(server.transport)),
    );
    const projectServers = new Map<ProjectId, Map<string, McpServerConfig>>();
    let ledgerChanged = false;
    const tally = new Map<string, number>();
    const counted = (driver: string, outcome: ImportOutcome) =>
      tally.set(`${driver}\u0000${outcome}`, (tally.get(`${driver}\u0000${outcome}`) ?? 0) + 1);

    for (const file of files) {
      const text = yield* fs.readFileString(file.path).pipe(Effect.option);
      if (Option.isNone(text)) continue;
      const servers = yield* Effect.try({
        try: () => file.parse(text.value, true),
        catch: () => "unreadable" as const,
      }).pipe(
        Effect.orElseSucceed(() => {
          counted(file.driver, "unreadable");
          return [];
        }),
      );
      for (const server of servers) {
        const key = [file.path, server.project ?? "", server.name].join("\n");
        if (ledger.has(key)) continue;
        if (server.transport === undefined) {
          counted(file.driver, "unsupported");
          continue;
        }
        const entry = { enabled: !server.disabled, transport: server.transport };
        if (server.project === undefined) {
          ledger.add(key);
          ledgerChanged = true;
          if (saved.has(transportKey(server.transport))) {
            counted(file.driver, "already_saved");
            continue;
          }
          counted(file.driver, "imported");
          saved.add(transportKey(server.transport));
          const name = suggestMcpServerName(server.name, taken);
          taken.add(name);
          environment[name] = entry;
          continue;
        }
        const project = yield* projects
          .getByWorkspaceRoot(server.project)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(project)) {
          counted(file.driver, "no_project");
          continue;
        }
        ledger.add(key);
        ledgerChanged = true;
        const projectId = project.value.id;
        const own = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
        const pending = projectServers.get(projectId) ?? new Map<string, McpServerConfig>();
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
  );

  return NativeMcpImport.of({ run });
});

export const layer = Layer.effect(NativeMcpImport, make);

/** Copies once the server starts, without holding startup up. */
export const layerStartup = Layer.effectDiscard(
  Effect.gen(function* () {
    const importer = yield* NativeMcpImport;
    yield* importer.run.pipe(
      Effect.tap(({ environment, projects }) =>
        environment.length + projects.length === 0
          ? Effect.void
          : Effect.logInfo("Copied the agents' own MCP servers into Onicode.", {
              environment,
              projects: projects.length,
            }),
      ),
      Effect.forkScoped,
    );
  }),
);
