import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import {
  CommandId,
  GitManagerError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("ThreadSettlementServiceV2 worker", () => {
  const WORKER_NOW = "2026-09-01T12:00:00.000Z";
  const WORKER_PROJECT_ID = ProjectId.make("project:settlement-worker");
  const WORKER_MODEL_SELECTION = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  } as const;
  const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: WORKER_MODEL_SELECTION.instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("provider execution is disabled in settlement tests"),
  };

  const makeBranchPullRequest = (state: "open" | "merged"): GitManager.GitBranchPullRequest => ({
    number: 42,
    title: "Branch pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: WORKER_NOW,
    ...(state === "merged" ? { mergedAt: WORKER_NOW } : {}),
  });

  const unusedGitManager: GitManager.GitManager["Service"] = {
    createWorktree: () => Effect.die("unused"),
    updateWorktreeSubmodules: () => Effect.void,
    status: () => Effect.die("unused"),
    localStatus: () => Effect.die("unused"),
    remoteStatus: () => Effect.succeed(null),
    branchPullRequest: () => Effect.succeed(null),
    commitPullRequest: () => Effect.succeed(null),
    checkedOutPullRequest: () => Effect.succeed(false),
    pullRequestDetail: () => Effect.die("unused"),
    pullRequestRead: () => Effect.die("unused"),
    invalidateLocalStatus: () => Effect.void,
    invalidateRemoteStatus: () => Effect.void,
    invalidateStatus: () => Effect.void,
    resolvePullRequest: () => Effect.die("unused"),
    preparePullRequestThread: () => Effect.die("unused"),
    runStackedAction: () => Effect.die("unused"),
    createPullRequest: () => Effect.die("unused"),
    subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
  };

  const unusedPullRequestService: PullRequestService.PullRequestService["Service"] = {
    list: () => Effect.die("unused"),
    listStats: () => Effect.die("unused"),
    filterOptions: () => Effect.die("unused"),
    routing: () => Effect.die("unused"),
    routingIdentity: () => Effect.die("unused"),
    withRoutingCredential: (_input, operation) => operation,
    summary: () => Effect.die("unused"),
    batchesReads: () => Effect.succeed(false),
    stack: () => Effect.succeed(null),
    mergeLandsStack: () => Effect.succeed(false),
    linkStack: () => Effect.die("unused"),
    subscribeMerges: Effect.succeed(Stream.empty),
    subscribeStateChanges: Effect.succeed(Stream.empty),
    reportState: () => Effect.void,
    subscribeRefreshes: Stream.empty,
    subscribeRefreshEvents: Stream.empty,
    subscribeLinkedThreadRefreshes: Stream.empty,
    notifyLinkedThreadsChanged: Effect.void,
    refreshAfterTurn: () => Effect.void,
    withSharedProjectReads: (effect) => effect,
    detail: () => Effect.die("unused"),
    preview: () => Effect.die("unused"),
    checks: () => Effect.succeed(null),
    watchFingerprint: () => Effect.succeed(null),
    activity: () => Effect.die("unused"),
    changes: () => Effect.succeed(Stream.empty),
    servesProject: () => Effect.succeed(false),
    addressedProject: () => Effect.undefined,
    addressedProjects: Effect.succeed([]),
    threadComments: () => Effect.die("unused"),
    diff: () => Effect.die("unused"),
    diffFileContents: () => Effect.die("unused"),
    filesViewed: () => Effect.die("unused"),
    setFilesViewed: () => Effect.void,
    changeBreakdown: () => Effect.die("unused"),
    runAction: () => Effect.die("unused"),
    checkLogs: () => Effect.die("unused"),
    rerunChecks: () => Effect.die("unused"),
    update: () => Effect.die("unused"),
    comment: () => Effect.die("unused"),
    updateComment: () => Effect.die("unused"),
    submitReview: () => Effect.die("unused"),
    replyToThread: () => Effect.die("unused"),
    setThreadResolution: () => Effect.die("unused"),
    setReaction: () => Effect.die("unused"),
    reviewerCandidates: () => Effect.die("unused"),
    requestReviewers: () => Effect.die("unused"),
    labelCandidates: () => Effect.die("unused"),
    setLabels: () => Effect.die("unused"),
    invalidate: () => Effect.void,
  };

  interface WorkerFixtureOptions {
    readonly workspaceRoot: string;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
    readonly onScriptRun?: (
      input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<void>;
    readonly onPendingEnqueue?: (threadId: ThreadId) => Effect.Effect<void>;
  }

  const makeWorkerFixture = Effect.fn("settlementTest.makeWorkerFixture")(function* (
    options: WorkerFixtureOptions,
  ) {
    const branchCalls = yield* Ref.make<ReadonlyArray<{ readonly branch: string }>>([]);
    const scriptRuns =
      yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerDb = SqlitePersistence.layerMemory;
    const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
      prefix: "onicode-settlement-test-",
    }).pipe(Layer.provide(layerNode));
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-settlement" },
      ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
      {
        databaseLayer: layerDb,
        runEffectWorker: false,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
      },
    );
    const layerProjections = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerDb),
    );
    const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDb));
    const layerServerSettings = ServerSettings.layerTest(options.settings);
    const layerTerminalManager = Layer.effect(
      TerminalManager.TerminalManager,
      Effect.flatMap(ServerConfig.ServerConfig, (config) =>
        TerminalManager.makeWithOptions({
          logsDir: config.terminalLogsDir,
          ptyAdapter: { spawn: () => Effect.die("unused pty") },
        }),
      ),
    ).pipe(
      Layer.provide(ProcessRunner.layer),
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerGitManager = Layer.succeed(GitManager.GitManager, {
      ...unusedGitManager,
      branchPullRequest: (input, readOptions) =>
        Ref.update(branchCalls, (calls) => [...calls, { branch: input.branch }]).pipe(
          Effect.andThen(
            options.branchPullRequest
              ? options.branchPullRequest(input, readOptions)
              : Effect.succeed(null),
          ),
        ),
    });
    const layerProjectScripts = Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun ? options.onScriptRun(input) : Effect.void),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    const layerPendingSettleScripts =
      options.onPendingEnqueue === undefined
        ? PendingSettleScripts.layer.pipe(Layer.provide(layerDb))
        : Layer.effect(
            PendingSettleScripts.PendingSettleScripts,
            Effect.map(PendingSettleScripts.PendingSettleScripts, (pending) =>
              PendingSettleScripts.PendingSettleScripts.of({
                ...pending,
                enqueue: (threadId, settledAt) =>
                  pending
                    .enqueue(threadId, settledAt)
                    .pipe(Effect.tap(() => options.onPendingEnqueue!(threadId))),
              }),
            ),
          ).pipe(Layer.provide(PendingSettleScripts.layer.pipe(Layer.provide(layerDb))));
    const layer = Layer.mergeAll(
      layerOrchestrator,
      layerProjections,
      layerProjectStore,
      layerServerSettings,
      layerTerminalManager,
      layerGitManager,
      Layer.succeed(PullRequestService.PullRequestService, unusedPullRequestService),
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      layerProjectScripts,
      layerPendingSettleScripts,
      layerDb,
    ).pipe(Layer.provideMerge(layerNode));
    return { layer, branchCalls, scriptRuns };
  });

  const seedProject = Effect.fn("settlementTest.seedProject")(function* (
    workspaceRoot: string,
    scriptsJson = "[]",
  ) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        ${WORKER_PROJECT_ID}, 'Project', ${workspaceRoot}, ${scriptsJson},
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
  });

  const createThread = (input: {
    readonly id: ThreadId;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    readonly lineage?: {
      readonly rootThreadId: ThreadId;
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: "fork" | "subagent" | null;
    };
  }) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:create:${input.id}`),
        threadId: input.id,
        projectId: WORKER_PROJECT_ID,
        title: input.id,
        modelSelection: WORKER_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: input.branch ?? null,
        worktreePath: input.worktreePath ?? null,
        ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
        createdBy: "user",
        creationSource: "web",
      }),
    );

  it.effect("a sweep verifies a few expired retained branches and keeps the rest for later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "settlement-cap-" });
      const fixture = yield* makeWorkerFixture({
        workspaceRoot: root,
        settings: {
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        // Keep the first four open so settling them does not trigger an immediate follow-up sweep
        // via `thread.settled`; the fifth has no PR and settles once the next sweep reaches it.
        branchPullRequest: ({ branch }) =>
          Effect.succeed(branch === "retained-4" ? null : makeBranchPullRequest("open")),
      });
      yield* Effect.gen(function* () {
        yield* seedProject(root);
        const threadIds = Array.from({ length: 5 }, (_, index) =>
          ThreadId.make(`thread:retained-${index}`),
        );
        for (const [index, threadId] of threadIds.entries()) {
          yield* TestClock.setTime(Date.parse(WORKER_NOW) - (index + 4) * DAY_MS);
          yield* createThread({ id: threadId, branch: `retained-${index}` });
        }
        yield* TestClock.setTime(Date.parse(WORKER_NOW));
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* TestClock.adjust("0 seconds");
        yield* service.drain;

        const checkedFirst = [
          ...new Set((yield* Ref.get(fixture.branchCalls)).map((call) => call.branch)),
        ].toSorted();
        assert.deepStrictEqual(checkedFirst, [
          "retained-0",
          "retained-1",
          "retained-2",
          "retained-3",
        ]);
        assert.isNull((yield* projections.getThread(threadIds[4]!)).settledAt);

        yield* TestClock.adjust("1 minute");
        yield* service.drain;
        const checkedAfter = [
          ...new Set((yield* Ref.get(fixture.branchCalls)).map((call) => call.branch)),
        ].toSorted();
        assert.deepStrictEqual(checkedAfter, [
          "retained-0",
          "retained-1",
          "retained-2",
          "retained-3",
          "retained-4",
        ]);
        assert.isNotNull((yield* projections.getThread(threadIds[4]!)).settledAt);
      }).pipe(Effect.provide(fixture.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("an expired retained branch that cannot be read backs off, then settles a day on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "settlement-backoff-" });
      const failing = yield* Ref.make(false);
      const fixture = yield* makeWorkerFixture({
        workspaceRoot: root,
        settings: {
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ cwd, branch }) =>
          Effect.flatMap(Ref.get(failing), (fails) =>
            fails
              ? Effect.fail(
                  new GitManagerError({
                    operation: "branchPullRequest",
                    cwd,
                    detail: `Multiple remotes track ${branch}. Its pull request is ambiguous.`,
                  }),
                )
              : Effect.succeed(makeBranchPullRequest("open")),
          ),
      });
      yield* Effect.gen(function* () {
        yield* seedProject(root);
        const threadId = ThreadId.make("thread:retained-unreadable");
        yield* TestClock.setTime(Date.parse(WORKER_NOW) - 12 * DAY_MS);
        yield* createThread({ id: threadId, branch: "unreadable" });
        yield* TestClock.setTime(Date.parse(WORKER_NOW));

        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* TestClock.adjust("0 seconds");
        yield* service.drain;
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 1);
        assert.isNull((yield* projections.getThread(threadId)).settledAt);

        yield* Ref.set(failing, true);
        yield* TestClock.adjust("1 minute");
        yield* service.drain;
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);

        // A failed read waits like one that found no pull request, and keeps the thread a while.
        yield* TestClock.adjust("23 hours");
        yield* service.drain;
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
        assert.isNull((yield* projections.getThread(threadId)).settledAt);

        yield* TestClock.adjust("1 hour");
        yield* service.drain;
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 3);
        assert.isNotNull((yield* projections.getThread(threadId)).settledAt);
      }).pipe(Effect.provide(fixture.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("runs the settle script once, for the last thread in a shared worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "settlement-shared-" });
      const sourceWt = path.join(root, "wt-source");
      const handedOffWt = path.join(root, "wt-handed-off");
      const markerWt = path.join(root, "wt-marker");
      for (const dir of [sourceWt, handedOffWt, markerWt]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      const fixture = yield* makeWorkerFixture({ workspaceRoot: root });
      const settleScriptJson = JSON.stringify([
        {
          id: "clean",
          name: "Clean",
          command: "clean",
          icon: "play",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(WORKER_NOW));
        yield* seedProject(root, settleScriptJson);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const rootId = ThreadId.make("thread:shared-root");
        const handedOffId = ThreadId.make("thread:handed-off-fork");
        const grandchildId = ThreadId.make("thread:grandchild-fork");
        const markerId = ThreadId.make("thread:marker");

        yield* createThread({ id: rootId, worktreePath: sourceWt });
        yield* createThread({
          id: handedOffId,
          worktreePath: handedOffWt,
          lineage: {
            rootThreadId: rootId,
            parentThreadId: rootId,
            relationshipToParent: "fork",
          },
        });
        // A fork of a fork that moved away still shares the root's worktree, spelled differently.
        yield* createThread({
          id: grandchildId,
          worktreePath: `${sourceWt}/`,
          lineage: {
            rootThreadId: rootId,
            parentThreadId: handedOffId,
            relationshipToParent: "fork",
          },
        });
        yield* createThread({ id: markerId, worktreePath: markerWt });

        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* TestClock.adjust("0 seconds");

        const settle = (threadId: ThreadId, tag: string) =>
          orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`command:settle:${tag}`),
            threadId,
          });
        // The root still works in the worktree, so the grandchild skips it.
        yield* settle(grandchildId, "grandchild-1");
        yield* settle(handedOffId, "handed-off");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, handedOffId);

        // The root settles last and runs it once for both; the grandchild's settlement is covered.
        yield* settle(rootId, "root");
        yield* settle(markerId, "marker");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, rootId);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, markerId);
      }).pipe(Effect.provide(fixture.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a settled thread deleted while its script is queued releases the one waiting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "settlement-delete-queued-" });
      const sourceWt = path.join(root, "wt-source");
      const holderWt = path.join(root, "wt-holder");
      const afterWt = path.join(root, "wt-after");
      for (const dir of [sourceWt, holderWt, afterWt]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      const waitingId = ThreadId.make("thread:waiting");
      const deletedId = ThreadId.make("thread:deleted");
      const holderId = ThreadId.make("thread:holder");
      const afterId = ThreadId.make("thread:after");
      const releaseHolder = yield* Deferred.make<void>();
      const deletedQueued = yield* Deferred.make<void>();
      const fixture = yield* makeWorkerFixture({
        workspaceRoot: root,
        onScriptRun: (input) =>
          input.threadId === holderId ? Deferred.await(releaseHolder) : Effect.void,
        onPendingEnqueue: (threadId) =>
          threadId === deletedId ? Deferred.succeed(deletedQueued, undefined) : Effect.void,
      });
      const settleScriptJson = JSON.stringify([
        {
          id: "clean",
          name: "Clean",
          command: "clean",
          icon: "play",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(WORKER_NOW));
        yield* seedProject(root, settleScriptJson);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* createThread({ id: waitingId, worktreePath: sourceWt });
        yield* createThread({ id: deletedId, worktreePath: sourceWt });
        yield* createThread({ id: holderId, worktreePath: holderWt });
        yield* createThread({ id: afterId, worktreePath: afterWt });

        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* TestClock.adjust("0 seconds");

        const settle = (threadId: ThreadId, tag: string) =>
          orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`command:settle:${tag}`),
            threadId,
          });
        yield* settle(waitingId, "waiting");
        // The holder's script keeps the slot, so the next settlement there queues behind it.
        yield* settle(holderId, "holder");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, holderId);
        yield* settle(deletedId, "deleted");
        yield* Deferred.await(deletedQueued);
        assert.isTrue(pending.has(deletedId));

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:delete:deleted"),
          threadId: deletedId,
        });
        yield* settle(afterId, "after");
        yield* Deferred.succeed(releaseHolder, undefined);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, waitingId);
      }).pipe(Effect.provide(fixture.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});
