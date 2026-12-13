import {
  AuthSourceControlWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IssueSummariesInput,
  IssueTrackerKind,
  ProjectId,
  WS_METHODS,
  type AuthSessionState,
  type IssueComment,
  type IssueCommentsPage,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  type IssueRef,
  type IssueSummary,
  type ServerConfig as ServerConfigType,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "@effect/vitest";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/app",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/app/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: "project-1" as ProjectId,
    projectTitle: "App",
    ...overrides,
  };
}

describe("mergeIssueListPage", () => {
  it("keeps rows from scopes the page did not continue and orders by update", () => {
    const held = [
      entry({ key: "1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      entry({ key: "9", scope: "acme/other", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const page = [entry({ key: "2", updatedAt: "2026-10-04T00:00:00.000Z" })];
    expect(mergeIssueListPage(held, page).map((row) => row.key)).toEqual(["2", "1", "9"]);
  });

  it("replaces a repeated row with the page's newer words", () => {
    const held = [entry({ key: "1", title: "Old title" })];
    const page = [
      entry({ key: "1", title: "New title", state: { category: "closed", name: "closed" } }),
    ];
    const merged = mergeIssueListPage(held, page);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.title).toBe("New title");
    expect(merged[0]?.state.category).toBe("closed");
  });
});

const comment = (id: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt: "2026-10-01T00:00:00.000Z",
  url: null,
});

describe("createIssueCommentPager", () => {
  it("drops older pages once a refresh lands, including one still loading, and pauses paging until it ends", async () => {
    // The refreshed detail hands back the same cursor, so only the refresh itself can tell pages apart.
    const detail = Atom.make(
      AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
    );
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    const ids = () => registry.get(pager.view).comments.map(({ id }) => id);
    const cursors: string[] = [];
    const page = AsyncResult.success<IssueCommentsPage>({
      comments: [comment("older"), comment("newest")],
      nextCursor: "second-page",
    });
    const read = async (cursor: string) => {
      cursors.push(cursor);
      return page;
    };
    try {
      await pager.loadOlder(registry, read);
      expect(ids()).toEqual(["older", "newest"]);

      const pending = Promise.withResolvers<typeof page>();
      const inFlight = pager.loadOlder(registry, () => pending.promise);
      const refreshed = Promise.withResolvers<void>();
      const refresh = pager.refresh(registry, async () => {
        await refreshed.promise;
        registry.set(
          detail,
          AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
        );
      });
      pending.resolve(page);
      await inFlight;

      await pager.loadOlder(registry, read);
      expect(registry.get(pager.view).canLoadOlder).toBe(false);
      refreshed.resolve();
      await refresh;
      expect(ids()).toEqual(["newest"]);
      await pager.loadOlder(registry, read);
      expect(cursors).toEqual(["first-page", "first-page"]);
      expect(ids()).toEqual(["older", "newest"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

describe("createMergedIssueListAtoms", () => {
  const answer: IssueListResult = {
    viewers: {},
    trackers: [],
    entries: [],
    errors: [],
    nextCursors: {},
  };

  it("refreshes the open listings of the environment written to", () => {
    const reads = new Map<string, number>();
    const lists = new Map<string, Atom.Atom<AsyncResult.AsyncResult<IssueListResult>>>();
    const list = (target: IssueListTarget) => {
      const key = `${target.environmentId}:${target.input.query}`;
      const existing = lists.get(key);
      if (existing !== undefined) return existing;
      const atom = Atom.make(() => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return AsyncResult.success(answer);
      });
      lists.set(key, atom);
      return atom;
    };
    const listings = createMergedIssueListAtoms(
      { list, refreshList: (registry, target) => registry.refresh(list(target)) },
      String,
    );
    const registry = AtomRegistry.make();
    const written = EnvironmentId.make("written");
    const other = EnvironmentId.make("other");
    try {
      const listing = listings.atom([
        { environmentId: written, input: { state: "open", query: "bug" } },
        { environmentId: other, input: { state: "open", query: "bug" } },
      ]);
      registry.mount(listing);

      listings.refreshEnvironment(registry, written);
      registry.get(listing);
      expect(Object.fromEntries(reads)).toEqual({ "written:bug": 2, "other:bug": 1 });
    } finally {
      registry.dispose();
    }
  });
});

describe("createIssueEnvironmentAtoms summaries & detail coordination", () => {
  const ENV_ID = EnvironmentId.make("issue-atoms-env");
  const PROJECT_ID = ProjectId.make("project-issue-atoms");
  const GITHUB = IssueTrackerKind.make("github");
  const GITLAB = IssueTrackerKind.make("gitlab");
  const TARGET = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Issue test",
    httpBaseUrl: "http://127.0.0.1:0",
    wsBaseUrl: "ws://127.0.0.1:0/ws",
  });
  const CONNECTED: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const NOOP_CACHE_STORE = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });

  const makeConfig = (capabilities: Partial<ServerConfigType["environment"]["capabilities"]>) =>
    ({
      environment: {
        environmentId: ENV_ID,
        label: TARGET.label,
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
          ...capabilities,
        },
      },
      auth: {
        policy: "loopback",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
      },
      cwd: "/workspace/issues",
      keybindingsConfigPath: "/workspace/issues/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/workspace/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: DEFAULT_SERVER_SETTINGS,
    }) satisfies ServerConfigType;

  const makeSummary = (ref: IssueRef, updatedAt: string): IssueSummary => ({
    tracker: ref.tracker,
    host: ref.host ?? "github.com",
    scope: ref.scope,
    key: ref.key,
    displayKey: `#${ref.key}`,
    title: `Issue ${ref.key}`,
    url: `https://${ref.host ?? "github.com"}/${ref.scope}/issues/${ref.key}`,
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });

  const makeDetail = (ref: IssueRef, updatedAt: string): IssueDetail => ({
    ...makeSummary(ref, updatedAt),
    projectId: ref.projectId,
    projectTitle: "App",
    writable: true,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    viewerPermissions: {
      setState: true,
      comment: true,
      edit: true,
      labels: true,
      assignees: true,
    },
    states: [],
    viewer: null,
    body: "",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  });

  const makeHarness = Effect.fn("IssueAtomsTest.makeHarness")(function* (
    client: WsRpcProtocolClient,
    capabilities: Partial<ServerConfigType["environment"]["capabilities"]>,
  ) {
    const rpcSession: RpcSession.RpcSession = {
      client,
      initialConfig: Effect.succeed(makeConfig(capabilities)),
      subscribeServerConfig: () => Stream.empty,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      requestUnanswered: () => Effect.never,
      closed: Effect.never,
    };
    const prepared: PreparedConnection = {
      environmentId: ENV_ID,
      label: TARGET.label,
      httpBaseUrl: TARGET.httpBaseUrl,
      socketUrl: TARGET.wsBaseUrl,
      httpAuthorization: { _tag: "Bearer", token: "test-token" },
      target: TARGET,
    };
    const authSession: AuthSessionState = {
      authenticated: true,
      auth: { policy: "loopback", bootstrapMethods: ["one-time-token"] },
      scopes: [AuthSourceControlWriteScope],
      permissions: [AuthSourceControlWriteScope],
    };
    const testHttpClient = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(authSession), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    const supervisorState = yield* SubscriptionRef.make(CONNECTED);
    const supervisorSession = yield* SubscriptionRef.make(Option.some(rpcSession));
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: supervisorState,
      session: supervisorSession,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(prepared),
      ),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
      closed: Effect.never,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map([[ENV_ID, { target: TARGET, profile: Option.none(), enabled: true }]]),
    );
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_envId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
      _envId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _envId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      entries,
      run,
      runStream,
      followStream,
      stateChanges: () => SubscriptionRef.changes(supervisorState),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Layer.succeed(Persistence.EnvironmentCacheStore, NOOP_CACHE_STORE),
        Layer.succeed(EnvironmentQueryStore, null),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
      ),
    );
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
      Effect.sync(() => reg.dispose()),
    );
    const issues = createIssueEnvironmentAtoms(runtime, () => Atom.make(0));
    return { issues, registry };
  });

  const readAtom = <A, E>(
    registry: AtomRegistry.AtomRegistry,
    atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  ) =>
    AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.tap(() => Effect.yieldNow),
    );

  it.live(
    "falls back to issues.summary on older Onicode servers and returns null when unsupported",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const singleCalls: IssueRef[] = [];
          const batchCalls: IssueSummariesInput[] = [];
          const client = {
            [WS_METHODS.issuesSummary]: (input: IssueRef) =>
              Effect.sync(() => {
                singleCalls.push(input);
                return makeSummary(input, "2026-10-01T00:00:00.000Z");
              }),
            [WS_METHODS.issuesSummaries]: (input: IssueSummariesInput) =>
              Effect.sync(() => {
                batchCalls.push(input);
                return [];
              }),
          } as unknown as WsRpcProtocolClient;

          const { issues, registry } = yield* makeHarness(client, {
            issues: true,
            issueSummaries: true,
          });
          const refs: IssueRef[] = [
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "1",
            },
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "2",
            },
            {
              projectId: PROJECT_ID,
              tracker: GITHUB,
              host: "github.com",
              scope: "acme/gh",
              key: "3",
            },
          ];
          const atoms = refs.map((input) => issues.summary({ environmentId: ENV_ID, input }));
          const unmounts = atoms.map((atom) => registry.mount(atom));
          yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((fn) => fn())));

          const values = yield* Effect.forEach(atoms, (atom) => readAtom(registry, atom));
          expect(values.map((v) => v?.key)).toEqual(["1", "2", "3"]);
          expect(batchCalls).toEqual([]);
          expect(singleCalls.map((ref) => `${ref.tracker}:${ref.key}`).sort()).toEqual([
            "github:3",
            "gitlab:1",
            "gitlab:2",
          ]);

          // A legacy server with neither issueSummaries nor gitLabIssueSummaries returns null with 0 RPCs.
          singleCalls.length = 0;
          const legacy = yield* makeHarness(client, { issues: true });
          const ghAtom = legacy.issues.summary({ environmentId: ENV_ID, input: refs[2]! });
          const unmountGh = legacy.registry.mount(ghAtom);
          yield* Effect.addFinalizer(() => Effect.sync(unmountGh));
          expect(yield* readAtom(legacy.registry, ghAtom)).toBeNull();
          expect(singleCalls).toEqual([]);
        }),
      ),
  );

  it.live(
    "does not fire summary RPCs on mutations when summary is unmounted or double-refresh when in flight",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let detailVersion = 1;
          let summaryCalls = 0;
          let summaryGate: Deferred.Deferred<void> | null = null;
          const ghRef: IssueRef = {
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "acme/gh",
            key: "9",
          };
          const client = {
            [WS_METHODS.issuesDetail]: (input: IssueRef) =>
              Effect.sync(() => makeDetail(input, `2026-10-0${detailVersion}T00:00:00.000Z`)),
            [WS_METHODS.issuesSummary]: (input: IssueRef) =>
              Effect.gen(function* () {
                summaryCalls += 1;
                const capturedVersion = detailVersion;
                if (summaryGate !== null) yield* Deferred.await(summaryGate);
                return makeSummary(input, `2026-10-0${capturedVersion}T00:00:00.000Z`);
              }),
            [WS_METHODS.issuesComment]: () =>
              Effect.sync(() => {
                detailVersion += 1;
                return {
                  id: `c-${detailVersion}`,
                  author: null,
                  body: "hello",
                  createdAt: `2026-10-0${detailVersion}T00:00:00.000Z`,
                  url: null,
                };
              }),
          } as unknown as WsRpcProtocolClient;

          // 1. Unmounted summary (mobile / Issues list / closed hover card): comment + detail answer starts 0 summary RPCs.
          const unmounted = yield* makeHarness(client, { issues: true });
          const detailAtom = unmounted.issues.detail({ environmentId: ENV_ID, input: ghRef });
          const unmountDetail = unmounted.registry.mount(detailAtom);
          yield* Effect.addFinalizer(() => Effect.sync(unmountDetail));
          expect((yield* readAtom(unmounted.registry, detailAtom)).updatedAt).toBe(
            "2026-10-01T00:00:00.000Z",
          );

          yield* unmounted.issues.comment.run(unmounted.registry, {
            environmentId: ENV_ID,
            input: { ...ghRef, body: "hello" },
          });
          expect((yield* readAtom(unmounted.registry, detailAtom)).updatedAt).toBe(
            "2026-10-02T00:00:00.000Z",
          );
          expect(summaryCalls).toBe(0);
          const unmountedSummary = unmounted.issues.summary({
            environmentId: ENV_ID,
            input: ghRef,
          });
          expect(
            unmounted.registry
              .getNodes()
              .has(unmountedSummary.initialValueTarget ?? unmountedSummary),
          ).toBe(false);
          // refreshCachedSummary also skips unmounted summaries without creating an orphan node.
          unmounted.issues.refreshCachedSummary(unmounted.registry, {
            environmentId: ENV_ID,
            input: ghRef,
          });
          expect(summaryCalls).toBe(0);
          expect(
            unmounted.registry
              .getNodes()
              .has(unmountedSummary.initialValueTarget ?? unmountedSummary),
          ).toBe(false);

          // 2. Mounted summary: detail.onAnswer refreshes once on external change, and never double-refreshes an in-flight refreshDetail.
          detailVersion = 1;
          const mounted = yield* makeHarness(client, { issues: true, issueSummaries: true });
          const mountedSummary = mounted.issues.summary({ environmentId: ENV_ID, input: ghRef });
          const mountedDetail = mounted.issues.detail({ environmentId: ENV_ID, input: ghRef });
          const unmountSummary = mounted.registry.mount(mountedSummary);
          const unmountMountedDetail = mounted.registry.mount(mountedDetail);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unmountSummary();
              unmountMountedDetail();
            }),
          );
          expect((yield* readAtom(mounted.registry, mountedSummary))?.updatedAt).toBe(
            "2026-10-01T00:00:00.000Z",
          );
          expect((yield* readAtom(mounted.registry, mountedDetail)).updatedAt).toBe(
            "2026-10-01T00:00:00.000Z",
          );
          expect(summaryCalls).toBe(1);

          // Hold the summary refetch triggered by comment -> refreshDetail so detail settles first.
          summaryGate = yield* Deferred.make<void>();
          yield* mounted.issues.comment.run(mounted.registry, {
            environmentId: ENV_ID,
            input: { ...ghRef, body: "second" },
          });
          expect((yield* readAtom(mounted.registry, mountedDetail)).updatedAt).toBe(
            "2026-10-02T00:00:00.000Z",
          );
          // detail.onAnswer and manual refreshCachedSummary must not cancel/duplicate the in-flight refresh.
          mounted.issues.refreshCachedSummary(mounted.registry, {
            environmentId: ENV_ID,
            input: ghRef,
          });
          yield* Deferred.succeed(summaryGate, undefined);
          summaryGate = null;
          expect((yield* readAtom(mounted.registry, mountedSummary))?.updatedAt).toBe(
            "2026-10-02T00:00:00.000Z",
          );
          expect(summaryCalls).toBe(2);

          // 3. External change seen via detail refresh triggers detail.onAnswer to refresh mounted summary once.
          detailVersion = 3;
          mounted.registry.refresh(mountedDetail);
          expect((yield* readAtom(mounted.registry, mountedDetail)).updatedAt).toBe(
            "2026-10-03T00:00:00.000Z",
          );
          expect((yield* readAtom(mounted.registry, mountedSummary))?.updatedAt).toBe(
            "2026-10-03T00:00:00.000Z",
          );
          expect(summaryCalls).toBe(3);

          // 4. Back-to-back mutations: a second write while the first summary refresh is still in flight
          // supersedes the stale pre-mutation summary read so the badge settles on the latest version.
          const staleGate = yield* Deferred.make<void>();
          summaryGate = staleGate;
          yield* mounted.issues.comment.run(mounted.registry, {
            environmentId: ENV_ID,
            input: { ...ghRef, body: "third" },
          });
          // First post-mutation summary (v4) is now in flight; commit v5 immediately before v4 finishes.
          summaryGate = null;
          yield* mounted.issues.comment.run(mounted.registry, {
            environmentId: ENV_ID,
            input: { ...ghRef, body: "fourth" },
          });
          yield* Deferred.succeed(staleGate, undefined);
          expect((yield* readAtom(mounted.registry, mountedDetail)).updatedAt).toBe(
            "2026-10-05T00:00:00.000Z",
          );
          expect((yield* readAtom(mounted.registry, mountedSummary))?.updatedAt).toBe(
            "2026-10-05T00:00:00.000Z",
          );

          // 5. Closed hover card (idle-TTL node still in registry.getNodes()): mutation + detail.onAnswer
          // marks it stale without evaluating it or firing any summary RPC.
          unmountSummary();
          const summaryCallsBeforeClosedMutation = summaryCalls;
          const summaryCache = mountedSummary.initialValueTarget ?? mountedSummary;
          expect(mounted.registry.getNodes().has(summaryCache)).toBe(true);
          yield* mounted.issues.comment.run(mounted.registry, {
            environmentId: ENV_ID,
            input: { ...ghRef, body: "while-closed" },
          });
          expect((yield* readAtom(mounted.registry, mountedDetail)).updatedAt).toBe(
            "2026-10-06T00:00:00.000Z",
          );
          expect(summaryCalls).toBe(summaryCallsBeforeClosedMutation);
          expect(mounted.registry.getNodes().get(summaryCache)?.currentState()).toBe("stale");
        }),
      ),
  );

  it.live(
    "filters oversized (>128-char) or blank GitLab keys to null before batching so valid siblings still load",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const batchCalls: IssueSummariesInput[] = [];
          const decodeSummariesInput = Schema.decodeUnknownEffect(IssueSummariesInput);
          const client = {
            [WS_METHODS.issuesSummaries]: (rawInput: IssueSummariesInput) =>
              decodeSummariesInput(rawInput).pipe(
                Effect.map((input) => {
                  batchCalls.push(input);
                  return input.keys.map((key) =>
                    makeSummary(
                      {
                        projectId: input.projectId,
                        tracker: input.tracker,
                        ...(input.host === undefined ? {} : { host: input.host }),
                        scope: input.scope,
                        key,
                      },
                      "2026-10-01T00:00:00.000Z",
                    ),
                  );
                }),
              ),
          } as unknown as WsRpcProtocolClient;

          const { issues, registry } = yield* makeHarness(client, {
            issues: true,
            issueSummaries: true,
            gitLabIssueSummaries: true,
          });
          const refs: IssueRef[] = [
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: " 12 ",
            },
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "9".repeat(129),
            },
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "   ",
            },
            {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "34",
            },
          ];
          const atoms = refs.map((input) => issues.summary({ environmentId: ENV_ID, input }));
          const unmounts = atoms.map((atom) => registry.mount(atom));
          yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((fn) => fn())));

          const values = yield* Effect.forEach(atoms, (atom) => readAtom(registry, atom));
          expect(values.map((v) => v?.key ?? null)).toEqual(["12", null, null, "34"]);
          expect(batchCalls).toHaveLength(1);
          expect(batchCalls[0]?.keys).toEqual(["12", "34"]);

          // An all-invalid batch resolves to null with 0 RPCs.
          const invalidOnlyAtom = issues.summary({
            environmentId: ENV_ID,
            input: {
              projectId: PROJECT_ID,
              tracker: GITLAB,
              host: "gitlab.com",
              scope: "acme/gl",
              key: "8".repeat(130),
            },
          });
          const unmountInvalid = registry.mount(invalidOnlyAtom);
          yield* Effect.addFinalizer(() => Effect.sync(unmountInvalid));
          expect(yield* readAtom(registry, invalidOnlyAtom)).toBeNull();
          expect(batchCalls).toHaveLength(1);
        }),
      ),
  );

  it.live(
    "suppresses repeated issues.summaries reads from detail.onAnswer while Success(null) is fresh and recovers once stale",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let batchCalls = 0;
          let detailVersion = 1;
          let returnSummary = false;
          const bigRef: IssueRef = {
            projectId: PROJECT_ID,
            tracker: GITLAB,
            host: "gitlab.com",
            scope: "acme/gl",
            key: "888",
          };
          const client = {
            [WS_METHODS.issuesSummaries]: (_input: IssueSummariesInput) =>
              Effect.sync(() => {
                batchCalls += 1;
                // First read simulates an oversized (> 8 MB) or temporarily omitted GitLab issue.
                return returnSummary
                  ? [makeSummary(bigRef, `2026-10-0${detailVersion}T00:00:00.000Z`)]
                  : [];
              }),
            [WS_METHODS.issuesDetail]: (input: IssueRef) =>
              Effect.sync(() => makeDetail(input, `2026-10-0${detailVersion}T00:00:00.000Z`)),
          } as unknown as WsRpcProtocolClient;

          const { issues, registry } = yield* makeHarness(client, {
            issues: true,
            issueSummaries: true,
            gitLabIssueSummaries: true,
          });
          const summaryAtom = issues.summary({ environmentId: ENV_ID, input: bigRef });
          const detailAtom = issues.detail({ environmentId: ENV_ID, input: bigRef });
          const unmountSummary = registry.mount(summaryAtom);
          const unmountDetail = registry.mount(detailAtom);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unmountSummary();
              unmountDetail();
            }),
          );

          expect(yield* readAtom(registry, summaryAtom)).toBeNull();
          expect(batchCalls).toBe(1);

          expect((yield* readAtom(registry, detailAtom)).updatedAt).toBe(
            "2026-10-01T00:00:00.000Z",
          );
          // While Success(null) is fresh, detail.onAnswer must not fire a wasted batch read.
          expect(registry.get(summaryAtom).waiting).toBe(false);
          expect(yield* readAtom(registry, summaryAtom)).toBeNull();
          expect(batchCalls).toBe(1);

          detailVersion = 2;
          registry.refresh(detailAtom);
          expect((yield* readAtom(registry, detailAtom)).updatedAt).toBe(
            "2026-10-02T00:00:00.000Z",
          );
          expect(registry.get(summaryAtom).waiting).toBe(false);
          expect(yield* readAtom(registry, summaryAtom)).toBeNull();
          expect(batchCalls).toBe(1);

          // Once the negative result becomes stale (> 30s), a detail load allows it to recover.
          const staleNow = (yield* Clock.currentTimeMillis) + 31_000;
          using _nowSpy = vi.spyOn(Date, "now").mockReturnValue(staleNow);
          returnSummary = true;
          detailVersion = 3;
          registry.refresh(detailAtom);
          expect((yield* readAtom(registry, detailAtom)).updatedAt).toBe(
            "2026-10-03T00:00:00.000Z",
          );
          expect((yield* readAtom(registry, summaryAtom))?.updatedAt).toBe(
            "2026-10-03T00:00:00.000Z",
          );
          expect(batchCalls).toBe(2);
        }),
      ),
  );

  it.live("still refreshes a failed summary atom when detail succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let summaryAttempts = 0;
        const ghRef: IssueRef = {
          projectId: PROJECT_ID,
          tracker: GITHUB,
          host: "github.com",
          scope: "acme/gh",
          key: "77",
        };
        const client = {
          [WS_METHODS.issuesSummary]: (input: IssueRef) =>
            Effect.gen(function* () {
              summaryAttempts += 1;
              if (summaryAttempts === 1) return yield* Effect.fail("transient failure");
              return makeSummary(input, "2026-10-01T00:00:00.000Z");
            }),
          [WS_METHODS.issuesDetail]: (input: IssueRef) =>
            Effect.sync(() => makeDetail(input, "2026-10-01T00:00:00.000Z")),
        } as unknown as WsRpcProtocolClient;

        const { issues, registry } = yield* makeHarness(client, {
          issues: true,
          issueSummaries: true,
        });
        const summaryAtom = issues.summary({ environmentId: ENV_ID, input: ghRef });
        const detailAtom = issues.detail({ environmentId: ENV_ID, input: ghRef });
        const unmountSummary = registry.mount(summaryAtom);
        const unmountDetail = registry.mount(detailAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountSummary();
            unmountDetail();
          }),
        );

        expect(yield* Effect.flip(readAtom(registry, summaryAtom))).toBe("transient failure");
        expect(summaryAttempts).toBe(1);

        expect((yield* readAtom(registry, detailAtom)).updatedAt).toBe("2026-10-01T00:00:00.000Z");
        expect((yield* readAtom(registry, summaryAtom))?.updatedAt).toBe(
          "2026-10-01T00:00:00.000Z",
        );
        expect(summaryAttempts).toBe(2);
      }),
    ),
  );
});
