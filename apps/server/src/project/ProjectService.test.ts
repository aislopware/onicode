import * as Arr from "effect/Array";
import { resolveProjectScripts } from "@onicode/shared/projectScripts";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type Project,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderInstanceId,
  ServerSettingsError,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import {
  orchestrationCommandDuration,
  orchestrationCommandsTotal,
} from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  findProjectInsideWorkspaceTargets,
  withWorkspaceRemovalReservation,
} from "../workspace/workspaceLease.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/onicode/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:onicode/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "onicode/project/ProjectService.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerTestFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
  settingsLayer: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(settings),
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(settingsLayer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

it.effect("resolves only the requested active project page in creation order", () =>
  Effect.gen(function* () {
    const inspected = yield* Ref.make<ReadonlySet<string>>(new Set());
    const note = (workspaceRoot: string) =>
      Ref.update(inspected, (roots) => new Set([...roots, workspaceRoot]));
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          note(workspaceRoot).pipe(
            Effect.as({
              canonicalKey: `example.test${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            }),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) => note(workspaceRoot).pipe(Effect.as(null)),
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const changes = yield* enrichment.subscribeChanges;
      const rows = Arr.makeBy(6, (index) => ({
        project_id: `page:${index}`,
        title: `Project ${index}`,
        workspace_root: `/work/page-${index}`,
        scripts_json: "[]",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        deleted_at: index === 1 ? "2026-10-02T00:00:00.000Z" : null,
        auto_pull: 0,
      }));
      yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
      const spans = new Set<string>();
      const tracer = Tracer.make({
        span(options) {
          spans.add(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      const first = yield* service
        .listPage({ cursor: 0, limit: 2 })
        .pipe(Effect.withTracer(tracer));
      assert.deepEqual(
        first.projects.map((project) => project.id),
        ["page:0", "page:2"],
      );
      assert.equal(first.nextCursor, 2);
      assert.deepEqual(
        first.projects.map((project) => project.repositoryIdentity?.canonicalKey),
        ["example.test/work/page-0", "example.test/work/page-2"],
      );
      // A sentinel queued after the page lets the enrichment workers finish
      // earlier requests before checking which workspaces were inspected.
      yield* enrichment.request("/work/page-sentinel");
      for (;;) {
        if ((yield* PubSub.take(changes)).workspaceRoot === "/work/page-sentinel") break;
      }
      // Give any folder sync forked by the page a chance to start.
      yield* Effect.yieldNow;
      assert.isFalse(spans.has("WorkspaceFolders.discover"));
      assert.deepEqual(
        new Set(yield* Ref.get(inspected)),
        new Set(["/work/page-0", "/work/page-2", "/work/page-sentinel"]),
      );
      const second = yield* service.listPage({ cursor: first.nextCursor!, limit: 2 });
      assert.deepEqual(
        second.projects.map((project) => project.id),
        ["page:3", "page:4"],
      );
      assert.equal(second.nextCursor, 4);
      const last = yield* service.listPage({ cursor: second.nextCursor!, limit: 2 });
      assert.deepEqual(
        last.projects.map((project) => project.id),
        ["page:5"],
      );
      assert.isNull(last.nextCursor);
      assert.isFalse((yield* Ref.get(inspected)).has("/work/page-1"));
      assert.deepEqual(yield* service.listPage({ cursor: 99, limit: 2 }), {
        projects: [],
        nextCursor: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata)));
  }),
);

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  AgentInstructions.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a retry finishes saving project actions after a settings write failure", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    let failWrite = true;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        updateProjectSettingsOverride: (projectId, changes) =>
          Effect.suspend(() => {
            if (failWrite) {
              failWrite = false;
              return Effect.fail(
                new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                }),
              );
            }
            return settings.updateProjectSettingsOverride(projectId, changes);
          }),
      }),
    );
    const projectId = ProjectId.make("project:settings-retry");
    yield* service.create({
      commandId: CommandId.make("command:settings-retry:create"),
      projectId,
      title: "Settings retry",
      workspaceRoot: "/work/settings-retry",
    });
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "pnpm install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
    ];
    const input = {
      commandId: CommandId.make("command:settings-retry:update"),
      projectId,
      scripts,
    };
    const error = yield* service.update(input).pipe(Effect.flip);
    assert.equal(error._tag, "ProjectOperationError");
    if (error._tag === "ProjectOperationError") {
      assert.equal(error.operation, "write-project-settings");
    }
    const retried = yield* service.update(input);
    assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, retried), scripts);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerProjectServiceDependencies,
        ServerSettings.layerTest({ projectSettingsFolded: true }),
      ),
    ),
  ),
);

const waitForProject = Effect.fn("ProjectServiceTest.waitForProject")(function* (
  service: ProjectService.ProjectService["Service"],
  projectId: ProjectId,
  predicate: (project: Project) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const completions = yield* EnrichmentCompletions;
      for (;;) {
        const project = Option.getOrThrow(yield* service.getById(projectId));
        if (predicate(project)) return project;
        yield* Queue.take(completions);
      }
    }),
  );
});

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* service.create({
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
        defaultModelSelection: modelSelection,
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: "vp install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ],
      });
      assert.equal(created.workspaceRoot, "/work/project");
      assert.deepEqual(created.defaultModelSelection, modelSelection);
      assert.deepEqual(
        (yield* (yield* ServerSettings.ServerSettingsService).getSettings).projectSettingsOverrides[
          projectId
        ]?.defaultModelSelection,
        modelSelection,
      );
      assert.isNull(created.repositoryIdentity);
      assert.isNull(created.faviconPath);

      const hydratedCreated = yield* waitForProject(
        service,
        projectId,
        (project) => project.repositoryIdentity !== null && project.faviconPath !== null,
      );
      assert.equal(hydratedCreated?.repositoryIdentity?.canonicalKey, "github.com/onicode/project");
      assert.equal(hydratedCreated?.faviconPath, "/work/project/favicon.svg");

      const updated = yield* service.update({
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        projectIcon: { kind: "emoji", emoji: "🦊" },
        faviconPath: "/work/project/custom.svg",
        defaultThreadEnvMode: "worktree",
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      assert.isTrue(updated.autoPull);
      assert.deepEqual(updated.projectIcon, { kind: "emoji", emoji: "🦊" });
      assert.equal(updated.faviconPath, "/work/project/custom.svg");
      assert.equal(updated.defaultThreadEnvMode, "worktree");

      const byId = yield* service.getById(projectId);
      const byWorkspace = yield* service.getByWorkspaceRoot("/work/project/");
      assert.isTrue(Option.isSome(byId));
      assert.isTrue(Option.isSome(byWorkspace));
      assert.equal(Option.getOrThrow(byWorkspace).id, projectId);
      assert.isTrue(Option.getOrThrow(byId).autoPull);
      assert.deepEqual(Option.getOrThrow(byId).projectIcon, updated.projectIcon);
      assert.equal(Option.getOrThrow(byId).faviconPath, updated.faviconPath);
      assert.equal(Option.getOrThrow(byId).defaultThreadEnvMode, "worktree");
      const reset = yield* service.update({
        commandId: CommandId.make("command:project:reset-appearance"),
        projectId,
        autoPull: false,
        projectIcon: null,
        faviconPath: null,
        defaultThreadEnvMode: null,
      });
      assert.isFalse(reset.autoPull);
      assert.isNull(reset.projectIcon);
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === hydratedCreated.faviconPath,
        )).faviconPath,
        hydratedCreated.faviconPath,
      );
      assert.isNull(reset.defaultThreadEnvMode);
      assert.deepEqual(
        (yield* service.snapshot).projects.map((project) => project.id),
        [projectId],
      );

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:project:delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isTrue(Option.isSome(yield* service.getById(projectId, { includeDeleted: true })));
      assert.deepEqual((yield* service.snapshot).projects, []);

      const sql = yield* SqlClient.SqlClient;
      const changes = yield* sql<{ readonly event_type: string }>`
        SELECT event_type
        FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        changes.map((change) => change.event_type),
        ["project.created", "project.meta-updated", "project.meta-updated", "project.deleted"],
      );
    }),
  );

  it.effect("keeps a valid tracked folder list and refuses the others", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:tracked-folders");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-" }),
      );
      yield* fileSystem.makeDirectory(`${work}/app/packages/web`, { recursive: true });
      yield* fileSystem.makeDirectory(`${work}/api`);
      yield* fileSystem.writeFileString(`${work}/notes.txt`, "not a folder\n");
      const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
      const invalid = [
        ["relative", [folder("sibling")]],
        ["own-folder", [folder(`${work}/app/`)]],
        ["parent", [folder(work)]],
        ["duplicate", [folder(`${work}/api`), folder(`${work}/api/`)]],
        ["too-many", Array.from({ length: 129 }, (_, index) => folder(`/work/other/${index}`))],
        ["missing", [folder(`${work}/gone`)]],
        ["file", [folder(`${work}/notes.txt`)]],
      ] as const;
      const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
        service.create({
          commandId: CommandId.make(`command:tracked:create:${key}`),
          projectId,
          title: "Tracked",
          workspaceRoot: `${work}/app`,
          trackedFolders,
        });
      const update = (key: string, change: Partial<ProjectService.ProjectUpdateInput>) =>
        service.update({
          commandId: CommandId.make(`command:tracked:update:${key}`),
          projectId,
          ...change,
        });

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* create(key, trackedFolders).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      const tracked = [folder(path.join(work, "api")), folder(path.join(work, "app/packages/web"))];
      const created = yield* create("valid", [folder(`${work}/api/`), tracked[1]!]);
      assert.deepEqual(created.trackedFolders, tracked);

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* update(key, { trackedFolders }).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      // The kept list is checked against the new folder, and stays as it was when refused.
      assert.equal(
        (yield* update("move-onto", { workspaceRoot: `${work}/api` }).pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      assert.deepEqual((yield* update("rename", { title: "Renamed" })).trackedFolders, tracked);
      assert.deepEqual(
        Option.getOrThrow(yield* service.getById(projectId)).trackedFolders,
        tracked,
      );
      // One folder out or in applies to the list the project has, not to one a client read.
      assert.deepEqual(
        (yield* update("untrack", { untrackFolders: [`${work}/api/`] })).trackedFolders,
        tracked.slice(1),
      );
      assert.deepEqual(
        (yield* update("track", { trackFolders: tracked })).trackedFolders,
        tracked.toReversed(),
      );
      yield* update("reorder", { trackedFolders: tracked });
      // A folder already tracked may go missing; only one being added has to be there.
      yield* fileSystem.remove(`${work}/api`, { recursive: true });
      assert.deepEqual(
        (yield* update("gone", { trackedFolders: tracked })).trackedFolders,
        tracked,
      );
      assert.deepEqual((yield* update("clear", { trackedFolders: [] })).trackedFolders, []);
      // A retried accepted command replays its receipt, though a folder it added is gone now.
      assert.deepEqual((yield* update("track", { trackFolders: tracked })).trackedFolders, []);
      assert.deepEqual((yield* create("valid", tracked)).trackedFolders, []);

      // A moved project lists the repositories of the folder it moved to, without being told.
      const moved = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-moved-" }),
      );
      yield* fileSystem.makeDirectory(`${moved}/web/.git`, { recursive: true });
      assert.deepEqual((yield* update("move", { workspaceRoot: moved })).trackedFolders, [
        { path: path.join(moved, "web"), name: "web", discovered: true },
      ]);
      // So does one whose folder is gone now.
      yield* fileSystem.remove(moved, { recursive: true });
      assert.equal((yield* update("move", { workspaceRoot: moved })).workspaceRoot, moved);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "checks tracked folder containment and duplicates across symlinks",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectService.ProjectService;
        const projectId = ProjectId.make("project:tracked-folders-symlink");
        const fileSystem = yield* FileSystem.FileSystem;
        const work = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-symlink-" }),
        );
        yield* fileSystem.makeDirectory(`${work}/parent/child`, { recursive: true });
        yield* fileSystem.makeDirectory(`${work}/api`);
        yield* fileSystem.symlink(`${work}/parent/child`, `${work}/project-link`);
        yield* fileSystem.symlink(`${work}/api`, `${work}/api-link`);
        const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
        const expectInvalid = (error: ProjectService.ProjectServiceError, detail: string) => {
          assert.equal(error._tag, "ProjectInvalidError");
          assert.include(error.message, detail);
        };
        const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
          service.create({
            commandId: CommandId.make(`command:tracked-symlink:create:${key}`),
            projectId,
            title: "Symlinked",
            workspaceRoot: `${work}/project-link`,
            trackedFolders,
          });

        for (const [key, trackedFolders, detail] of [
          ["own-folder", [folder(`${work}/parent/child`)], "always part of it"],
          ["parent", [folder(`${work}/parent`)], "contains the project's own folder"],
          ["duplicate", [folder(`${work}/api`), folder(`${work}/api-link`)], "listed twice"],
        ] as const) {
          expectInvalid(yield* create(key, trackedFolders).pipe(Effect.flip), detail);
        }

        yield* create("valid", [folder(`${work}/api-link`)]);
        expectInvalid(
          yield* service
            .update({
              commandId: CommandId.make("command:tracked-symlink:update"),
              projectId,
              trackFolders: [folder(`${work}/api`)],
            })
            .pipe(Effect.flip),
          "listed twice",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records the outcome and duration of a committed project command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const successes = Metric.value(
        Metric.withAttributes(orchestrationCommandsTotal, {
          commandType: "project.create",
          outcome: "success",
        }),
      );
      const durations = Metric.value(
        Metric.withAttributes(orchestrationCommandDuration, { commandType: "project.create" }),
      );
      const successesBefore = (yield* successes).count;
      const durationsBefore = (yield* durations).count;

      yield* service.create({
        commandId: CommandId.make("command:metrics:create"),
        projectId: ProjectId.make("project:metrics"),
        title: "Metrics",
        workspaceRoot: "/work/metrics",
      });

      assert.strictEqual((yield* successes).count - successesBefore, 1);
      assert.strictEqual((yield* durations).count - durationsBefore, 1);
    }),
  );

  it.effect("a finished clone opens at its subfolder when the checkout has it", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-clone-" }),
      );
      yield* fileSystem.makeDirectory(`${checkout}/apps/web`, { recursive: true });
      const finish = (key: string, subdirectory: string | null) =>
        Effect.gen(function* () {
          const projectId = ProjectId.make(`project:clone-${key}`);
          yield* service.create({
            commandId: CommandId.make(`command:clone:create:${key}`),
            projectId,
            title: "Clone",
            workspaceRoot: checkout,
          });
          const project = yield* service.finishClone({
            projectId,
            workspaceRoot: checkout,
            subdirectory,
          });
          yield* service.delete({
            commandId: CommandId.make(`command:clone:delete:${key}`),
            projectId,
          });
          return project.workspaceRoot;
        });

      assert.equal(yield* finish("nested", "apps/web"), path.join(checkout, "apps/web"));
      assert.equal(yield* finish("missing", "apps/gone"), checkout);
      assert.equal(yield* finish("escape", "../"), checkout);

      // A symlink directory pointing outside the checkout must not escape into external roots.
      const outside = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-clone-outside-" }),
      );
      yield* fileSystem.symlink(outside, path.join(checkout, "apps/outside-link"));
      assert.equal(yield* finish("symlink-escape", "apps/outside-link"), checkout);

      // A second clone adopting the same projectId must not replay the first finishClone receipt.
      const reusedId = ProjectId.make("project:clone-reused");
      const retryCheckout = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-clone-retry-" }),
      );
      yield* service.create({
        commandId: CommandId.make("command:clone:create:reused"),
        projectId: reusedId,
        title: "Reused Clone",
        workspaceRoot: retryCheckout,
      });
      const firstFinish = yield* service.finishClone({
        projectId: reusedId,
        workspaceRoot: retryCheckout,
        subdirectory: "apps/web",
      });
      assert.equal(firstFinish.workspaceRoot, retryCheckout);
      yield* fileSystem.makeDirectory(path.join(retryCheckout, "apps/web"), { recursive: true });
      const secondFinish = yield* service.finishClone({
        projectId: reusedId,
        workspaceRoot: retryCheckout,
        subdirectory: "apps/web",
      });
      assert.equal(secondFinish.workspaceRoot, path.join(retryCheckout, "apps/web"));
      yield* service.delete({
        commandId: CommandId.make("command:clone:delete:reused"),
        projectId: reusedId,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-bootstraps a workspace exactly once", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));
      const input = {
        commandId: CommandId.make("command:bootstrap:first"),
        projectId: ProjectId.make("project:bootstrap"),
        title: "Bootstrap",
        workspaceRoot: "/work/bootstrap/",
      };
      const first = yield* service.bootstrap(input);
      const second = yield* service.bootstrap({
        ...input,
        commandId: CommandId.make("command:bootstrap:second"),
        projectId: ProjectId.make("project:bootstrap:unused"),
      });
      assert.isTrue(first.created);
      assert.isFalse(second.created);
      assert.equal(second.project.id, first.project.id);
    }),
  );

  it.effect("commits the event, the row and the receipt together, once per command id", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:retry");
      const input = {
        commandId: CommandId.make("command:retry:create"),
        projectId,
        title: "Retry",
        workspaceRoot: "/work/retry",
      };
      const first = yield* service.create(input);
      const retried = yield* service.create(input);
      assert.deepEqual(retried, first);
      const updateInput = {
        commandId: CommandId.make("command:retry:update"),
        projectId,
        autoPull: true,
      };
      yield* service.update(updateInput);
      yield* service.update(updateInput);

      const committed = yield* sql<{
        readonly sequence: number;
        readonly event_type: string;
        readonly receipt_sequence: number;
        readonly status: string;
        readonly aggregate_kind: string;
      }>`
        SELECT events.sequence, events.event_type,
          receipts.result_sequence AS receipt_sequence, receipts.status, receipts.aggregate_kind
        FROM orchestration_events AS events
        JOIN orchestration_command_receipts AS receipts ON receipts.command_id = events.command_id
        WHERE events.stream_id = ${projectId}
        ORDER BY events.sequence
      `;
      assert.deepEqual(
        committed.map((row) => [row.event_type, row.status, row.aggregate_kind]),
        [
          ["project.created", "accepted", "project"],
          ["project.meta-updated", "accepted", "project"],
        ],
      );
      for (const row of committed) assert.equal(row.receipt_sequence, row.sequence);
      assert.isTrue(Option.getOrThrow(yield* service.getById(projectId)).autoPull);
    }),
  );

  it.effect("replays a rejected receipt instead of re-planning the command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:rejected");
      yield* service.create({
        commandId: CommandId.make("command:rejected:create"),
        projectId,
        title: "Rejected",
        workspaceRoot: "/work/rejected",
      });
      const invalid = {
        commandId: CommandId.make("command:rejected:script"),
        projectId,
        scripts: [
          {
            id: "Not.Valid",
            name: "Invalid",
            command: "true",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const first = yield* service.update(invalid).pipe(Effect.flip);
      assert.equal(first._tag, "ProjectInvalidError");
      assert.include(first.message, "Script IDs must be 1-24 lowercase letters");
      const replayed = yield* service
        .update({ ...invalid, scripts: [{ ...invalid.scripts[0]!, id: "valid" }] })
        .pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      const receipts = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
        SELECT status, aggregate_id FROM orchestration_command_receipts
        WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(receipts, [{ status: "rejected", aggregate_id: projectId }]);
      const events = yield* sql`
        SELECT sequence FROM orchestration_events WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(events, []);
      assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).scripts, []);
    }),
  );

  it.effect("rejects a workspace another active project holds", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const other = ProjectId.make("project:conflict:mover");
      yield* service.create({
        commandId: CommandId.make("command:conflict:holder"),
        projectId: ProjectId.make("project:conflict:holder"),
        title: "Holder",
        workspaceRoot: "/work/conflict",
      });
      yield* service.create({
        commandId: CommandId.make("command:conflict:mover"),
        projectId: other,
        title: "Mover",
        workspaceRoot: "/work/conflict-mover",
      });
      const move = yield* service
        .update({
          commandId: CommandId.make("command:conflict:move"),
          projectId: other,
          workspaceRoot: "/work/conflict",
        })
        .pipe(Effect.flip);
      assert.equal(move._tag, "ProjectConflictError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(other)).workspaceRoot,
        "/work/conflict-mover",
      );
    }),
  );

  it.effect("refuses a WSL share path on Windows and allows it elsewhere", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const projectId = ProjectId.make("project:wsl-share");
      const refused = yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share"),
          projectId,
          title: "WSL",
          workspaceRoot: "\\\\wsl$\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(refused._tag, "ProjectInvalidError");
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));

      const mover = ProjectId.make("project:wsl-share:mover");
      yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share:mover"),
          projectId: mover,
          title: "Mover",
          workspaceRoot: "C:\\work\\wsl-share-mover",
        }),
      );
      const move = yield* onWindows(
        service.update({
          commandId: CommandId.make("command:wsl-share:move"),
          projectId: mover,
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(move._tag, "ProjectInvalidError");

      const linux = yield* service
        .create({
          commandId: CommandId.make("command:wsl-share:linux"),
          projectId: ProjectId.make("project:wsl-share:linux"),
          title: "Linux",
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        })
        .pipe(Effect.provideService(HostProcess.Platform, "linux"));
      assert.equal(linux.title, "Linux");
    }),
  );

  it.effect("replays a workspace conflict after the workspace frees up", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const holderId = ProjectId.make("project:freed:holder");
      yield* service.create({
        commandId: CommandId.make("command:freed:holder"),
        projectId: holderId,
        title: "Holder",
        workspaceRoot: "/work/freed",
      });
      const claim = {
        commandId: CommandId.make("command:freed:claim"),
        projectId: ProjectId.make("project:freed:claim"),
        title: "Claim",
        workspaceRoot: "/work/freed",
      };
      const first = yield* service.create(claim).pipe(Effect.flip);
      yield* service.delete({
        commandId: CommandId.make("command:freed:delete"),
        projectId: holderId,
      });
      const replayed = yield* service.create(claim).pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      assert.instanceOf(replayed, ProjectService.ProjectConflictError);
      assert.isTrue(
        Option.isNone(yield* service.getById(claim.projectId, { includeDeleted: true })),
      );
    }),
  );

  it.effect("returns the deleted project when a completed delete is retried", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:delete-retry");
      yield* service.create({
        commandId: CommandId.make("command:delete-retry:create"),
        projectId,
        title: "Delete retry",
        workspaceRoot: "/work/delete-retry",
      });
      // Enrichment landing between the two deletes would change the project the retry reads.
      yield* waitForProject(
        service,
        projectId,
        (project) => project.faviconPath !== null && project.repositoryIdentity !== null,
      );
      const input = { commandId: CommandId.make("command:delete-retry:delete"), projectId };
      const deleted = yield* service.delete(input);
      assert.deepEqual(yield* service.delete(input), deleted);
      const events = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_events
        WHERE stream_id = ${projectId} AND event_type = 'project.deleted'
      `;
      assert.deepEqual(events, [{ command_id: input.commandId }]);
    }),
  );

  it.effect("treats a deleted project as missing for updates and new deletes", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:deleted-target");
      yield* service.create({
        commandId: CommandId.make("command:deleted-target:create"),
        projectId,
        title: "Deleted target",
        workspaceRoot: "/work/deleted-target",
      });
      yield* service.delete({
        commandId: CommandId.make("command:deleted-target:delete"),
        projectId,
      });
      const again = yield* service
        .delete({ commandId: CommandId.make("command:deleted-target:delete-again"), projectId })
        .pipe(Effect.flip);
      assert.instanceOf(again, ProjectService.ProjectNotFoundError);
      const events = yield* sql<{ readonly event_type: string }>`
        SELECT event_type FROM orchestration_events
        WHERE stream_id = ${projectId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        events.map((event) => event.event_type),
        ["project.created", "project.deleted"],
      );
    }),
  );

  it.effect("rolls back the event and receipt when the row write fails", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:atomic");
      yield* sql`
        CREATE TRIGGER fail_project_row BEFORE INSERT ON projection_projects
        WHEN NEW.project_id = 'project:atomic'
        BEGIN SELECT RAISE(ABORT, 'injected row failure'); END
      `;
      const input = {
        commandId: CommandId.make("command:atomic:create"),
        projectId,
        title: "Atomic",
        workspaceRoot: "/work/atomic",
      };
      const failure = yield* service.create(input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectOperationError");
      const leftovers = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM projection_projects WHERE project_id = ${projectId}) AS count
      `;
      assert.equal(leftovers[0]?.count, 0);
      yield* sql`DROP TRIGGER fail_project_row`;
      assert.equal((yield* service.create(input)).id, projectId);
    }),
  );
});

it.effect("project defaults reach new threads once legacy project settings are folded", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.ProjectService;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const projectId = ProjectId.make("project:folded-defaults");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
    const scripts = [
      { id: "test", name: "Test", command: "vp test", icon: "test", runOnWorktreeCreate: false },
    ] as const;
    const resolve = Effect.fn("ProjectServiceTest.resolveDefaults")(function* () {
      const settings = yield* settingsService.getSettings;
      const project = Option.getOrThrow(yield* service.getById(projectId));
      return {
        ...resolveProjectSettings(settings, projectId, project),
        scripts: resolveProjectScripts(settings, project),
      };
    });

    yield* service.create({
      commandId: CommandId.make("command:folded:create"),
      projectId,
      title: "Folded",
      workspaceRoot: "/work/folded",
      defaultModelSelection: modelSelection,
    });
    yield* service.update({
      commandId: CommandId.make("command:folded:update"),
      projectId,
      defaultThreadEnvMode: "worktree",
      scripts,
      autoPull: true,
    });
    const saved = yield* resolve();
    assert.deepEqual(saved.settings.defaultModelSelection, modelSelection);
    assert.equal(saved.settings.defaultThreadEnvMode, "worktree");
    assert.isTrue(saved.settings.defaultAutoPull);
    assert.deepEqual(saved.scripts, scripts);

    yield* service.update({
      commandId: CommandId.make("command:folded:clear"),
      projectId,
      defaultModelSelection: null,
      defaultThreadEnvMode: null,
      scripts: [],
    });
    // A retried earlier command replays its receipt without restoring its values.
    yield* service.update({
      commandId: CommandId.make("command:folded:update"),
      projectId,
      defaultThreadEnvMode: "worktree",
      scripts,
      autoPull: true,
    });
    const cleared = yield* resolve();
    assert.equal(cleared.sources.defaultModelSelection, "environment");
    assert.equal(cleared.sources.defaultThreadEnvMode, "environment");
    assert.notProperty(cleared.overrides, "defaultProjectScripts");
    assert.isTrue(cleared.settings.defaultAutoPull);

    // Echoing the environment's scripts it read keeps an inheriting project inheriting.
    const environmentScripts = [
      { id: "setup", name: "Setup", command: "vp i", icon: "play", runOnWorktreeCreate: true },
    ] as const;
    yield* settingsService.updateSettings({ defaultProjectScripts: environmentScripts });
    yield* service.update({
      commandId: CommandId.make("command:folded:echo-environment"),
      projectId,
      scripts: environmentScripts,
    });
    assert.notProperty((yield* resolve()).overrides, "defaultProjectScripts");

    // Echoing the empty scripts it read keeps a project's explicit "no scripts".
    yield* settingsService.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { ...cleared.overrides, defaultProjectScripts: [] },
      },
    });
    yield* service.update({
      commandId: CommandId.make("command:folded:echo"),
      projectId,
      title: "Folded again",
      scripts: [],
    });
    assert.deepEqual((yield* resolve()).overrides.defaultProjectScripts, []);
  }).pipe(Effect.provide(layerTestFor(layerMetadata, { projectSettingsFolded: true }))),
);

it.effect("a refused settings write commits nothing, and its retry writes the settings", () =>
  Effect.gen(function* () {
    const refuse = yield* Ref.make(true);
    const layerRefusingSettings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        return {
          ...settings,
          updateProjectSettingsOverride: (projectId, changes) =>
            Effect.flatMap(Ref.get(refuse), (refused) =>
              refused
                ? Effect.fail(
                    new ServerSettingsError({
                      settingsPath: "settings.json",
                      operation: "write-managed-setting",
                    }),
                  )
                : settings.updateProjectSettingsOverride(projectId, changes),
            ),
        } satisfies ServerSettings.ServerSettingsService["Service"];
      }),
    ).pipe(Layer.provide(ServerSettings.layerTest({ projectSettingsFolded: true })));

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settingsService = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:refused-settings");
      yield* Ref.set(refuse, false);
      yield* service.create({
        commandId: CommandId.make("command:refused:create"),
        projectId,
        title: "Before",
        workspaceRoot: "/work/refused",
      });
      yield* Ref.set(refuse, true);
      const update = {
        commandId: CommandId.make("command:refused:update"),
        projectId,
        title: "After",
        defaultThreadEnvMode: "worktree" as const,
      };
      yield* service.update(update).pipe(Effect.flip);
      assert.equal(Option.getOrThrow(yield* service.getById(projectId)).title, "Before");

      yield* Ref.set(refuse, false);
      assert.equal((yield* service.update(update)).title, "After");
      const settings = yield* settingsService.getSettings;
      assert.equal(settings.projectSettingsOverrides[projectId]?.defaultThreadEnvMode, "worktree");
    }).pipe(Effect.provide(layerTestFor(layerMetadata, undefined, layerRefusingSettings)));
  }),
);

it.effect("keeps project snapshots available when optional metadata enrichment fails", () =>
  Effect.gen(function* () {
    const layerFailingMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Effect.fail(
            new ProjectFaviconResolver.ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot,
              cause: "permission denied",
            }),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:failed-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:failed-enrichment:create"),
        projectId,
        title: "Still visible",
        workspaceRoot: "/work/failed-enrichment",
      });

      const snapshot = yield* service.snapshot;
      assert.equal(snapshot.projects.length, 1);
      assert.equal(snapshot.projects[0]?.id, projectId);
      assert.equal(snapshot.projects[0]?.title, "Still visible");
      assert.isNull(snapshot.projects[0]?.repositoryIdentity ?? null);
      assert.isNull(snapshot.projects[0]?.faviconPath ?? null);
    }).pipe(Effect.provide(layerTestFor(layerFailingMetadata)));
  }),
);

it.effect("a retried create refreshes metadata its first attempt stopped before", () =>
  Effect.gen(function* () {
    const metadataVersion = yield* Ref.make(1);
    const layerVersionedMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          Ref.get(metadataVersion).pipe(
            Effect.map((version) => ({
              canonicalKey: `example.test/v${version}${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test/v${version}${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            })),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    );
    // The first refresh stops, as a crash between the commit and it would.
    let invalidations = 0;
    const layerStoppingEnrichment = Layer.effect(
      ProjectEnrichmentService.ProjectEnrichmentService,
      Effect.map(Effect.service(ProjectEnrichmentService.ProjectEnrichmentService), (real) =>
        ProjectEnrichmentService.ProjectEnrichmentService.of({
          ...real,
          invalidate: (workspaceRoots) =>
            invalidations++ === 0 ? Effect.die("stopped") : real.invalidate(workspaceRoots),
        }),
      ),
    ).pipe(Layer.provide(ProjectEnrichmentService.layer));
    const layer = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(layerStoppingEnrichment),
      Layer.provideMerge(layerWorkspacePaths),
      Layer.provideMerge(layerVersionedMetadata),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(layerEnrichmentCompletions),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const workspaceRoot = "/work/replayed";
      const input = {
        commandId: CommandId.make("command:replayed-enrichment:create"),
        projectId: ProjectId.make("project:replayed-enrichment"),
        title: "Replayed",
        workspaceRoot,
      };
      // Read before the project was added, then changed on disk.
      yield* enrichment.readRepositoryIdentity(workspaceRoot);
      yield* Ref.set(metadataVersion, 2);
      assert.isTrue(Exit.isFailure(yield* service.create(input).pipe(Effect.exit)));

      yield* service.create(input);

      assert.equal(
        (yield* enrichment.readRepositoryIdentity(workspaceRoot))?.canonicalKey,
        `example.test/v2${workspaceRoot}`,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a folder whose path ends in a space instead of using its neighbour", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-space-" });
    // Other path fields trim on the wire, so a project here would run in `foo`.
    yield* fileSystem.makeDirectory(`${fixture}/foo`);
    yield* fileSystem.makeDirectory(`${fixture}/foo `);

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      for (const workspaceRoot of [`${fixture}/foo `, `${fixture}/foo /`, `${fixture}/new /.`]) {
        const rejected = yield* service
          .create({
            commandId: CommandId.make(`command:space:create:${workspaceRoot}`),
            projectId: ProjectId.make("project:space"),
            title: "foo",
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(Effect.flip);
        assert.equal(rejected._tag, "ProjectInvalidError", workspaceRoot);
      }
      assert.isFalse(yield* fileSystem.exists(`${fixture}/new `));
      assert.isTrue(Option.isNone(yield* service.getByWorkspaceRoot(`${fixture}/foo`)));

      const projectId = ProjectId.make("project:space:move");
      yield* service.create({
        commandId: CommandId.make("command:space:base"),
        projectId,
        title: "foo",
        workspaceRoot: `${fixture}/foo`,
      });
      assert.isTrue(Option.isNone(yield* service.getByWorkspaceRoot(`${fixture}/foo `)));
      for (const target of [`${fixture}/foo /`, `${fixture}/missing /`, `${fixture}/missing /.`]) {
        const moved = yield* service
          .update({
            commandId: CommandId.make(`command:space:move:${target}`),
            projectId,
            workspaceRoot: target,
          })
          .pipe(Effect.flip);
        assert.equal(moved._tag, "ProjectInvalidError", target);
      }

      const trailingSpaceHome = `${fixture}/home `;
      const homeRejected = yield* service
        .create({
          commandId: CommandId.make("command:space:create:home"),
          projectId: ProjectId.make("project:space:home"),
          title: "home",
          workspaceRoot: "~/",
          createWorkspaceRootIfMissing: true,
        })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, trailingSpaceHome), Effect.flip);
      assert.equal(homeRejected._tag, "ProjectInvalidError");
      assert.isFalse(yield* fileSystem.exists(trailingSpaceHome));

      const homeUpdateRejected = yield* service
        .update({
          commandId: CommandId.make("command:space:update:home"),
          projectId,
          workspaceRoot: "~/",
        })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, trailingSpaceHome), Effect.flip);
      assert.equal(homeUpdateRejected._tag, "ProjectInvalidError");
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("bumps topologyRevision even when interrupted after a durable project commit", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const committed = yield* Deferred.make<void>();
    const releaseCommit = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        Effect.gen(function* () {
          const result = yield* eventSink.commitProjectCommand(input);
          yield* Deferred.succeed(committed, undefined);
          yield* Deferred.await(releaseCommit);
          return result;
        }),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:interrupt-topology");
    const commandId = CommandId.make("command:interrupt-topology:create");
    assert.equal(yield* service.topologyRevision, 0);

    const creation = yield* service
      .create({
        commandId,
        projectId,
        title: "Interrupted create",
        workspaceRoot: "/work/interrupted-create",
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(committed);
    const interrupting = yield* Fiber.interrupt(creation).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(releaseCommit, undefined);
    yield* Fiber.join(interrupting);

    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(Option.isSome(yield* service.getById(projectId)));
    assert.equal(yield* service.topologyRevision, 1);

    // Retrying the same command id replays the receipt without bumping topologyRevision twice.
    yield* service.create({
      commandId,
      projectId,
      title: "Interrupted create",
      workspaceRoot: "/work/interrupted-create",
    });
    assert.equal(yield* service.topologyRevision, 1);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "advances topologyRevision only after real commits, never during beforeCommit or on failed writes",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const eventSink = yield* EventSink.EventSinkV2;
      let failSettingsWrite = true;
      let failCommit = false;
      const observedDuringBeforeCommit: Array<number> = [];
      let serviceRef: Context.Service.Shape<typeof ProjectService.ProjectService> | null = null;

      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          updateProjectSettingsOverride: (projectId, changes) =>
            Effect.gen(function* () {
              if (serviceRef !== null) {
                observedDuringBeforeCommit.push(yield* serviceRef.topologyRevision);
              }
              if (failSettingsWrite) {
                failSettingsWrite = false;
                return yield* new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                });
              }
              return yield* settings.updateProjectSettingsOverride(projectId, changes);
            }),
        }),
        Effect.provideService(EventSink.EventSinkV2, {
          ...eventSink,
          commitProjectCommand: (input) =>
            failCommit
              ? Effect.suspend(() => {
                  failCommit = false;
                  return new EventSink.EventSinkWriteError({
                    eventCount: 1,
                    commandId: input.commandId,
                    cause: new Error("Simulated commit rollback"),
                  });
                })
              : eventSink.commitProjectCommand(input),
        }),
      );
      serviceRef = service;

      const projectId = ProjectId.make("project:before-commit-topology");
      assert.equal(yield* service.topologyRevision, 0);

      yield* service.create({
        commandId: CommandId.make("command:before-commit-topology:create"),
        projectId,
        title: "Before commit topology",
        workspaceRoot: "/work/before-commit-a",
      });
      assert.equal(yield* service.topologyRevision, 1);

      // Rename without topology changes keeps topologyRevision unchanged.
      yield* service.update({
        commandId: CommandId.make("command:before-commit-topology:rename"),
        projectId,
        title: "Renamed",
      });
      assert.equal(yield* service.topologyRevision, 1);

      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "configure" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const moveWithScripts = {
        commandId: CommandId.make("command:before-commit-topology:move"),
        projectId,
        workspaceRoot: "/work/before-commit-b",
        scripts,
      };

      // 1) Failing beforeCommit (settings write failure) must commit nothing and not bump revision.
      const beforeCommitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(beforeCommitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        "/work/before-commit-a",
      );

      // 2) A failed/rolled-back commit must also leave topologyRevision unchanged.
      failCommit = true;
      const commitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(commitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);

      // 3) Retrying the same commandId succeeds: beforeCommit still observes 1, then post-commit bumps to 2.
      const moved = yield* service.update(moveWithScripts);
      assert.equal(moved.workspaceRoot, "/work/before-commit-b");
      assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, moved), scripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 4) Replaying the already-committed commandId skips beforeCommit and keeps topologyRevision at 2.
      yield* service.update(moveWithScripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 5) Deleting the project bumps topologyRevision to 3.
      yield* service.delete({
        commandId: CommandId.make("command:before-commit-topology:delete"),
        projectId,
      });
      assert.equal(yield* service.topologyRevision, 3);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "create and workspaceRoot update coordinate with worktree removal across descendant subdirectories",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-project-race-" });
      const worktreeRoot = path.join(tmp, "wt-remove");
      const subForCreate = path.join(worktreeRoot, "packages", "create-sub");
      const worktreeRootForUpdate = path.join(tmp, "wt-update");
      const subForUpdate = path.join(worktreeRootForUpdate, "packages", "update-sub");
      const initialDir = path.join(tmp, "initial-project");
      yield* fileSystem.makeDirectory(subForCreate, { recursive: true });
      yield* fileSystem.makeDirectory(subForUpdate, { recursive: true });
      yield* fileSystem.makeDirectory(initialDir, { recursive: true });

      const realWorkspacePaths = yield* WorkspacePaths.WorkspacePaths.pipe(
        Effect.provide(WorkspacePaths.layer),
      );
      const fsRoot = path.parse(tmp).root;
      let onRootLstat: (() => void) | null = null;
      const observedFs: FileSystem.FileSystem = {
        ...fileSystem,
        lstat: (target) =>
          fileSystem.lstat(target).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (target === fsRoot && onRootLstat !== null) {
                  const notify = onRootLstat;
                  onRootLstat = null;
                  notify();
                }
              }),
            ),
          ),
      };
      let normalizeCount = 0;
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(FileSystem.FileSystem, observedFs),
        Effect.provideService(WorkspacePaths.WorkspacePaths, {
          ...realWorkspacePaths,
          normalizeWorkspaceRoot: (root, opts) =>
            Effect.sync(() => {
              normalizeCount += 1;
            }).pipe(Effect.andThen(realWorkspacePaths.normalizeWorkspaceRoot(root, opts))),
        }),
      );
      const projectStore = yield* ProjectStore.ProjectStoreV2;

      // 1) Removal holds the worktree root: concurrent create on a subdirectory blocks at the
      // boundary before normalizeWorkspaceRoot, then fails once removal deletes the worktree.
      const removalHeld = yield* Deferred.make<void>();
      const finishRemoval = yield* Deferred.make<void>();
      const removalFiber = yield* withWorkspaceRemovalReservation(
        fileSystem,
        path,
        [{ path: worktreeRoot, followLeafSymlink: true }],
        Effect.gen(function* () {
          yield* Deferred.succeed(removalHeld, undefined);
          yield* Deferred.await(finishRemoval);
          yield* fileSystem.remove(worktreeRoot, { recursive: true });
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removalHeld);

      const createReachedBoundary = yield* Deferred.make<void>();
      onRootLstat = () => {
        Deferred.doneUnsafe(createReachedBoundary, Effect.void);
      };
      const createFiber = yield* service
        .create({
          commandId: CommandId.make("command:race:create-during-removal"),
          projectId: ProjectId.make("project:race-create"),
          title: "Race create",
          workspaceRoot: subForCreate,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(createReachedBoundary);
      yield* Effect.yieldNow;
      assert.equal(normalizeCount, 0);

      yield* Deferred.succeed(finishRemoval, undefined);
      yield* Fiber.join(removalFiber);
      const createErr = yield* Fiber.join(createFiber).pipe(Effect.flip);
      assert.equal(normalizeCount, 1);
      assert.equal(createErr._tag, "ProjectOperationError");
      if (createErr._tag === "ProjectOperationError") {
        assert.equal(createErr.operation, "normalize-workspace");
        assert.instanceOf(createErr.cause, WorkspacePaths.WorkspaceRootNotExistsError);
      }
      assert.isTrue(Option.isNone(yield* service.getById(ProjectId.make("project:race-create"))));

      // 2) Same guarantee for ProjectService.update relocating workspaceRoot into a worktree subdir.
      const existingId = ProjectId.make("project:race-update");
      yield* service.create({
        commandId: CommandId.make("command:race:seed"),
        projectId: existingId,
        title: "Existing",
        workspaceRoot: initialDir,
      });

      const updateRemovalHeld = yield* Deferred.make<void>();
      const finishUpdateRemoval = yield* Deferred.make<void>();
      const updateRemovalFiber = yield* withWorkspaceRemovalReservation(
        fileSystem,
        path,
        [{ path: worktreeRootForUpdate, followLeafSymlink: true }],
        Effect.gen(function* () {
          yield* Deferred.succeed(updateRemovalHeld, undefined);
          yield* Deferred.await(finishUpdateRemoval);
          yield* fileSystem.remove(worktreeRootForUpdate, { recursive: true });
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(updateRemovalHeld);

      const normalizeBeforeUpdate = normalizeCount;
      const updateReachedBoundary = yield* Deferred.make<void>();
      onRootLstat = () => {
        Deferred.doneUnsafe(updateReachedBoundary, Effect.void);
      };
      const updateFiber = yield* service
        .update({
          commandId: CommandId.make("command:race:relocate-during-removal"),
          projectId: existingId,
          workspaceRoot: subForUpdate,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(updateReachedBoundary);
      yield* Effect.yieldNow;
      assert.equal(normalizeCount, normalizeBeforeUpdate);

      yield* Deferred.succeed(finishUpdateRemoval, undefined);
      yield* Fiber.join(updateRemovalFiber);
      const updateErr = yield* Fiber.join(updateFiber).pipe(Effect.flip);
      assert.equal(normalizeCount, normalizeBeforeUpdate + 1);
      assert.equal(updateErr._tag, "ProjectOperationError");
      if (updateErr._tag === "ProjectOperationError") {
        assert.equal(updateErr.operation, "normalize-workspace");
        assert.instanceOf(updateErr.cause, WorkspacePaths.WorkspaceRootNotExistsError);
      }
      assert.equal(Option.getOrThrow(yield* service.getById(existingId)).workspaceRoot, initialDir);

      // 3) Reverse direction: a worktree removal arriving while ProjectService.create is in flight
      // blocks at the boundary until create commits, then observes the newly registered project.
      const reverseRoot = path.join(tmp, "wt-reverse");
      const reverseSub = path.join(reverseRoot, "nested");
      yield* fileSystem.makeDirectory(reverseSub, { recursive: true });
      const createEntered = yield* Deferred.make<void>();
      const releaseCreate = yield* Deferred.make<void>();
      const gatedService = yield* ProjectService.make.pipe(
        Effect.provideService(WorkspacePaths.WorkspacePaths, {
          ...realWorkspacePaths,
          normalizeWorkspaceRoot: (root, opts) =>
            realWorkspacePaths
              .normalizeWorkspaceRoot(root, opts)
              .pipe(
                Effect.tap(() =>
                  Deferred.succeed(createEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCreate)),
                  ),
                ),
              ),
        }),
      );
      const gatedCreateFiber = yield* gatedService
        .create({
          commandId: CommandId.make("command:race:create-before-removal"),
          projectId: ProjectId.make("project:race-reverse"),
          title: "Reverse race",
          workspaceRoot: reverseSub,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(createEntered);

      const removalReachedBoundary = yield* Deferred.make<void>();
      onRootLstat = () => {
        Deferred.doneUnsafe(removalReachedBoundary, Effect.void);
      };
      let removalBodyEntered = false;
      const checkFiber = yield* withWorkspaceRemovalReservation(
        observedFs,
        path,
        [{ path: reverseRoot, followLeafSymlink: true }],
        Effect.gen(function* () {
          removalBodyEntered = true;
          const shells = yield* projectStore.listShells();
          return yield* findProjectInsideWorkspaceTargets(
            fileSystem,
            path,
            [{ path: reverseRoot, followLeafSymlink: true }],
            shells,
          );
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removalReachedBoundary);
      yield* Effect.yieldNow;
      assert.isFalse(removalBodyEntered);

      yield* Deferred.succeed(releaseCreate, undefined);
      yield* Fiber.join(gatedCreateFiber);
      const matched = yield* Fiber.join(checkFiber);
      assert.isTrue(removalBodyEntered);
      assert.isNotNull(matched);
      assert.equal(matched?.id, ProjectId.make("project:race-reverse"));
    }).pipe(Effect.scoped, Effect.provide(layerProjectServiceDependencies)),
);

it.effect("opens no syncFolders span when hydrate is not due and resumes once due", () =>
  Effect.gen(function* () {
    const syncEnded = yield* Queue.unbounded<void>();
    let startedSyncSpans = 0;
    const tracer = Tracer.make({
      span: (options) => {
        if (options.name === "ProjectService.syncFolders") {
          startedSyncSpans += 1;
        }
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          if (span.name === "ProjectService.syncFolders") {
            Queue.offerUnsafe(syncEnded, undefined);
          }
        };
        return span;
      },
    });

    const fileSystem = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "project-sync-folders-due-",
    });
    const service = yield* ProjectService.make.pipe(Effect.withTracer(tracer));
    const projectId = ProjectId.make("project:sync-folders-due");

    yield* service
      .create({
        commandId: CommandId.make("command:sync-folders-due:create"),
        projectId,
        title: "Due check",
        workspaceRoot,
      })
      .pipe(Effect.withTracer(tracer));
    yield* Queue.take(syncEnded);
    assert.equal(startedSyncSpans, 1);

    // Not-due reads through getById, snapshot, and listPage must not fork or open syncFolders spans.
    yield* service.getById(projectId).pipe(Effect.withTracer(tracer));
    yield* service.snapshot.pipe(Effect.withTracer(tracer));
    yield* service.listPage({ cursor: 0, limit: 10 }).pipe(Effect.withTracer(tracer));
    yield* TestClock.adjust("29 seconds");
    yield* service.getById(projectId).pipe(Effect.withTracer(tracer));
    yield* Effect.yieldNow;
    assert.equal(startedSyncSpans, 1);

    // Once the 30s interval elapses, hydrate runs syncFolders again.
    yield* TestClock.adjust("1 second");
    yield* service.getById(projectId).pipe(Effect.withTracer(tracer));
    yield* Queue.take(syncEnded);
    assert.equal(startedSyncSpans, 2);

    // getShell never hydrates or schedules folder syncs, even after the interval elapses again.
    yield* TestClock.adjust("30 seconds");
    assert.isTrue(
      Option.isSome(yield* service.getShell(projectId).pipe(Effect.withTracer(tracer))),
    );
    yield* Effect.yieldNow;
    assert.equal(startedSyncSpans, 2);
  }).pipe(Effect.scoped, Effect.provide(layerProjectServiceDependencies)),
);

it.effect("clears scanningRoots via fiber observer even if a folder sync fiber dies", () =>
  Effect.gen(function* () {
    const syncEnded = yield* Queue.unbounded<void>();
    let startedSyncSpans = 0;
    const tracer = Tracer.make({
      span: (options) => {
        if (options.name === "ProjectService.syncFolders") {
          startedSyncSpans += 1;
        }
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          if (span.name === "ProjectService.syncFolders") {
            Queue.offerUnsafe(syncEnded, undefined);
          }
        };
        return span;
      },
    });

    const fileSystem = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "project-sync-folders-defect-",
    });
    const realRoot = yield* fileSystem.realPath(workspaceRoot);
    let failNextRead = false;
    const flakyFs: FileSystem.FileSystem = {
      ...fileSystem,
      readDirectoryEntries: (target) =>
        Effect.suspend(() => {
          if (failNextRead && (target === workspaceRoot || target === realRoot)) {
            failNextRead = false;
            return Effect.die(new Error("simulated readDirectoryEntries defect"));
          }
          return fileSystem.readDirectoryEntries(target);
        }),
    };
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(FileSystem.FileSystem, flakyFs),
      Effect.withTracer(tracer),
    );
    const projectId = ProjectId.make("project:sync-folders-defect");

    yield* service
      .create({
        commandId: CommandId.make("command:sync-folders-defect:create"),
        projectId,
        title: "Defect cleanup",
        workspaceRoot,
      })
      .pipe(Effect.withTracer(tracer));
    yield* Queue.take(syncEnded);
    assert.equal(startedSyncSpans, 1);

    // Trigger a folder sync whose fiber dies with a defect.
    failNextRead = true;
    yield* TestClock.adjust("30 seconds");
    yield* service.getById(projectId).pipe(Effect.withTracer(tracer));
    yield* Queue.take(syncEnded);
    yield* Effect.yieldNow;
    assert.equal(startedSyncSpans, 2);
    assert.isFalse(failNextRead);

    // Once the interval elapses again, scanningRoots must have been cleared so the next sync runs.
    yield* TestClock.adjust("30 seconds");
    yield* service.getById(projectId).pipe(Effect.withTracer(tracer));
    yield* Queue.take(syncEnded);
    assert.equal(startedSyncSpans, 3);
  }).pipe(Effect.scoped, Effect.provide(layerProjectServiceDependencies)),
);
