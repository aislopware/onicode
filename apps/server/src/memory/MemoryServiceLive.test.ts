import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type MemoryScopeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ScheduledTask,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as InstructionsService from "../instructions/InstructionsService.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { MemoryProjects, type ProjectMemoryScopeReason } from "./MemoryProjects.ts";
import { type MemoryAgent, MemoryService } from "./MemoryService.ts";
import { make as makeMemoryService } from "./MemoryServiceLive.ts";
import { GLOBAL_SCOPE, make as makeStore, MemoryStore, repoScope } from "./MemoryStore.ts";

const projectId = ProjectId.make("project-live-1");
const threadId = ThreadId.make("thread-live-1");
const repo = repoScope("github.com/acme/live-app");
const localRepo = repoScope("local:/work/live-app");

interface HarnessFixture {
  scope: MemoryScopeId;
  reason?: ProjectMemoryScopeReason | undefined;
}

const agent = (overrides: Partial<MemoryAgent> = {}): MemoryAgent => ({
  threadId,
  projectId,
  providerInstanceId: "codex",
  interactionMode: "default",
  linked: false,
  workflowRun: false,
  turnKey: "thread-live-1:run-1",
  ...overrides,
});

const withMemoryLive = <A, E>(
  body: (
    fixture: HarnessFixture,
  ) => Effect.Effect<A, E, MemoryService | MemoryStore | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "memory-live-test-" });
    const fixture: HarnessFixture = { scope: repo };
    const store = yield* makeStore(path.join(root, "memory"));

    const currentProject = () => ({
      projectId,
      scope: fixture.scope,
      label: "acme/live-app",
      workspaceRoot: "/work/live-app",
      localScope: localRepo,
      reason: fixture.reason ?? (fixture.scope === localRepo ? "unresolved" : "standalone"),
    });

    const projects = MemoryProjects.of({
      scopeOf: (id) => Effect.sync(() => (id === projectId ? currentProject() : undefined)),
      all: Effect.sync(() => [currentProject()]),
      claudeMemoryDirectory: () => Effect.succeed(path.join(root, "claude", "memory")),
      codexMemoryDirectory: Effect.succeed(path.join(root, "codex", "memories")),
    });

    const instructionsLayer = Layer.succeed(InstructionsService.InstructionsService, {
      append: () => Effect.die("unused"),
    } as unknown as InstructionsService.InstructionsService["Service"]);

    const services = Layer.mergeAll(
      Layer.succeed(MemoryStore, store),
      Layer.succeed(MemoryProjects, projects),
      instructionsLayer,
    );

    const service = yield* makeMemoryService.pipe(Effect.provide(services));
    return yield* body(fixture).pipe(
      Effect.provideService(MemoryService, service),
      Effect.provideService(MemoryStore, store),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("MemoryServiceLive", () => {
  it.effect(
    "clears the nightly consolidation .ready gate even when a consolidation run completes with 0 writes (P1-5)",
    () =>
      withMemoryLive(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          const fs = yield* FileSystem.FileSystem;
          const taskId = ScheduledTaskId.make("task-zero-write");
          const consolidationThread = ThreadId.make("thread-consolidation-1");
          const consolidationRun = RunId.make("run-consolidation-1");
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
          const upserts: Array<ScheduledTaskUpsertInput> = [];

          const tasksLayer = Layer.succeed(ScheduledTaskService, {
            upsert: (input: ScheduledTaskUpsertInput) =>
              Effect.sync(() => {
                upserts.push(input);
                return { task: { id: input.id ?? taskId } };
              }),
            delete: () => Effect.succeed({}),
            list: () => Effect.succeed({ tasks: [{ id: taskId, enabled: true, projectId }] }),
            checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
          } as unknown as ScheduledTaskService["Service"]);
          const settingsLayer = ServerSettingsService.layerTest({
            defaultModelSelection: model,
          });
          const projectionsLayer = Layer.succeed(ProjectionStoreV2, {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed(
                tid === consolidationThread
                  ? { activeRunId: consolidationRun, latestRunId: consolidationRun }
                  : null,
              ),
            getRunMessage: (tid: ThreadId, rid: RunId) =>
              Effect.succeed(
                tid === consolidationThread && rid === consolidationRun
                  ? { scheduledTaskId: taskId }
                  : undefined,
              ),
          } as unknown as ProjectionStoreV2["Service"]);
          const envLayer = Layer.mergeAll(tasksLayer, settingsLayer, projectionsLayer);

          yield* TestClock.setTime(Date.UTC(2026, 11, 10, 12, 0, 0));
          for (let i = 0; i < 18; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${i}`,
              title: `Fact ${i}`,
              description: `Repo fact ${i}`,
              body: `Body ${i}`,
            });
          }

          yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(envLayer));
          const gateFile = store.consolidationGateFile(repo);
          assert.isTrue(yield* fs.exists(gateFile));
          // Gate script consumes the marker when triggered on schedule so a 0-write run cannot loop.
          assert.include(upserts[0]?.gateScript ?? "", gateFile);
          assert.match(upserts[0]?.gateScript ?? "", /rm -f|del \/f \/q/);

          // 1. Consolidation run starts via indexFor and finishes with 0 writes -> gate must clear.
          yield* TestClock.adjust("1 minute");
          yield* memory
            .indexFor(projectId, "claude", {
              threadId: consolidationThread,
              startedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 10, 12, 1, 0)),
            })
            .pipe(Effect.provide(envLayer));
          assert.isFalse(yield* fs.exists(gateFile));
          assert.isDefined((yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt);

          // Subsequent syncConsolidationGate / list polls must keep the gate cleared until a note changes.
          yield* store.syncConsolidationGate(repo);
          assert.isFalse(yield* fs.exists(gateFile));
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.isFalse(yield* fs.exists(gateFile));

          // 2. A later note edit re-opens the gate; a 0-write consolidation read clears it again.
          yield* TestClock.adjust("1 minute");
          yield* memory.write({
            scope: repo,
            type: "project",
            name: "fact-18",
            title: "Fact 18",
            description: "Fresh note after zero-write run",
            body: "New content.",
          });
          assert.isTrue(yield* fs.exists(gateFile));

          yield* TestClock.adjust("1 minute");
          yield* memory.agentRead(agent({ scheduledTaskId: taskId }), { names: ["fact-0"] });
          assert.isFalse(yield* fs.exists(gateFile));
        }),
      ),
  );

  it.effect(
    "records usage on MemoryServiceLive.read() and boosts fact priority on the next day (P2-19)",
    () =>
      withMemoryLive(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          yield* TestClock.setTime(Date.UTC(2026, 11, 1, 10, 0, 0));

          for (let i = 0; i < 18; i += 1) {
            yield* TestClock.adjust("1 minute");
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${String(i).padStart(2, "0")}`,
              title: `Fact ${i}`,
              description: `Repo fact number ${i}`,
              body: `Body ${i}`,
            });
          }

          // Update fact-00 once so it has a historical revision we can also inspect.
          const updated = yield* memory.write({
            scope: repo,
            type: "project",
            name: "fact-00",
            title: "Fact 0",
            description: "Repo fact number 0",
            body: "Updated body 0",
          });
          // Re-touch fact-01..fact-17 so fact-00 is again the oldest fact sitting in the compact tail.
          for (let i = 1; i < 18; i += 1) {
            yield* TestClock.adjust("1 minute");
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${String(i).padStart(2, "0")}`,
              title: `Fact ${i}`,
              description: `Repo fact number ${i}`,
              body: `Refreshed body ${i}`,
            });
          }

          const beforeRead = yield* memory.indexFor(projectId);
          assert.notInclude(beforeRead, "(fact-00.md)");
          assert.include(beforeRead, "fact-00");

          // Inspecting a historical revision must NOT count as a live note read.
          assert.isDefined(updated.revisionId);
          yield* memory.read({ scope: repo, name: "fact-00", revisionId: updated.revisionId });
          assert.deepStrictEqual(yield* store.usage(repo), {});

          // Reading the live note via MemoryService.read() records today's usage bucket.
          yield* memory.read({ scope: repo, name: "fact-00" });
          yield* memory.read({ scope: repo, name: "fact-00" });
          assert.deepStrictEqual(yield* store.usage(repo), {
            "fact-00": { "2026-12-01": 2 },
          });

          // Same-day index stays cache-stable (prior-day reads exclude today).
          const sameDay = yield* memory.indexFor(projectId);
          assert.strictEqual(sameDay, beforeRead);

          // On the next UTC day, usage recorded by read() promotes fact-00 into full fact lines.
          yield* TestClock.adjust("1 day");
          const nextDay = yield* memory.indexFor(projectId);
          assert.include(nextDay, "(fact-00.md)");
        }),
      ),
  );

  it.effect(
    "clears shownSuggestions on MemoryStore.rekey and surfaces tidySuggestion on global-tail compaction (P1-10, P2-26)",
    () => {
      const shownActions: Array<string> = [];
      const sink: FeatureMetrics.SentryMetricsApi = {
        count: (name, _value, { attributes }) => {
          if (name === "memory.tidy_suggestion" && typeof attributes.action === "string") {
            shownActions.push(attributes.action);
          }
        },
        distribution: () => {},
      };

      return withMemoryLive((fixture) =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;

          // P1-10: 10 repo facts (< 16, repoCompacted=false) + 8 global facts -> combined index compacts.
          fixture.scope = localRepo;
          fixture.reason = "unbound";
          for (let i = 0; i < 10; i += 1) {
            yield* memory.write({
              scope: localRepo,
              type: "project",
              name: `local-fact-${i}`,
              title: `Local Fact ${i}`,
              description: `Local fact ${i}`,
              body: `Body ${i}`,
            });
          }
          for (let i = 0; i < 8; i += 1) {
            yield* memory.write({
              scope: GLOBAL_SCOPE,
              type: "reference",
              name: `global-fact-${i}`,
              title: `Global Fact ${i}`,
              description: `Global fact ${i}`,
              body: `Global body ${i}`,
            });
          }

          const localListed = yield* memory.list;
          assert.deepStrictEqual(
            localListed.scopes.find((entry) => entry.scope === localRepo)?.tidySuggestion,
            { reason: "index_compacted", noteCount: 10 },
          );
          assert.deepStrictEqual(shownActions, ["shown"]);

          // Polling again while cached in shownSuggestions does NOT double-emit.
          yield* memory.list;
          assert.deepStrictEqual(shownActions, ["shown"]);

          // P2-26: Direct store.rekey(localRepo -> repo) clears shownSuggestions for source & target.
          yield* store.rekey(localRepo, { scope: repo, label: "acme/live-app" });
          fixture.scope = repo;
          fixture.reason = "bound";
          const rekeyedListed = yield* memory.list;
          assert.deepStrictEqual(
            rekeyedListed.scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
            { reason: "index_compacted", noteCount: 10 },
          );
          assert.deepStrictEqual(shownActions, ["shown", "shown"]);

          // Polling again on `repo` does NOT double-emit while cached in shownSuggestions.
          yield* memory.list;
          assert.deepStrictEqual(shownActions, ["shown", "shown"]);

          // If `repo` itself is already in shownSuggestions and another local scope with notes
          // rekeys into it, `repo` is cleared from shownSuggestions too.
          const secondLocal = repoScope("local:/work/second-clone");
          yield* memory.write({
            scope: secondLocal,
            type: "project",
            name: "second-clone-fact",
            title: "Second clone fact",
            description: "Fact from second clone",
            body: "Body.",
          });
          yield* store.rekey(secondLocal, { scope: repo, label: "acme/live-app" });
          yield* memory.list;
          assert.deepStrictEqual(shownActions, ["shown", "shown", "shown"]);
        }),
      ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
    },
  );

  it.effect(
    "uses profileSync.profileIdentity() and filters out localMemberId in hasRemoteConsolidationOwner (P1-4, P2-27)",
    () =>
      withMemoryLive(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const localTaskId = ScheduledTaskId.make("task-local-disabled");
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };

          for (let i = 0; i < 18; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${i}`,
              title: `Fact ${i}`,
              description: `Fact ${i}`,
              body: `Body ${i}`,
            });
          }

          let identityCalls = 0;
          let statusCalls = 0;
          const profileSyncLayer = Layer.succeed(ProfileSyncService.ProfileSyncService, {
            profileIdentity: () =>
              Effect.sync(() => {
                identityCalls += 1;
                return { profileId: "profile-1", memberId: "member-local" };
              }),
            status: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return { profileId: "profile-1", memberId: "member-local" };
              }),
          } as unknown as ProfileSyncService.ProfileSyncService["Service"]);

          // Local consolidation task is disabled; duplicate check returns ONLY our own localMemberId.
          // Filtering out localMemberId ensures the user still sees the tidy suggestion!
          const selfOnlyTasksLayer = Layer.succeed(ScheduledTaskService, {
            list: () => Effect.succeed({ tasks: [{ id: localTaskId, enabled: false, projectId }] }),
            upsert: (input: ScheduledTaskUpsertInput) =>
              Effect.succeed({ task: { id: input.id ?? localTaskId } }),
            delete: () => Effect.succeed({}),
            checkMemoryConsolidationDuplicates: (repoKey: string) =>
              Effect.succeed([
                {
                  ownerMemberId: "member-local",
                  ownerLabel: "This Mac",
                  taskId: localTaskId,
                  title: "Consolidate memory",
                  repoScopeKey: repoKey,
                  warning: "Self entry",
                },
              ]),
          } as unknown as ScheduledTaskService["Service"]);

          const selfOnlyResult = yield* memory.list.pipe(
            Effect.provide(Layer.merge(profileSyncLayer, selfOnlyTasksLayer)),
          );
          assert.deepStrictEqual(
            selfOnlyResult.scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
            { reason: "index_compacted", noteCount: 18 },
          );
          assert.isAbove(identityCalls, 0);
          assert.strictEqual(statusCalls, 0);

          // Enabling consolidation also uses profileIdentity() and filters out localMemberId warnings.
          const enabled = yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(
              Effect.provide(
                Layer.mergeAll(
                  profileSyncLayer,
                  selfOnlyTasksLayer,
                  ServerSettingsService.layerTest({ defaultModelSelection: model }),
                ),
              ),
            );
          assert.isUndefined(enabled.duplicateWarnings);
          assert.strictEqual(statusCalls, 0);

          // Disable local task again, then confirm a genuinely remote peer owner DOES suppress the nudge.
          yield* memory
            .setConsolidation({ projectId, enabled: false })
            .pipe(Effect.provide(Layer.merge(profileSyncLayer, selfOnlyTasksLayer)));

          const remoteOwnerTasksLayer = Layer.succeed(ScheduledTaskService, {
            list: () => Effect.succeed({ tasks: [] }),
            checkMemoryConsolidationDuplicates: (repoKey: string) =>
              Effect.succeed([
                {
                  ownerMemberId: "member-local",
                  ownerLabel: "This Mac",
                  taskId: localTaskId,
                  title: "Consolidate memory",
                  repoScopeKey: repoKey,
                  warning: "Self entry",
                },
                {
                  ownerMemberId: "member-remote",
                  ownerLabel: "Mac Studio",
                  taskId: ScheduledTaskId.make("task-remote-1"),
                  title: "Consolidate memory",
                  repoScopeKey: repoKey,
                  warning: "Remote entry",
                },
              ]),
          } as unknown as ScheduledTaskService["Service"]);

          const remoteSuppressed = yield* memory.list.pipe(
            Effect.provide(Layer.merge(profileSyncLayer, remoteOwnerTasksLayer)),
          );
          assert.isUndefined(
            remoteSuppressed.scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );
          assert.strictEqual(statusCalls, 0);
        }),
      ),
  );

  it.effect(
    "updates nightly consolidation gateScript and syncs the new gate after scope rekey (P1-3, M7DVM2O)",
    () =>
      withMemoryLive((fixture) =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          const fs = yield* FileSystem.FileSystem;
          const taskId = ScheduledTaskId.make("task-rekey-1");
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
          const upserts: Array<ScheduledTaskUpsertInput> = [];
          const storedTasks = new Map<ScheduledTaskId, ScheduledTask>();

          const upsertTask = (input: ScheduledTaskUpsertInput): ScheduledTask => {
            upserts.push(input);
            const id = input.id ?? taskId;
            const prev = storedTasks.get(id);
            const schedule =
              input.schedule.type === "webhook"
                ? { type: "webhook" as const, signature: null }
                : input.schedule;
            const nextGate =
              input.gateScript === undefined
                ? prev?.gateScript
                : input.gateScript === null
                  ? undefined
                  : input.gateScript;
            const next: ScheduledTask = {
              id,
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled,
              schedule,
              projectId: input.projectId,
              threadId: input.threadId ?? prev?.threadId ?? null,
              ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
              sendMode: input.sendMode ?? prev?.sendMode ?? "queue",
              workspaceStrategy: input.workspaceStrategy,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              createdBy: input.createdBy ?? prev?.createdBy ?? "user",
              creationSource: prev?.creationSource ?? input.creationSource ?? "web",
              createdAt: prev?.createdAt ?? "2026-12-10T12:00:00.000Z",
              updatedAt: "2026-12-10T12:00:00.000Z",
              nextRunAt: "2026-12-11T04:00:00.000Z",
              lastRunAt: prev?.lastRunAt ?? null,
              lastRunStatus: prev?.lastRunStatus ?? "never",
              lastRunError: prev?.lastRunError ?? null,
              runCount: prev?.runCount ?? 0,
              ...(nextGate === undefined ? {} : { gateScript: nextGate }),
            };
            storedTasks.set(id, next);
            return next;
          };

          const tasksLayer = Layer.succeed(ScheduledTaskService, {
            upsert: (input: ScheduledTaskUpsertInput) =>
              Effect.sync(() => ({ task: upsertTask(input) })),
            delete: (input: { readonly id: ScheduledTaskId }) =>
              Effect.sync(() => {
                storedTasks.delete(input.id);
                return { deleted: true, id: input.id };
              }),
            list: () => Effect.sync(() => ({ tasks: [...storedTasks.values()] })),
            find: (id: ScheduledTaskId) => Effect.sync(() => storedTasks.get(id) ?? null),
            checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
          } as unknown as ScheduledTaskService["Service"]);
          const settingsLayer = ServerSettingsService.layerTest({
            defaultModelSelection: model,
          });
          const envLayer = Layer.merge(tasksLayer, settingsLayer);

          yield* TestClock.setTime(Date.UTC(2026, 11, 10, 12, 0, 0));
          fixture.scope = localRepo;
          fixture.reason = "unbound";
          for (let i = 0; i < 18; i += 1) {
            yield* memory.write({
              scope: localRepo,
              type: "project",
              name: `local-fact-${i}`,
              title: `Local Fact ${i}`,
              description: `Local fact ${i}`,
              body: `Body ${i}`,
            });
          }

          yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(envLayer));
          const localGateFile = store.consolidationGateFile(localRepo);
          const repoGateFile = store.consolidationGateFile(repo);
          assert.isTrue(yield* fs.exists(localGateFile));
          assert.isFalse(yield* fs.exists(repoGateFile));
          assert.include(storedTasks.get(taskId)?.gateScript ?? "", localGateFile);

          // Rekey from local scope to remote repo scope via memory.list with ScheduledTaskService.
          fixture.scope = repo;
          fixture.reason = "bound";
          yield* memory.list.pipe(Effect.provide(envLayer));

          assert.isFalse(yield* fs.exists(localGateFile));
          assert.isTrue(yield* fs.exists(repoGateFile));
          assert.deepStrictEqual((yield* store.config).consolidation, {
            "github.com/acme/live-app": taskId,
          });
          const rekeyedTask = storedTasks.get(taskId);
          assert.isDefined(rekeyedTask?.gateScript);
          assert.include(rekeyedTask?.gateScript ?? "", repoGateFile);
          assert.notInclude(rekeyedTask?.gateScript ?? "", localGateFile);
          assert.strictEqual(upserts.at(-1)?.requireExisting, true);

          // Verify the new scope's gate clears on consolidation writes and re-opens on new notes.
          yield* TestClock.adjust("1 minute");
          yield* memory.agentUpdate(agent({ scheduledTaskId: taskId }), {
            name: "local-fact-0",
            body: "Consolidated on remote scope.",
          });
          assert.isFalse(yield* fs.exists(repoGateFile));

          yield* TestClock.adjust("1 minute");
          yield* memory.write({
            scope: repo,
            type: "project",
            name: "post-rekey-fact",
            title: "Post Rekey Fact",
            description: "Added after rekey",
            body: "Fresh content.",
          });
          assert.isTrue(yield* fs.exists(repoGateFile));

          // Also verify deferred flush when rekey ran outside a context carrying ScheduledTaskService.
          const deferredLocal = repoScope("local:/work/deferred-app");
          const deferredRemote = repoScope("github.com/acme/deferred-app");
          const deferredTaskId = ScheduledTaskId.make("task-rekey-deferred");
          upsertTask({
            id: deferredTaskId,
            title: "Consolidate memory",
            prompt: "Tidy notes",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "04:00" },
            projectId,
            workspaceStrategy: { type: "root" },
            modelSelection: model,
            runtimeMode: "auto",
            interactionMode: "default",
            gateScript: `test -f '${store.consolidationGateFile(deferredLocal)}'`,
          });
          yield* store.updateConfig((cfg) => ({
            ...cfg,
            consolidation: {
              ...cfg.consolidation,
              "local:/work/deferred-app": deferredTaskId,
            },
          }));
          yield* store.rekey(deferredLocal, { scope: deferredRemote, label: "acme/deferred-app" });
          // Before ScheduledTaskService is available, gateScript still points to deferredLocal.
          assert.include(
            storedTasks.get(deferredTaskId)?.gateScript ?? "",
            store.consolidationGateFile(deferredLocal),
          );
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.include(
            storedTasks.get(deferredTaskId)?.gateScript ?? "",
            store.consolidationGateFile(deferredRemote),
          );
        }),
      ),
  );

  it.effect(
    "does not let a failed consolidation run's lastRunAt suppress the nightly gate (M7DVM2H)",
    () =>
      withMemoryLive(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          const fs = yield* FileSystem.FileSystem;
          const taskId = ScheduledTaskId.make("task-failed-run");
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };

          let taskState: ScheduledTask = {
            id: taskId,
            title: "Consolidate memory",
            prompt: "Tidy notes",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "04:00" },
            projectId,
            threadId: null,
            threadMode: "new_thread",
            sendMode: "queue",
            workspaceStrategy: { type: "root" },
            modelSelection: model,
            runtimeMode: "auto",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            createdAt: "2026-12-10T12:00:00.000Z",
            updatedAt: "2026-12-10T12:00:00.000Z",
            nextRunAt: "2026-12-11T04:00:00.000Z",
            lastRunAt: null,
            lastRunStatus: "never",
            lastRunError: null,
            runCount: 0,
          };

          const tasksLayer = Layer.succeed(ScheduledTaskService, {
            upsert: (input: ScheduledTaskUpsertInput) =>
              Effect.sync(() => {
                taskState = {
                  ...taskState,
                  ...(input.gateScript == null ? {} : { gateScript: input.gateScript }),
                };
                return { task: taskState };
              }),
            delete: () => Effect.succeed({ deleted: true, id: taskId }),
            list: () => Effect.sync(() => ({ tasks: [taskState] })),
            runNow: () => Effect.sync(() => ({ task: taskState, threadId: null })),
            checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
          } as unknown as ScheduledTaskService["Service"]);
          const settingsLayer = ServerSettingsService.layerTest({
            defaultModelSelection: model,
          });
          const envLayer = Layer.merge(tasksLayer, settingsLayer);

          yield* TestClock.setTime(Date.UTC(2026, 11, 10, 12, 0, 0));
          for (let i = 0; i < 18; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${i}`,
              title: `Fact ${i}`,
              description: `Repo fact ${i}`,
              body: `Body ${i}`,
            });
          }

          yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(envLayer));
          const gateFile = store.consolidationGateFile(repo);
          assert.isTrue(yield* fs.exists(gateFile));

          // Simulate a failed scheduled attempt whose lastRunAt is newer than every note.
          yield* TestClock.adjust("5 minutes");
          const failedAt = "2026-12-10T12:05:00.000Z";
          taskState = {
            ...taskState,
            lastRunAt: failedAt,
            lastRunStatus: "failed",
            lastRunError: "Provider dispatch failed",
            runCount: 1,
          };

          yield* memory.indexFor(projectId).pipe(Effect.provide(envLayer));
          assert.isTrue(yield* fs.exists(gateFile));
          assert.isUndefined((yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt);

          // Even if the gate script already deleted .ready before dispatch failed, list restores it.
          yield* fs.remove(gateFile, { force: true });
          assert.isFalse(yield* fs.exists(gateFile));
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.isTrue(yield* fs.exists(gateFile));
          assert.isUndefined((yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt);

          // An in-progress attempt also must not prematurely suppress the gate via task overview.
          taskState = { ...taskState, lastRunStatus: "running", lastRunError: null };
          yield* memory.indexFor(projectId).pipe(Effect.provide(envLayer));
          assert.isTrue(yield* fs.exists(gateFile));
          assert.isUndefined((yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt);

          // A failed manual tidy dispatch (runNow returning threadId: null) must not clear the gate.
          const failedTidy = yield* memory.tidy({ projectId }).pipe(Effect.provide(envLayer));
          assert.isNull(failedTidy.threadId);
          assert.isTrue(yield* fs.exists(gateFile));
          assert.isUndefined((yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt);

          // Once the scheduled consolidation actually succeeds, lastRunAt records and clears the gate.
          const succeededAt = "2026-12-10T12:06:00.000Z";
          taskState = {
            ...taskState,
            lastRunAt: succeededAt,
            lastRunStatus: "succeeded",
            lastRunError: null,
          };
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.strictEqual(
            (yield* store.config).tidy?.["github.com/acme/live-app"]?.lastRunAt,
            succeededAt,
          );
          assert.isFalse(yield* fs.exists(gateFile));
        }),
      ),
  );

  it.effect(
    "CR M7DVnCS: installs gateScript on pre-existing consolidation tasks that lack one while preserving manual runs",
    () =>
      withMemoryLive(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const store = yield* MemoryStore;
          const memory = yield* MemoryService;
          const taskId = ScheduledTaskId.make("task:legacy-consolidation");
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };

          let taskState: ScheduledTask = {
            id: taskId,
            title: "Consolidate memory",
            prompt: "Tidy notes",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "04:00" },
            projectId,
            threadId: null,
            threadMode: "new_thread",
            sendMode: "queue",
            workspaceStrategy: { type: "root" },
            modelSelection: model,
            runtimeMode: "auto",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            nextRunAt: "2026-12-11T04:00:00.000Z",
            lastRunAt: null,
            lastRunStatus: "never",
            lastRunError: null,
            runCount: 0,
          };
          let upsertCount = 0;

          const tasksLayer = Layer.succeed(ScheduledTaskService, {
            list: () => Effect.sync(() => ({ tasks: [taskState] })),
            upsert: (input: ScheduledTaskUpsertInput) =>
              Effect.sync(() => {
                upsertCount += 1;
                taskState = {
                  ...taskState,
                  ...(input.gateScript == null ? {} : { gateScript: input.gateScript }),
                };
                return { task: taskState };
              }),
            delete: () => Effect.succeed({ deleted: true, id: taskId }),
            runNow: () => Effect.sync(() => ({ task: taskState, threadId: null })),
            checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
          } as unknown as ScheduledTaskService["Service"]);
          const settingsLayer = ServerSettingsService.layerTest({
            defaultModelSelection: model,
          });
          const envLayer = Layer.merge(tasksLayer, settingsLayer);

          // Pre-upgrade state: consolidation task is configured in store.config without gateScript.
          yield* store.updateConfig((config) => ({
            ...config,
            consolidation: { ...config.consolidation, "github.com/acme/live-app": taskId },
          }));
          yield* memory.write({
            scope: repo,
            type: "project",
            name: "single-note",
            title: "Only one note",
            description: "Below threshold",
            body: "Still below threshold",
          });

          // Reconciling via list() installs gateScript on the pre-existing task and keeps gate absent (1 note).
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.strictEqual(upsertCount, 1);
          assert.isDefined(taskState.gateScript);
          assert.isTrue(taskState.gateScript!.includes(store.consolidationGateFile(repo)));
          assert.isFalse(yield* fs.exists(store.consolidationGateFile(repo)));

          // Second pass does not re-upsert once gateScript is installed.
          yield* memory.list.pipe(Effect.provide(envLayer));
          assert.strictEqual(upsertCount, 1);
        }),
      ),
  );
});
