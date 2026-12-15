import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";
import {
  EventId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  type RepositoryIdentity,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@onicode/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@onicode/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@onicode/source-control-core/server/IssueTrackerHost";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import IssueTrackerBindingsMigration from "../persistence/Migrations/102_IssueTrackerBindings.ts";
import IssueTrackerAdditionalScopesMigration from "../persistence/Migrations/108_IssueTrackerAdditionalScopes.ts";
import IssueTrackerAccountsMigration from "../persistence/Migrations/113_IssueTrackerAccounts.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { normalizeGitRemoteUrl } from "@onicode/shared/git";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as OniProjectFileLoader from "../project/OniProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

/** A standalone tracker shaped like Linear: its own host, team keys for scopes, `ENG-1` keys. */
function fakeStandaloneTracker(
  overrides: Partial<IssueTrackerApi> = {},
): StandaloneIssueTrackerApi {
  return {
    ...fakeTracker({
      getViewer: () => Effect.succeed("usr_julius"),
      // As Linear does: the connected workspace, or a key it was renamed from.
      getIssue: (input) =>
        input.workspace === undefined ||
        ["acme", "acme-old"].includes(input.workspace.toLowerCase())
          ? Effect.succeed({
              ...issue(input.key),
              url: `https://linear.app/acme/issue/${input.key}/canonical-title`,
              displayKey: input.key,
              viewer: "usr_julius",
            })
          : Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "getIssue",
                reason: "not-found",
                detail: "This issue link names another Linear workspace than the connected one.",
              }),
            ),
      ...overrides,
    }),
    kind: LINEAR,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (url) => {
      const links = new Map([
        ["https://linear.app/acme/issue/ENG-1/old-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/issue-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/canonical-title", "acme"],
        ["https://linear.app/other-workspace/issue/ENG-1/old-title", "other-workspace"],
        ["https://linear.app/Acme/issue/ENG-1/old-title", "Acme"],
        ["https://linear.app/acme-old/issue/ENG-1/old-title", "acme-old"],
        ["https://linear.app/other-workspace/issue/ENG-1/canonical-title", "other-workspace"],
      ]);
      const workspace = links.get(url.href);
      return workspace === undefined
        ? null
        : { host: "linear.app", workspace, scope: "ENG", key: "ENG-1" };
    },
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

function project(input: {
  readonly id: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? "github.com";
  return {
    id: input.id as ProjectId,
    title: input.id,
    workspaceRoot: `/w/${input.id}`,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: normalizeGitRemoteUrl(`https://${host}/${input.repository}.git`),
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function issue(key: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerIssueDetail {
  return {
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/acme/web/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    body: "",
    viewer: "julius",
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

function fakeTracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: GITHUB,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    getViewer: () => Effect.succeed("julius"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: (input) => Effect.succeed(issue(input.key)),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    comment: () => Effect.void,
    update: () => Effect.void,
    setState: () => Effect.void,
    ...overrides,
  };
}

function projectServiceLayer(projects: ReadonlyArray<OrchestrationProjectShell>) {
  const seededIdentities = new Map<string, RepositoryIdentity | null>();
  for (const project of projects) {
    if (project.repositoryIdentity != null) {
      seededIdentities.set(project.workspaceRoot, project.repositoryIdentity);
    }
  }
  const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const database = SqlitePersistence.layerMemory;
  const workspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const identityResolver = Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: (cwd) => Effect.succeed(seededIdentities.get(cwd) ?? null),
    }),
  );
  const enrichmentLayer = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        identityResolver,
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workspacePaths,
              OniProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    ),
  );
  const projectDeps = Layer.mergeAll(
    ProjectStore.layer,
    enrichmentLayer,
    ServerConfig.layerTest("/w", { prefix: "oni-issue-service-" }),
    ServerSettings.layerTest(),
    workspacePaths,
  ).pipe(Layer.provideMerge(database), Layer.provideMerge(node));
  const seeded = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      for (const [index, project] of projects.entries()) {
        yield* store
          .apply({
            sequence: index + 1,
            eventId: EventId.make(`issue-fixture-project:${index + 1}`),
            aggregateKind: "project",
            aggregateId: project.id,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            occurredAt: project.createdAt,
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: project.scripts,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          })
          .pipe(Effect.orDie);
        if (project.repositoryIdentity != null) {
          yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
        }
      }
    }),
  );
  return RuntimeLayer.layerProjectService.pipe(Layer.provide(seeded), Layer.provide(projectDeps));
}

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  readonly unreadableBindings?: boolean;
  /** Accounts added beside each tracker's first. */
  readonly accounts?: ReadonlyArray<{
    readonly tracker: IssueTrackerKind;
    readonly accountId: IssueTrackerAccountId;
  }>;
}) {
  return Effect.gen(function* () {
    const bindingsLayer = Layer.effect(
      IssueTrackerBindings.IssueTrackerBindingsRepository,
      Effect.gen(function* () {
        if (!input.unreadableBindings) {
          yield* IssueTrackerBindingsMigration;
          yield* IssueTrackerAdditionalScopesMigration;
          yield* IssueTrackerAccountsMigration;
        }
        const repo = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        for (const account of input.accounts ?? []) {
          yield* repo.addAccount({
            tracker: account.tracker,
            accountId: account.accountId,
            createdAt: "2026-07-01T00:00:00Z",
          });
        }
        for (const [id, binding] of Object.entries(input.bindings ?? {})) {
          yield* repo.set({
            projectId: id as ProjectId,
            binding,
            updatedAt: "2026-07-01T00:00:00Z",
          });
        }
        return repo;
      }),
    ).pipe(
      Layer.provide(IssueTrackerBindings.layer),
      Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const serviceLayer = IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          bindingsLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers(input.trackers),
          ),
          projectServiceLayer(input.projects),
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of({
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
    const services = yield* Layer.build(serviceLayer);
    return Context.get(services, IssueService.IssueService);
  });
}

describe("IssueService", () => {
  it.effect("reads another repository on the same host but refuses to write to it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const own = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };
      const external = { ...own, scope: "other/backend", key: "7" };

      expect((yield* service.detail(own)).writable).toBe(true);
      // The external issue is served by the project's checkout and credentials, read-only.
      const detail = yield* service.detail(external);
      expect(detail).toMatchObject({ writable: false, scope: "other/backend", key: "7" });

      yield* service.comment({ ...own, body: "ok" });
      const refused = yield* service.comment({ ...external, body: "no" }).pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "IssueOperationError", reason: "read-only" },
      });
      expect(writes).toEqual(["acme/web#1"]);

      // A link's port picks the server: the project bound with it, not a default-port namesake.
      const ported = yield* makeService({
        projects: [
          project({ id: "plain", repository: "acme/web", provider: "forgejo", host: "gitea.test" }),
          project({
            id: "ported",
            repository: "acme/web",
            provider: "forgejo",
            host: "gitea.test:8443",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* ported.resolveUrl("https://gitea.test:8443/acme/web/issues/3")).toMatchObject({
        projectId: "ported",
        host: "gitea.test:8443",
        key: "3",
        writable: true,
      });
      expect(yield* ported.resolveUrl("https://gitea.test/acme/web/issues/3")).toMatchObject({
        projectId: "plain",
        host: "gitea.test",
      });

      // A GitHub Enterprise Server's hostname need not say "github"; its project vouches for it.
      const enterprise = yield* makeService({
        projects: [project({ id: "ghes", repository: "acme/web", host: "code.acme.test" })],
        trackers: [fakeTracker()],
      });
      expect(
        yield* enterprise.resolveUrl("https://code.acme.test/acme/web/issues/7"),
      ).toMatchObject({ projectId: "ghes", host: "code.acme.test", key: "7", writable: true });

      // The same holds for a self-hosted Forgejo.
      const forgejo = yield* makeService({
        projects: [
          project({
            id: "forge",
            repository: "acme/web",
            provider: "forgejo",
            host: "code.acme.test",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* forgejo.resolveUrl("https://code.acme.test/acme/web/issues/7")).toMatchObject({
        projectId: "forge",
        host: "code.acme.test",
        key: "7",
      });

      // A project's host whose tracker is not offered here, as TanStack Source with its flag off,
      // whether the host is public or vouched for by the project alone.
      const unoffered = yield* makeService({
        projects: [
          project({ id: "lab", repository: "acme/web", provider: "gitlab", host: "gitlab.com" }),
          project({ id: "own", repository: "acme/web", provider: "gitlab", host: "git.acme.test" }),
        ],
        trackers: [fakeTracker()],
      });
      for (const url of [
        "https://gitlab.com/acme/web/-/issues/3",
        "https://git.acme.test/acme/web/-/issues/3",
      ]) {
        expect(yield* Effect.flip(unoffered.resolveUrl(url))).toMatchObject({
          _tag: "IssueUnavailableError",
          reason: "tracker-unsupported",
          tracker: "gitlab",
        });
      }

      // A fork lists its upstream's issues and its own, counted once, and may write to both.
      const fork = project({ id: "fork", repository: "acme/web" });
      const forked = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: "github.com/me/web" },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.succeed({ items: [issue(input.scope)], nextCursor: null }),
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const listed = yield* forked.list({ state: "open" });
      expect(listed.entries.map((entry) => entry.scope).sort()).toEqual(["acme/web", "me/web"]);
      expect(listed.trackers).toEqual([expect.objectContaining({ projectCount: 1 })]);
      yield* forked.comment({
        ...own,
        projectId: "fork" as ProjectId,
        scope: "me/web",
        body: "ok",
      });
      expect(writes).toEqual(["acme/web#1", "me/web#1"]);

      // Another host is not reachable through this project's credentials at all.
      const elsewhere = yield* Effect.flip(service.detail({ ...own, host: "ghe.example.test" }));
      expect(elsewhere).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads a summary without the conversation, trimming a tracker that has no summary",
    () =>
      Effect.gen(function* () {
        const reads: string[] = [];
        const conversation = {
          ...issue("4"),
          body: "A long body",
          comments: [
            { id: "c1", author: null, body: "hi", createdAt: issue("4").createdAt, url: null },
          ],
        };
        const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "4" };
        const expected = {
          tracker: "github",
          host: "github.com",
          scope: "acme/web",
          key: "4",
          displayKey: "#4",
          title: "Issue 4",
          commentCount: 0,
        };
        const projects = [project({ id: "web", repository: "acme/web" })];

        const withSummary = yield* makeService({
          projects,
          trackers: [
            fakeTracker({
              getIssue: () => Effect.sync(() => (reads.push("detail"), conversation)),
              getIssueSummary: () => Effect.sync(() => (reads.push("summary"), conversation)),
            }),
          ],
        });
        const summary = yield* withSummary.summary(ref);
        expect(summary).toMatchObject(expected);
        expect(reads).toEqual(["summary"]);

        const withoutSummary = yield* makeService({
          projects,
          trackers: [fakeTracker({ getIssue: () => Effect.succeed(conversation) })],
        });
        const trimmed = yield* withoutSummary.summary(ref);
        expect(trimmed).toMatchObject(expected);
        expect(Object.keys(summary).sort()).toEqual(Object.keys(trimmed).sort());
        expect(trimmed).not.toHaveProperty("body");
        expect(trimmed).not.toHaveProperty("comments");
      }),
  );

  it.effect("names the host when no project is on a GitHub issue URL's host", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "folder" })],
        trackers: [fakeTracker()],
      });
      const failure = yield* Effect.flip(
        service.resolveUrl("https://github.com/acme/web/issues/1", "folder" as ProjectId),
      );
      expect(failure).toMatchObject({
        _tag: "IssueOperationError",
        operation: "resolveUrl",
        detail: expect.stringContaining("github.com"),
      });
    }),
  );

  it.effect("reads an unowned repository's issue URL through a same-host project, read-only", () =>
    Effect.gen(function* () {
      // `web` tracks acme/web; `group` is a plain folder with no repository identity of its own.
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "group" })],
        trackers: [fakeTracker()],
      });
      const resolved = yield* service.resolveUrl(
        "https://github.com/acme/api/issues/5",
        "group" as ProjectId,
      );
      // `web` only lends its tracker; the MCP link tool refuses to store the link under it.
      expect(resolved).toMatchObject({ projectId: "web", scope: "acme/api", writable: false });
      expect(yield* service.detail(resolved)).toMatchObject({ key: "5", writable: false });
    }).pipe(Effect.scoped),
  );

  it.effect("shares one tracker read of an issue until a write or an explicit refresh", () =>
    Effect.gen(function* () {
      let reads = 0;
      let summaryReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "worktree", repository: "acme/web" }),
        ],
        trackers: [
          fakeTracker({
            getIssue: (input) => Effect.sync(() => (reads++, issue(input.key))),
            getIssueSummary: (input) => Effect.sync(() => (summaryReads++, issue(input.key))),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      // Every client and project polling one issue costs the tracker one read.
      yield* Effect.all(
        [
          service.detail(ref),
          service.detail(ref),
          service.detail({ ...ref, projectId: "worktree" as ProjectId }),
        ],
        { concurrency: "unbounded" },
      );
      expect((yield* service.detail(ref)).projectId).toBe("web");
      expect(reads).toBe(1);
      yield* service.detail({ ...ref, key: "43" });
      expect(reads).toBe(2);
      // Another workspace's issue with the same key is another issue.
      yield* service.detail({ ...ref, workspace: "other" });
      expect(reads).toBe(3);
      // Linked rows poll the summary, which shares its reads the same way.
      yield* Effect.all([service.summary(ref), service.summary(ref)], {
        concurrency: "unbounded",
      });
      expect(summaryReads).toBe(1);

      yield* service.comment({ ...ref, body: "Repro attached." });
      yield* service.detail(ref);
      yield* service.summary(ref);
      expect(reads).toBe(4);
      expect(summaryReads).toBe(2);

      // An explicit refresh sees what changed on the tracker itself.
      yield* service.detail({ ...ref, refresh: true });
      yield* service.detail(ref);
      yield* service.summary(ref);
      expect(reads).toBe(5);
      expect(summaryReads).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("deduplicates and pages repositories despite partial failures", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      let failContinuation = true;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "Acme/Web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
          project({ id: "docs", repository: "acme/docs" }),
          project({
            id: "gitlab",
            repository: "acme/gl",
            provider: "gitlab",
            host: "gitlab.com",
          }),
          project({ id: "plain" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.gen(function* () {
                listed.push(input.scope);
                if (input.scope === "acme/api")
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    // A tracker may fail without a detail; the wire error still needs one.
                    detail: " ",
                  });
                if (input.scope === "acme/docs")
                  return { items: [issue("3", "2026-07-04T00:00:00Z")], nextCursor: null };
                if (input.cursor === "next" && failContinuation) {
                  failContinuation = false;
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    detail: "try again",
                  });
                }
                if (input.cursor === "next")
                  return { items: [issue("4", "2026-07-01T00:00:00Z")], nextCursor: null };
                return {
                  items: [issue("1"), issue("2", "2026-07-05T00:00:00Z")],
                  nextCursor: "next",
                };
              }),
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      expect(listed.sort()).toEqual(["Acme/Web", "acme/api", "acme/docs"]);
      expect(result.entries.map((entry) => [entry.projectId, entry.key])).toEqual([
        ["web", "2"],
        ["docs", "3"],
        ["web", "1"],
      ]);
      expect(
        result.entries.filter((entry) => entry.projectId === "web").map((entry) => entry.scope),
      ).toEqual(["Acme/Web", "Acme/Web"]);
      expect(result.nextCursors).toEqual({ "github.com acme/web": "next" });
      expect(result.errors).toEqual([
        { projectId: "api", projectTitle: "api", message: "The issue tracker request failed." },
      ]);
      expect(result.viewers).toEqual({});
      expect(result.trackers).toEqual([
        expect.objectContaining({ host: "github.com", projectCount: 4, configured: true }),
        expect.objectContaining({
          host: "gitlab.com",
          tracker: "gitlab",
          projectCount: 1,
          configured: false,
          capabilities: null,
        }),
      ]);

      // Narrowing to one host still names every tracker, so the client can switch between them.
      // Narrowing by involvement reads the account it compares against.
      const narrowed = yield* service.list({
        state: "open",
        host: "github.com",
        involvement: "assigned",
      });
      expect(narrowed.viewers).toEqual({ "github.com": "julius" });
      expect(narrowed.entries.every((entry) => entry.host === "github.com")).toBe(true);
      expect(narrowed.trackers.map((tracker) => tracker.host)).toEqual([
        "github.com",
        "gitlab.com",
      ]);

      // A continuation only reads the scopes it names.
      listed.length = 0;
      const failed = yield* service.list({
        state: "open",
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["Acme/Web"]);
      expect(failed.nextCursors).toEqual(result.nextCursors);
      expect(failed.errors).toEqual([
        { projectId: "web", projectTitle: "web", message: "try again" },
      ]);
      const next = yield* service.list({ state: "open", cursors: failed.nextCursors });
      expect(next.entries.map((entry) => [entry.projectId, entry.key])).toEqual([["web", "4"]]);
      expect(next.nextCursors).toEqual({});
      expect(next.errors).toEqual([]);

      // The cursor belongs to the scope, not to the project whose spelling first read it.
      listed.length = 0;
      const through = yield* service.list({
        state: "open",
        projectId: "web-worktree" as ProjectId,
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["acme/web"]);
      expect(through.entries.map((entry) => entry.key)).toEqual(["4"]);
    }).pipe(Effect.scoped),
  );
});

describe("IssueService with a standalone tracker", () => {
  it.effect("reads each project's team as the account it is bound with", () =>
    Effect.gen(function* () {
      const asWhom = Effect.map(IssueTrackerAccount, (account) => account ?? "first");
      const fail = (reason: IssueTrackerError["reason"], retryAt?: number) =>
        new IssueTrackerError({
          tracker: LINEAR,
          operation: "read",
          reason,
          detail: reason,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      const twoAccounts = (overrides: Partial<IssueTrackerApi>) =>
        makeService({
          projects: [project({ id: "work" }), project({ id: "home" })],
          trackers: [fakeStandaloneTracker(overrides)],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
        });
      // As Linear does, each account refuses an issue outside its own workspace.
      const inOwnWorkspace = (workspace: string | undefined) =>
        Effect.flatMap(asWhom, (account) => {
          const own = account === "first" ? "acme" : "other-workspace";
          return workspace !== undefined && workspace.toLowerCase() !== own
            ? Effect.fail(fail("not-found"))
            : Effect.succeed({ account, workspace: own });
        });
      const readInOwnWorkspace: IssueTrackerApi["getIssue"] = (input) =>
        Effect.map(inOwnWorkspace(input.workspace), ({ account, workspace }) => ({
          ...issue(input.key),
          title: account,
          url: `https://linear.app/${workspace}/issue/${input.key}/canonical-title`,
        }));
      const calls: string[] = [];
      const service = yield* twoAccounts({
        getViewer: () => Effect.map(asWhom, (account) => `viewer-${account}`),
        listIssues: (input) =>
          Effect.map(asWhom, (account) => {
            calls.push(`${account} ${input.cursor ?? ""}`);
            return { items: [issue("ENG-1")], nextCursor: `${account}-next` };
          }),
        getIssue: readInOwnWorkspace,
      });

      // The same team key on two accounts is two scopes, each with its own cursor and viewer.
      const listed = yield* service.list({ state: "open", involvement: "assigned" });
      expect(calls.sort()).toEqual(["first ", "second "]);
      expect(listed).toMatchObject({
        viewers: { "linear.app": "viewer-first", "linear.app second": "viewer-second" },
        nextCursors: { "linear.app eng": "first-next", "linear.app second/eng": "second-next" },
      });
      calls.length = 0;
      yield* service.list({ state: "open", cursors: { "linear.app second/eng": "second-next" } });
      expect(calls).toEqual(["second second-next"]);
      const ref = { tracker: LINEAR, scope: "ENG", key: "ENG-1", projectId: "home" as ProjectId };
      expect(yield* service.detail(ref)).toMatchObject({ title: "second" });

      // A link resolves through the account whose workspace it names, whichever is preferred.
      expect(
        yield* service.resolveUrl(
          "https://linear.app/other-workspace/issue/ENG-1/old-title",
          "work" as ProjectId,
        ),
      ).toMatchObject({ projectId: "home", issue: { title: "second" } });

      // Unbound, a link reads and writes as whichever connected account reaches its workspace.
      const commentedAs: string[] = [];
      const unbound = yield* makeService({
        projects: [project({ id: "notes" })],
        trackers: [
          fakeStandaloneTracker({
            getIssue: readInOwnWorkspace,
            comment: (input) =>
              Effect.map(inOwnWorkspace(input.workspace), ({ account }) => {
                commentedAs.push(account);
              }),
            listCandidates: (input) =>
              Effect.map(inOwnWorkspace(input.workspace), ({ account }) => ({
                labels: [{ name: account, color: null, description: null }],
                assignees: [],
                truncated: false,
              })),
          }),
        ],
        accounts: [{ tracker: LINEAR, accountId: IssueTrackerAccountId.make("second") }],
      });
      const unboundLink = yield* unbound.resolveUrl(
        "https://linear.app/other-workspace/issue/ENG-1/old-title",
        "notes" as ProjectId,
      );
      expect(unboundLink).toMatchObject({
        projectId: "notes",
        writable: true,
        workspace: "other-workspace",
        issue: { title: "second" },
      });
      yield* unbound.comment({ ...unboundLink, body: "Follow-up" });
      expect(commentedAs).toEqual(["second"]);
      // Its pickers read the same account's team, not the first account's team of the same key.
      expect(yield* unbound.candidates(unboundLink)).toMatchObject({
        labels: [{ name: "second" }],
      });

      // A refusal on the exact team's account is why the link failed; a miss tries only the rest.
      const reads: string[] = [];
      const exactTeam = (failure: (account: string) => IssueTrackerError | null) =>
        makeService({
          projects: [project({ id: "notes" }), project({ id: "home" })],
          trackers: [
            fakeStandaloneTracker({
              getIssue: (input) =>
                Effect.flatMap(asWhom, (account) => {
                  reads.push(account);
                  const refused = failure(account);
                  return refused === null ? readInOwnWorkspace(input) : Effect.fail(refused);
                }),
            }),
          ],
          bindings: {
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
          accounts: [{ tracker: LINEAR, accountId: IssueTrackerAccountId.make("second") }],
        });
      const otherLink = "https://linear.app/other-workspace/issue/ENG-1/old-title";
      const rateLimited = yield* exactTeam((account) =>
        account === "second" ? fail("rate-limited", 60) : null,
      );
      expect(
        yield* Effect.flip(rateLimited.resolveUrl(otherLink, "notes" as ProjectId)),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });
      expect(reads).toEqual(["second"]);
      reads.length = 0;
      const missing = yield* exactTeam(() => fail("not-found"));
      const missed = yield* Effect.flip(missing.resolveUrl(otherLink, "notes" as ProjectId));
      expect(missed).toMatchObject({ reason: "not-found" });
      expect(reads).toEqual(["second", "first"]);
      // A signed-out account does not hide that a connected one lacks the issue.
      const signedOut = yield* exactTeam((account) =>
        fail(account === "first" ? "unauthenticated" : "not-found"),
      );
      expect(
        yield* Effect.flip(signedOut.resolveUrl(otherLink, "notes" as ProjectId)),
      ).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      // With every account tried, why they failed stands: a reconnect prompt, or a rate limit.
      const bothTeams = (failure: (account: string) => IssueTrackerError) =>
        makeService({
          projects: [project({ id: "notes" }), project({ id: "work" }), project({ id: "home" })],
          trackers: [
            fakeStandaloneTracker({
              getIssue: () => Effect.flatMap(asWhom, (account) => Effect.fail(failure(account))),
            }),
          ],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
          accounts: [{ tracker: LINEAR, accountId: IssueTrackerAccountId.make("second") }],
        });
      const allSignedOut = yield* bothTeams(() => fail("unauthenticated"));
      expect(
        yield* Effect.flip(allSignedOut.resolveUrl(otherLink, "notes" as ProjectId)),
      ).toMatchObject({ _tag: "IssueUnavailableError", reason: "unauthenticated" });
      const limitedAfterSignOut = yield* bothTeams((account) =>
        account === "first" ? fail("unauthenticated") : fail("rate-limited", 60),
      );
      expect(
        yield* Effect.flip(limitedAfterSignOut.resolveUrl(otherLink, "notes" as ProjectId)),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // One refused key leaves the group usable, even on a continuation that skips the other.
      const refusing = (refused: ReadonlyArray<string>) =>
        twoAccounts({
          listIssues: () =>
            Effect.flatMap(asWhom, (account) =>
              refused.includes(account)
                ? Effect.fail(fail("unauthenticated"))
                : Effect.succeed({ items: [], nextCursor: null }),
            ),
        });
      const partly = yield* (yield* refusing(["second"])).list({ state: "open" });
      expect(partly).toMatchObject({
        trackers: [{ configured: true }],
        errors: [{ projectId: "home" }],
      });
      const continued = yield* (yield* refusing(["second"])).list({
        state: "open",
        cursors: { "linear.app second/eng": "second-next" },
      });
      expect(continued.trackers).toMatchObject([{ configured: true }]);
      const none = yield* (yield* refusing(["first", "second"])).list({ state: "open" });
      expect(none.trackers).toMatchObject([{ configured: false }]);

      // The preferred account missing the key does not hide why the link's own account failed.
      const limited = yield* twoAccounts({
        getIssue: () =>
          Effect.flatMap(asWhom, (account) =>
            Effect.fail(account === "first" ? fail("not-found") : fail("rate-limited", 60)),
          ),
      });
      expect(
        yield* Effect.flip(
          limited.resolveUrl(
            "https://linear.app/other-workspace/issue/ENG-1/old-title",
            "work" as ProjectId,
          ),
        ),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // Two users of one workspace: the account bound to the link's exact team serves it.
      const sameWorkspace = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [fakeStandaloneTracker()],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: { tracker: LINEAR, accountId: IssueTrackerAccountId.make("second"), scope: "ENG" },
        },
      });
      expect(
        yield* sameWorkspace.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/old-title",
          "ops" as ProjectId,
        ),
      ).toMatchObject({ projectId: "eng", writable: true });
    }).pipe(Effect.scoped),
  );

  it.effect("lists a bound project's standalone scopes beside its git host and serves them", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const record = (tracker: IssueTrackerKind): Partial<IssueTrackerApi> => ({
        listIssues: (input) =>
          Effect.sync(() => {
            listed.push(`${tracker} ${input.host} ${input.scope}`);
            return {
              items: [issue(tracker === LINEAR ? `${input.scope}-1` : "1")],
              nextCursor: null,
            };
          }),
      });
      const projects = [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })];
      const trackers = [fakeTracker(record(GITHUB)), fakeStandaloneTracker(record(LINEAR))];
      const bound = yield* makeService({
        projects: [...projects, project({ id: "api", repository: "acme/api" })],
        trackers,
        bindings: {
          ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
        },
      });

      const result = yield* bound.list({ state: "open" });
      expect(listed.sort()).toEqual([
        "github github.com acme/api",
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(result.entries.map((entry) => [entry.tracker, entry.scope, entry.key]).sort()).toEqual(
        [
          ["github", "acme/api", "1"],
          ["github", "acme/web", "1"],
          ["linear", "ENG", "ENG-1"],
          ["linear", "OPS", "OPS-1"],
        ],
      );
      expect(
        result.trackers
          .map((tracker) => [tracker.tracker, tracker.host, tracker.projectCount])
          .sort(),
      ).toEqual([
        ["github", "github.com", 2],
        ["linear", "linear.app", 1],
      ]);
      expect(result.scopes).toContainEqual({
        projectId: "web",
        tracker: "linear",
        host: "linear.app",
        scope: "ENG",
      });
      // Narrowed to one project, both of its trackers are still read.
      listed.length = 0;
      const selected = yield* bound.list({ state: "open", projectId: "web" as ProjectId });
      expect(listed.sort()).toEqual([
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(selected.entries.map((entry) => [entry.projectId, entry.scope]).sort()).toEqual([
        ["web", "ENG"],
        ["web", "OPS"],
        ["web", "acme/web"],
      ]);
      listed.length = 0;
      yield* bound.list({ state: "open", excludeProjectIds: ["web" as ProjectId] });
      expect(listed).toEqual(["github github.com acme/api"]);
      // A reference picks the project's tracker by kind; both are the project's own, so writable.
      const linearRef = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };
      expect(yield* bound.detail(linearRef)).toMatchObject({ host: "linear.app", writable: true });
      expect(yield* bound.detail({ ...linearRef, scope: "OPS", key: "OPS-1" })).toMatchObject({
        writable: true,
      });
      expect(yield* bound.detail({ ...linearRef, scope: "QA", key: "QA-1" })).toMatchObject({
        writable: false,
      });
      expect((yield* bound.projectScope("web" as ProjectId)).scope).toBe("ENG");
      expect((yield* bound.projectScope("web" as ProjectId, { key: "ops-12" })).scope).toBe("OPS");
      expect(
        (yield* bound.projectScope("web" as ProjectId, { key: "OPS-12", scope: "ENG" })).scope,
      ).toBe("OPS");
      expect(
        (yield* bound.projectScope("web" as ProjectId, { key: "OPS-12", scope: "acme/web" })).scope,
      ).toBe("acme/web");
      expect((yield* bound.projectScope("web" as ProjectId, { scope: "linear:ops" })).scope).toBe(
        "OPS",
      );
      // The tracker prefix narrows the match, so another tracker's scope is not found.
      expect(
        yield* bound.projectScope("web" as ProjectId, { scope: "github:OPS" }).pipe(Effect.flip),
      ).toMatchObject({ reason: "not-found" });
      expect(yield* bound.projectScope("web" as ProjectId, { scope: "ACME/Web" })).toMatchObject({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      expect(
        yield* bound.detail({
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "1",
        }),
      ).toMatchObject({ host: "github.com", writable: true });

      const resolved = yield* bound
        .resolveUrl("https://linear.app/acme/issue/ENG-1/issue-title", "web" as ProjectId)
        .pipe(Effect.result);
      expect(resolved).toMatchObject({
        _tag: "Success",
        success: {
          projectId: "web",
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          writable: true,
        },
      });

      // Unbound, the standalone scope leaves the listing, but the environment's credential still
      // serves references, from a project with no repository (No project) too.
      listed.length = 0;
      const unbound = yield* makeService({ projects, trackers });
      const after = yield* unbound.list({ state: "open" });
      expect(listed).toEqual(["github github.com acme/web"]);
      expect(after.trackers.map((tracker) => tracker.tracker)).toEqual(["github"]);
      const noProjectRef = { ...linearRef, projectId: "notes" as ProjectId };
      expect(yield* unbound.detail(noProjectRef)).toMatchObject({
        projectId: "notes",
        host: "linear.app",
        writable: true,
      });
      expect(
        yield* Effect.flip(unbound.resolveUrl("https://linear.app/acme/issue/ENG-1/issue-title")),
      ).toMatchObject({
        _tag: "IssueOperationError",
        detail: expect.stringContaining("Connect a Linear account in Settings and bind a project"),
      });
      yield* unbound.comment({ ...noProjectRef, body: "Follow-up" });
      yield* unbound.setState({ ...noProjectRef, state: "Done" });
      expect(
        yield* unbound.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/issue-title",
          "notes" as ProjectId,
        ),
      ).toMatchObject({ projectId: "notes", host: "linear.app", key: "ENG-1", writable: true });
      expect(
        yield* Effect.flip(unbound.detail({ ...noProjectRef, host: "linear.example" })),
      ).toMatchObject({ _tag: "IssueUnavailableError", reason: "tracker-unsupported" });
      // Another project's team does not make a No project link read-only through that project.
      const boundElsewhere = yield* makeService({
        projects,
        trackers,
        bindings: { ["web" as ProjectId]: { tracker: LINEAR, scope: "OPS" } },
      });
      const elsewhereLink = yield* boundElsewhere.resolveUrl(
        "https://linear.app/acme/issue/ENG-1/issue-title",
        "notes" as ProjectId,
      );
      expect(elsewhereLink).toMatchObject({ projectId: "notes", scope: "ENG", writable: true });
      yield* boundElsewhere.comment({ ...elsewhereLink, body: "Follow-up" });

      // A project with no remote at all can still be bound, and then has only the standalone one.
      const standaloneOnly = yield* makeService({
        projects,
        trackers,
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "OPS" } },
      });
      const notes = yield* standaloneOnly.list({ state: "open", projectId: "notes" as ProjectId });
      expect(notes.entries.map((entry) => [entry.projectId, entry.scope])).toEqual([
        ["notes", "OPS"],
      ]);

      // Bindings that cannot be read fail the listing; they are not taken for "none bound".
      const unreadable = yield* makeService({
        projects,
        trackers,
        unreadableBindings: true,
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("batches tracker summaries when supported and rejects unsupported trackers", () =>
    Effect.gen(function* () {
      const GITLAB = IssueTrackerKind.make("gitlab");
      const calls: Array<ReadonlyArray<string>> = [];
      const service = yield* makeService({
        projects: [
          project({ id: "gl", repository: "acme/gl", provider: "gitlab", host: "gitlab.com" }),
          project({ id: "gh", repository: "acme/gh" }),
        ],
        trackers: [
          fakeTracker({
            kind: GITLAB,
            getIssueSummaries: (input) =>
              Effect.sync(() => {
                calls.push(input.keys);
                return input.keys.map((key) => issue(key));
              }),
          }),
          fakeTracker({ kind: GITHUB }),
        ],
      });

      const batch = yield* service.summaries({
        projectId: "gl" as ProjectId,
        tracker: GITLAB,
        host: "gitlab.com",
        scope: "acme/gl",
        keys: ["10", "11"],
      });
      expect(calls).toEqual([["10", "11"]]);
      expect(batch.map((item) => [item.tracker, item.host, item.scope, item.key])).toEqual([
        [GITLAB, "gitlab.com", "acme/gl", "10"],
        [GITLAB, "gitlab.com", "acme/gl", "11"],
      ]);

      const unsupported = yield* Effect.flip(
        service.summaries({
          projectId: "gh" as ProjectId,
          tracker: GITHUB,
          host: "github.com",
          scope: "acme/gh",
          keys: ["1"],
        }),
      );
      expect(unsupported).toMatchObject({
        _tag: "IssueOperationError",
        operation: "summaries",
      });
    }),
  );

  it.effect("invalidates a cached summary when a fresh detail read misses the detail cache", () =>
    Effect.gen(function* () {
      let version = 1;
      let summaryReads = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssueSummary: (input) =>
              Effect.sync(() => {
                summaryReads += 1;
                return {
                  ...issue(input.key),
                  updatedAt: `2026-04-0${version}T00:00:00.000Z`,
                };
              }),
            getIssue: (input) =>
              Effect.sync(() => ({
                ...issue(input.key),
                updatedAt: `2026-04-0${version}T00:00:00.000Z`,
              })),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      // Sidebar warms summaryCache at version 1; then the issue updates externally before detail opens.
      expect((yield* service.summary(ref)).updatedAt).toBe("2026-04-01T00:00:00.000Z");
      version = 2;
      expect((yield* service.detail(ref)).updatedAt).toBe("2026-04-02T00:00:00.000Z");
      // Follow-up summary refresh triggered by detail.onAnswer must not read stale version 1 back.
      expect((yield* service.summary(ref)).updatedAt).toBe("2026-04-02T00:00:00.000Z");
      expect(summaryReads).toBe(2);
    }),
  );

  it.effect(
    "shares summaryCache across summaries and summary, coalesces concurrent misses, and guards against stale writes during invalidation",
    () =>
      Effect.gen(function* () {
        const GITLAB = IssueTrackerKind.make("gitlab");
        const batchCalls: Array<ReadonlyArray<string>> = [];
        let singleCalls = 0;
        let version = 1;
        let failNextBatch = false;
        const omittedKeys = new Set<string>(["99"]);
        const gates: Array<{
          readonly entered: Deferred.Deferred<void>;
          readonly release?: Deferred.Deferred<void>;
        }> = [];

        const service = yield* makeService({
          projects: [
            project({ id: "gl", repository: "acme/gl", provider: "gitlab", host: "gitlab.com" }),
          ],
          trackers: [
            fakeTracker({
              kind: GITLAB,
              getIssueSummary: (input) =>
                Effect.sync(() => {
                  singleCalls += 1;
                  return {
                    ...issue(input.key),
                    updatedAt: `2026-04-0${version}T00:00:00.000Z`,
                  };
                }),
              getIssueSummaries: (input) =>
                Effect.gen(function* () {
                  batchCalls.push([...input.keys]);
                  const capturedVersion = version;
                  const shouldFail = failNextBatch;
                  failNextBatch = false;
                  const nextGate = gates.shift();
                  if (nextGate !== undefined) {
                    yield* Deferred.succeed(nextGate.entered, undefined);
                    if (nextGate.release !== undefined) yield* Deferred.await(nextGate.release);
                  }
                  if (shouldFail) {
                    return yield* new IssueTrackerError({
                      tracker: GITLAB,
                      operation: "getIssueSummaries",
                      reason: "rate-limited",
                      detail: "GitLab rate limited",
                    });
                  }
                  return input.keys
                    .filter((key) => !omittedKeys.has(key))
                    .map((key) => ({
                      ...issue(key),
                      updatedAt: `2026-04-0${capturedVersion}T00:00:00.000Z`,
                    }));
                }),
              getIssue: (input) =>
                Effect.sync(() => ({
                  ...issue(input.key),
                  updatedAt: `2026-04-0${version}T00:00:00.000Z`,
                })),
            }),
          ],
        });

        const base = {
          projectId: "gl" as ProjectId,
          tracker: GITLAB,
          host: "gitlab.com",
          scope: "acme/gl",
        };

        // Warm key "10" via single summary, then batch ["10", "11"]: only miss "11" is fetched.
        expect((yield* service.summary({ ...base, key: "10" })).key).toBe("10");
        const firstBatch = yield* service.summaries({ ...base, keys: ["10", "11"] });
        expect(firstBatch.map((item) => item.key)).toEqual(["10", "11"]);
        expect(batchCalls).toEqual([["11"]]);

        // Key "11" populated by summaries is now served from summaryCache for both summary and summaries.
        expect((yield* service.summary({ ...base, key: "11" })).key).toBe("11");
        expect(singleCalls).toBe(1);
        const secondBatch = yield* service.summaries({ ...base, keys: ["10", "11"] });
        expect(secondBatch.map((item) => item.key)).toEqual(["10", "11"]);
        expect(batchCalls).toEqual([["11"]]);

        // Case-insensitive duplicates within one batch deduplicate without self-deadlocking.
        const deduped = yield* service.summaries({ ...base, keys: ["abc", "ABC"] });
        expect(deduped.map((item) => item.key)).toEqual(["abc"]);
        expect(batchCalls).toEqual([["11"], ["abc"]]);

        // Concurrent overlapping batches coalesce misses so key "12" is only fetched once.
        const overlapGate1 = yield* Deferred.make<void>();
        const overlapEntered1 = yield* Deferred.make<void>();
        const overlapEntered2 = yield* Deferred.make<void>();
        gates.push(
          { entered: overlapEntered1, release: overlapGate1 },
          { entered: overlapEntered2 },
        );
        const fiber1 = yield* Effect.forkChild(service.summaries({ ...base, keys: ["12", "13"] }));
        yield* Deferred.await(overlapEntered1);
        const fiber2 = yield* Effect.forkChild(service.summaries({ ...base, keys: ["12", "14"] }));
        yield* Deferred.await(overlapEntered2);
        expect(batchCalls).toEqual([["11"], ["abc"], ["12", "13"], ["14"]]);
        yield* Deferred.succeed(overlapGate1, undefined);
        expect((yield* Fiber.join(fiber1)).map((item) => item.key)).toEqual(["12", "13"]);
        expect((yield* Fiber.join(fiber2)).map((item) => item.key)).toEqual(["12", "14"]);

        // An invalidation while summaries is in flight prevents stale results from poisoning summaryCache.
        const staleGate = yield* Deferred.make<void>();
        const staleEntered = yield* Deferred.make<void>();
        gates.push({ entered: staleEntered, release: staleGate });
        const staleFiber = yield* Effect.forkChild(service.summaries({ ...base, keys: ["20"] }));
        yield* Deferred.await(staleEntered);
        version = 2;
        expect((yield* service.detail({ ...base, key: "20" })).updatedAt).toBe(
          "2026-04-02T00:00:00.000Z",
        );
        yield* Deferred.succeed(staleGate, undefined);
        expect((yield* Fiber.join(staleFiber))[0]?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
        // Next summaries read must miss cache and return fresh version 2 instead of stale version 1.
        const fresh = yield* service.summaries({ ...base, keys: ["20"] });
        expect(fresh[0]?.updatedAt).toBe("2026-04-02T00:00:00.000Z");

        // If the lead batch fiber is interrupted, a waiting fiber retries and still resolves its key.
        const interruptGate = yield* Deferred.make<void>();
        const interruptEntered = yield* Deferred.make<void>();
        const waiterEntered = yield* Deferred.make<void>();
        gates.push({ entered: interruptEntered, release: interruptGate });
        const leadFiber = yield* Effect.forkChild(service.summaries({ ...base, keys: ["30"] }));
        yield* Deferred.await(interruptEntered);
        gates.push({ entered: waiterEntered });
        const waiterFiber = yield* Effect.forkChild(
          service.summaries({ ...base, keys: ["30", "31"] }),
        );
        yield* Deferred.await(waiterEntered);
        yield* Fiber.interrupt(leadFiber);
        expect((yield* Fiber.join(waiterFiber)).map((item) => item.key)).toEqual(["30", "31"]);

        // A lead-fiber non-interrupt failure propagates to coalesced waiters and clears inFlightSummaries.
        const errorGate = yield* Deferred.make<void>();
        const errorEntered = yield* Deferred.make<void>();
        const errorWaiterEntered = yield* Deferred.make<void>();
        failNextBatch = true;
        gates.push({ entered: errorEntered, release: errorGate }, { entered: errorWaiterEntered });
        const failLead = yield* Effect.forkChild(service.summaries({ ...base, keys: ["40"] }));
        yield* Deferred.await(errorEntered);
        const failWaiter = yield* Effect.forkChild(
          service.summaries({ ...base, keys: ["40", "41"] }),
        );
        yield* Deferred.await(errorWaiterEntered);
        yield* Deferred.succeed(errorGate, undefined);
        const leadErr = yield* Effect.flip(Fiber.join(failLead));
        const waiterErr = yield* Effect.flip(Fiber.join(failWaiter));
        expect(leadErr).toMatchObject({ _tag: "IssueOperationError", reason: "rate-limited" });
        expect(waiterErr).toMatchObject({ _tag: "IssueOperationError", reason: "rate-limited" });
        // Retry after the error succeeds cleanly without hanging on stale inFlightSummaries.
        expect((yield* service.summaries({ ...base, keys: ["40"] })).map((i) => i.key)).toEqual([
          "40",
        ]);

        // Omitted keys (e.g. oversized GitLab issues) wake coalesced waiters cleanly.
        const omitGate = yield* Deferred.make<void>();
        const omitEntered = yield* Deferred.make<void>();
        const omitWaiterEntered = yield* Deferred.make<void>();
        gates.push({ entered: omitEntered, release: omitGate }, { entered: omitWaiterEntered });
        const omitLead = yield* Effect.forkChild(service.summaries({ ...base, keys: ["99"] }));
        yield* Deferred.await(omitEntered);
        const omitWaiter = yield* Effect.forkChild(
          service.summaries({ ...base, keys: ["99", "50"] }),
        );
        yield* Deferred.await(omitWaiterEntered);
        yield* Deferred.succeed(omitGate, undefined);
        expect(yield* Fiber.join(omitLead)).toEqual([]);
        expect((yield* Fiber.join(omitWaiter)).map((item) => item.key)).toEqual(["50"]);

        // An older in-flight batch must not overwrite a newer single-summary read in summaryCache.
        version = 1;
        const raceGate = yield* Deferred.make<void>();
        const raceEntered = yield* Deferred.make<void>();
        gates.push({ entered: raceEntered, release: raceGate });
        const slowBatch = yield* Effect.forkChild(service.summaries({ ...base, keys: ["60"] }));
        yield* Deferred.await(raceEntered);
        version = 2;
        expect((yield* service.summary({ ...base, key: "60" })).updatedAt).toBe(
          "2026-04-02T00:00:00.000Z",
        );
        yield* Deferred.succeed(raceGate, undefined);
        expect((yield* Fiber.join(slowBatch))[0]?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
        expect((yield* service.summary({ ...base, key: "60" })).updatedAt).toBe(
          "2026-04-02T00:00:00.000Z",
        );
        expect((yield* service.summaries({ ...base, keys: ["60"] }))[0]?.updatedAt).toBe(
          "2026-04-02T00:00:00.000Z",
        );

        // Even after the newer single-summary cache entry expires, activeSummaryReads marking
        // prevents the older in-flight batch from repopulating stale version 1 into summaryCache.
        version = 1;
        const expiredGate = yield* Deferred.make<void>();
        const expiredEntered = yield* Deferred.make<void>();
        gates.push({ entered: expiredEntered, release: expiredGate });
        const expiredBatch = yield* Effect.forkChild(service.summaries({ ...base, keys: ["61"] }));
        yield* Deferred.await(expiredEntered);
        version = 2;
        expect((yield* service.summary({ ...base, key: "61" })).updatedAt).toBe(
          "2026-04-02T00:00:00.000Z",
        );
        yield* TestClock.adjust("31 seconds");
        yield* Deferred.succeed(expiredGate, undefined);
        expect((yield* Fiber.join(expiredBatch))[0]?.updatedAt).toBe("2026-04-01T00:00:00.000Z");
        version = 3;
        expect((yield* service.summary({ ...base, key: "61" })).updatedAt).toBe(
          "2026-04-03T00:00:00.000Z",
        );

        // Even under MaxOpsBeforeYield = 1, a concurrent detail invalidation cannot land between
        // the batch's invalidation/Cache.has check and Cache.set to leave stale v1 cached.
        const raceKeys = Array.from({ length: 12 }, (_, idx) => `${70 + idx}`);
        version = 1;
        const yieldGate = yield* Deferred.make<void>();
        const yieldEntered = yield* Deferred.make<void>();
        gates.push({ entered: yieldEntered, release: yieldGate });
        const yieldBatch = yield* service
          .summaries({ ...base, keys: raceKeys })
          .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkChild);
        yield* Deferred.await(yieldEntered);
        version = 2;
        const detailFibers = yield* Effect.forEach(raceKeys, (key) =>
          service
            .detail({ ...base, key })
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkChild),
        );
        yield* Deferred.succeed(yieldGate, undefined);
        yield* Fiber.join(yieldBatch);
        yield* Effect.forEach(detailFibers, Fiber.join);
        version = 3;
        for (const key of raceKeys) {
          expect((yield* service.summary({ ...base, key })).updatedAt).toBe(
            "2026-04-03T00:00:00.000Z",
          );
        }
      }),
  );
});
