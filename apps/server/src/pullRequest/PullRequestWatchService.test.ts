import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@onicode/contracts";
import { PullRequestProviderError } from "@onicode/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@onicode/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: null,
});
const NOW = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");

function makeProject(): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: {
      canonicalKey: "github.com/onicode/onicode",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:Onicode/Onicode.git",
      },
      provider: SourceControlProviderKind.make("github"),
      displayName: "Onicode/Onicode",
      owner: "Onicode",
      name: "Onicode",
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests,
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "onicode/onicode",
    number,
    url: `https://github.com/onicode/onicode/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: OrchestrationV2AppThread;
  readonly readFailure?: PullRequestProviderError;
  /** Completed when the summary read starts, which then never answers. */
  readonly readHangs?: Deferred.Deferred<void>;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  readonly readHeadSha?: string;
  readonly detailChecks?: ReadonlyArray<PullRequestCheck>;
  readonly detailState?: PullRequestDetail["state"];
  readonly detailHeadSha?: string;
  readonly detailFailure?: PullRequestProviderError;
  readonly holdSummary?: {
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  readonly snoozedUntil?: string;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const reads = yield* Ref.make<ReadonlyArray<string>>([]);
  const thread = options.thread ?? makeThread([]);
  let draws = 0;
  let updateCounter = 0;
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(++draws));

  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-service" },
    ProviderAdapterRegistry.layerFromAdapters([]),
  ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

  const runtimeContext = yield* Layer.build(runtimeLayer);
  const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
  const seededThread =
    options.snoozedUntil === undefined
      ? thread
      : { ...thread, snoozedUntil: DateTime.makeUnsafe(options.snoozedUntil) };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`event:seed:${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: NOW,
        payload: seededThread,
      },
    ],
  });

  const observedOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    ...engine,
    dispatch: (command) =>
      Ref.update(commands, (recorded) => [...recorded, command]).pipe(
        Effect.andThen(engine.dispatch(command)),
      ),
  });

  const prHarness = yield* makePullRequestServiceHarness({
    projects: [makeProject()],
    onReadCacheInvalidate: (scope) =>
      // PullRequestService.invalidateRefCache clears both the project-scoped ref and the
      // cross-project repoRef alias for a single PR invalidation; record one entry per call.
      scope.startsWith('["repoRef",')
        ? Effect.void
        : Ref.update(reads, (calls) => [...calls, "invalidate"]),
    providers: [
      fakePullRequestProvider("github", {
        getChangeRequestSummary: ({ number, repository }) =>
          (options.holdSummary === undefined
            ? Effect.void
            : Deferred.succeed(options.holdSummary.reached, undefined).pipe(
                Effect.andThen(Deferred.await(options.holdSummary.release)),
              )
          ).pipe(
            Effect.andThen(() =>
              options.readHangs !== undefined
                ? Deferred.succeed(options.readHangs, undefined).pipe(Effect.andThen(Effect.never))
                : options.readFailure !== undefined
                  ? Effect.fail(options.readFailure)
                  : Effect.succeed({
                      number,
                      title: "Pull request",
                      url: `https://github.com/${repository}/pull/${number}`,
                      state: options.readState ?? "open",
                      isDraft: false,
                      headBranch: "feature",
                      baseBranch: "main",
                      ...(options.readHeadSha === undefined
                        ? {}
                        : { headSha: options.readHeadSha }),
                      author: { login: "julius", name: null, avatarUrl: null },
                      createdAt: "2026-08-19T00:00:00.000Z",
                      updatedAt: "2026-08-20T00:00:00.000Z",
                      labels: [],
                      ...(options.readChecksState === undefined
                        ? {}
                        : { checksState: options.readChecksState }),
                    }),
            ),
          ),
        getChangeRequest: ({ number, repository }) =>
          Ref.update(reads, (calls) => [...calls, "detail"]).pipe(
            Effect.andThen(
              options.detailFailure === undefined
                ? Effect.void
                : Effect.fail(options.detailFailure),
            ),
            Effect.as({
              number,
              title: "Pull request",
              url: `https://github.com/${repository}/pull/${number}`,
              author: { login: "julius", name: null, avatarUrl: null },
              body: "",
              baseBranch: "main",
              headBranch: "feature",
              headSha: options.detailHeadSha ?? options.readHeadSha ?? "aaaa111",
              state: options.detailState ?? "open",
              isDraft: false,
              mergeability: "mergeable" as const,
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              createdAt: "2026-08-19T00:00:00.000Z",
              updatedAt: "2026-08-20T00:00:00.000Z",
              mergedAt: null,
              closedAt: null,
              reviewRequestLogins: [],
              reviewers: [],
              labels: [],
              checks: options.detailChecks ?? [check("build", "failure")],
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              viewerPermissions: {
                actions: [],
                comment: true,
                resolve: false,
                verdicts: [],
                requestReviewers: false,
              },
            }),
          ),
      }),
    ],
  });

  const dependencies = Layer.mergeAll(
    observedOrchestrator,
    prHarness.layer,
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    reads,
    getThread: () => engine.getThreadShell(THREAD_ID),
    setThread: (next: OrchestrationV2AppThread) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`event:update:${++updateCounter}`),
            type: "thread.pull-request-synced",
            threadId: next.id,
            occurredAt: NOW,
            payload: next,
          },
        ],
      }),
    setWatching: (watching: boolean, target: PullRequestTarget) =>
      service.setWatching({ threadId: THREAD_ID, target, watching }),
    seedClientWatch: service.seedClientWatch,
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transientError = (operation: string) =>
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation,
            reason: "failed",
            detail: "The host is temporarily unavailable.",
          });
        const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
          [{ readChecksState: "pending" }, true],
          [{ readChecksState: "failing" }, false],
          // GitHub's summary rollup counts a cancelled check a newer run replaced.
          [{ readChecksState: "failing", detailChecks: [check("test", "pending")] }, true],
          [{ readChecksState: "failing", detailChecks: [check("test", "skipped")] }, undefined],
          // GitLab's summary reads only the parent pipeline; the detail adds its child pipelines.
          [{ readChecksState: "passing", detailChecks: [check("child", "pending")] }, true],
          [
            {
              readChecksState: "passing",
              detailChecks: [
                check("test", "success"),
                { ...check("Unlisted", "neutral"), placeholder: true },
              ],
            },
            undefined,
          ],
          [
            {
              readChecksState: "failing",
              detailChecks: [
                check("test", "success"),
                { ...check("Unlisted", "neutral"), placeholder: true },
              ],
            },
            false,
          ],
          // Only the detail sees GitLab's child pipelines, so an unconfirmed pass is no verdict.
          [
            { readChecksState: "passing", detailFailure: transientError("getChangeRequest") },
            undefined,
          ],
          [
            { readChecksState: "failing", detailFailure: transientError("getChangeRequest") },
            false,
          ],
          [{}, undefined],
          [{ readChecksState: null }, undefined],
          [{ readFailure: transientError("getChangeRequestSummary") }, undefined],
        ];
        for (const [options, checksPending] of cases) {
          const harness = yield* makeHarness(options);
          const result = yield* harness.setWatching(true, {
            url: "https://github.com/onicode/onicode/pull/9",
          });
          expect(result).toMatchObject({ number: 9, wasWatching: false });
          const commands = yield* Ref.get(harness.commands);
          expect(commands).toMatchObject([
            {
              type: "thread.pull-request.watch",
              number: 9,
              watching: true,
              link: { url: "https://github.com/onicode/onicode/pull/9", source: "agent" },
            },
          ]);
          const [command] = commands;
          expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
            checksPending,
          );
          const persisted = yield* harness.getThread();
          expect(persisted?.pullRequests?.some((link) => link.number === 9 && link.watch)).toBe(
            true,
          );
        }
      }),
    ),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          readChecksState: "passing",
          readHeadSha: "aaaa111",
          detailChecks: [check("build", "success")],
          detailHeadSha: "bbbb222",
        });
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/onicode/onicode/pull/9",
        });
        expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
        // The verdict is the confirming read's head, so a push before the first watch read is news.
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { checksPending: false, checksPassed: true, headSha: "bbbb222" },
        ]);

        const childFailing = yield* makeHarness({
          readChecksState: "passing",
          detailChecks: [check("parent", "success"), check("child", "failure")],
        });
        expect(
          (yield* childFailing.setWatching(true, {
            url: "https://github.com/onicode/onicode/pull/9",
          })).checksState,
        ).toBe("failing");
        expect((yield* Ref.get(childFailing.commands))[0]).not.toHaveProperty("checksPassed");

        const replaced = yield* makeHarness({
          readChecksState: "failing",
          detailChecks: [check("test", "success")],
        });
        expect(
          yield* replaced.setWatching(true, { url: "https://github.com/onicode/onicode/pull/9" }),
        ).toMatchObject({ wasWatching: false, checksState: "passing" });
        // A detail read cached from before a push would answer for the old head.
        expect(yield* Ref.get(replaced.reads)).toEqual(["invalidate", "detail"]);

        // The confirming read can find the pull request ended since the summary.
        const ended = yield* makeHarness({ readChecksState: "failing", detailState: "merged" });
        expect(
          yield* ended.setWatching(true, { url: "https://github.com/onicode/onicode/pull/9" }),
        ).toMatchObject({ watching: false, wasWatching: false, state: "merged" });
        expect(yield* Ref.get(ended.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("seeds a client's watch start from a confirmed read, as an agent's start is", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const start = {
          type: "thread.pull-request.watch" as const,
          commandId: CommandId.make("client-watch"),
          threadId: THREAD_ID,
          host: "github.com",
          repository: "onicode/onicode",
          number: 1,
          watching: true,
        };
        // The link snapshot keeps GitHub's rollup, which counts a cancelled check a rerun replaced.
        const replaced = yield* makeHarness({
          readChecksState: "failing",
          readHeadSha: "aaaa111",
          detailChecks: [check("test", "pending")],
        });
        expect(yield* replaced.seedClientWatch(start)).toEqual({
          ...start,
          checksPending: true,
          headSha: "aaaa111",
        });
        expect(yield* Ref.get(replaced.reads)).toEqual(["invalidate", "detail"]);
        const passing = yield* makeHarness({
          readChecksState: "passing",
          readHeadSha: "aaaa111",
          detailChecks: [check("test", "success")],
          detailHeadSha: "aaaa111",
        });
        expect(yield* passing.seedClientWatch(start)).toEqual({
          ...start,
          checksPending: false,
          checksPassed: true,
          headSha: "aaaa111",
        });

        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const watched = yield* makeHarness({
          readChecksState: "failing",
          thread: makeThread([makeLink(1, { headBranch: "feature", watch })]),
        });
        const offline = yield* makeHarness({
          readFailure: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequestSummary",
            reason: "missing-tool",
            detail: "gh is not installed.",
          }),
        });
        const unchanged = [
          [watched, start],
          [replaced, { ...start, checksPending: false }],
          [replaced, { ...start, watching: false }],
          // A host the server cannot read leaves the seed to the link, as before.
          [offline, start],
        ] as const;
        for (const [harness, command] of unchanged) {
          expect(yield* harness.seedClientWatch(command)).toBe(command);
        }
        expect(yield* Ref.get(watched.reads)).toEqual([]);

        // The press waits on this read, so a host that never answers falls back in time.
        const reading = yield* Deferred.make<void>();
        const slow = yield* makeHarness({ readHangs: reading });
        const seeding = yield* slow.seedClientWatch(start).pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        yield* TestClock.adjust(PullRequestWatchService.CLIENT_WATCH_READ_DEADLINE);
        expect(yield* Fiber.join(seeding)).toBe(start);
      }),
    ),
  );

  it.effect("watches and unwatches a PR named by number alone in the project's repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        expect(yield* harness.setWatching(true, { number: 9 })).toMatchObject({
          host: "github.com",
          repository: "onicode/onicode",
          number: 9,
          watching: true,
        });
        expect(yield* harness.setWatching(false, { number: 9 })).toMatchObject({
          repository: "onicode/onicode",
          number: 9,
          wasWatching: true,
        });
      }),
    ),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const freshMerged = yield* makeHarness({ readState: "merged" });
        expect(
          yield* freshMerged.setWatching(true, { repository: "onicode/onicode", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
        expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const merged = makeLink(1, { headBranch: "done" });
        const harness = yield* makeHarness({
          readFailure: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequestSummary",
            reason: "missing-tool",
            detail: "gh is not installed.",
          }),
          thread: makeThread([
            { ...merged, snapshot: merged.snapshot && { ...merged.snapshot, state: "merged" } },
            makeLink(2, { headBranch: "idle" }),
            makeLink(3, { headBranch: "watched", watch }),
          ]),
        });
        expect(
          yield* harness.setWatching(true, { repository: "onicode/onicode", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, state: "merged" });
        expect(
          yield* harness.setWatching(true, { repository: "onicode/onicode", number: 3 }),
        ).toMatchObject({ watching: true, wasWatching: true });
        expect(
          yield* harness.setWatching(false, { repository: "onicode/onicode", number: 3 }),
        ).toMatchObject({ wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.watch", number: 3, watching: true },
          { type: "thread.pull-request.watch", number: 3, watching: false },
        ]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.find((link) => link.number === 3)?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // link_pull_request on the old name stores the old repository with the URL the host reports.
        const linked = makeLink(9, {
          repository: "onicode/old-name",
          url: "https://github.com/onicode/new-name/pull/9",
          source: "agent",
          headBranch: "feature",
        });
        const harness = yield* makeHarness({ thread: makeThread([linked]) });
        yield* harness.setWatching(true, { url: "https://github.com/onicode/new-name/pull/9" });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.watch",
            host: "github.com",
            repository: "onicode/old-name",
            number: 9,
            watching: true,
          },
        ]);
      }),
    ),
  );

  it.effect(
    "does not start a duplicate watch when rename URL sync lands before a racing unwatch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const preSyncLink = makeLink(9, {
            repository: "onicode/old-name",
            url: "https://github.com/onicode/old-name/pull/9",
            source: "agent",
            headBranch: "feature",
          });
          const postSyncLink = {
            ...preSyncLink,
            url: "https://github.com/onicode/new-name/pull/9",
          };
          const harness = yield* makeHarness({
            thread: makeThread([preSyncLink]),
            holdSummary: { reached, release },
          });

          const watchFiber = yield* harness
            .setWatching(true, { url: "https://github.com/onicode/new-name/pull/9" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reached);

          // URL sync updates the existing link's URL, then unwatch resolves it to old-name.
          yield* harness.setThread(makeThread([postSyncLink]));
          yield* harness.setWatching(false, { url: "https://github.com/onicode/new-name/pull/9" });

          yield* Deferred.succeed(release, undefined);
          const result = yield* Fiber.join(watchFiber);
          expect(result.watching).toBe(false);
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            {
              type: "thread.pull-request.watch",
              repository: "onicode/old-name",
              number: 9,
              watching: false,
            },
          ]);
        }),
      ),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1, { headBranch: "feature" })], {
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          }),
        });
        const error = yield* harness
          .setWatching(true, { repository: "onicode/onicode", number: 1 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("does not end a watch silently on a thread snoozed with no end time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(3, { headBranch: "approved", watch })]),
          snoozedUntil: "9999-12-31T23:59:59.000Z",
        });
        const result = yield* harness.setWatching(false, {
          repository: "onicode/onicode",
          number: 3,
        });
        expect(result).toMatchObject({ wasWatching: true });
        // The watch was the only thing that could bring this thread back, so ending it must either
        // wake the thread or tell the agent it is still snoozed.
        const wokeThread = (yield* Ref.get(harness.commands)).some(
          (command) => command.type === "thread.unsnooze",
        );
        const toldStillSnoozed = JSON.stringify(result).toLowerCase().includes("snooze");
        expect({ wokeThread, toldStillSnoozed }).not.toEqual({
          wokeThread: false,
          toldStillSnoozed: false,
        });
      }),
    ),
  );
});
