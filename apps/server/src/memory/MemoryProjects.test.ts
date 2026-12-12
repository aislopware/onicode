import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { IsoDateTime, ProjectId, type RepositoryIdentity } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { layer as memoryProjectsLayer, MemoryProjects } from "./MemoryProjects.ts";
import { repoScope } from "./MemoryStore.ts";

const projectId = ProjectId.make("project-mem-1");

const identityFor = (canonicalKey: string, remoteUrl: string): RepositoryIdentity =>
  ({
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl,
    },
  }) as unknown as RepositoryIdentity;

const makeHarness = (options: {
  readonly workspaceRoot: string;
  readonly identity: RepositoryIdentity | null;
  readonly binding: RepoBindings.StoredRepoBinding | null;
  readonly profileSync?: {
    readonly profileId: string | null;
    readonly memberId: string | null;
    readonly onProfileIdentity?: () => void;
    readonly onStatus?: () => void;
  };
}) => {
  const projectRecord = {
    id: projectId,
    title: "App",
    workspaceRoot: options.workspaceRoot,
  };

  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    create: () => Effect.die("unused"),
    bootstrap: () => Effect.die("unused"),
    update: () => Effect.die("unused"),
    finishClone: () => Effect.die("unused"),
    delete: () => Effect.die("unused"),
    getById: (id) =>
      Effect.succeed(id === projectId ? Option.some(projectRecord as never) : Option.none()),
    getByWorkspaceRoot: () => Effect.succeedNone,
    workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
    snapshot: Effect.die("unused"),
    listPage: () => Effect.die("unused"),
    getShell: () => Effect.succeedNone,
    listShells: () => Effect.succeed([projectRecord as never]),
    topologyRevision: Effect.succeed(0),
  });

  const enrichmentLayer = Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
    peek: () => Effect.die("unused"),
    request: () => Effect.void,
    getAvailable: () => Effect.die("unused"),
    readRepositoryIdentity: () => Effect.succeed(options.identity),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.die("unused"),
  });

  const gitLayer = Layer.succeed(GitVcsDriver.GitVcsDriver, {
    execute: () => Effect.die("unused"),
  } as unknown as GitVcsDriver.GitVcsDriver["Service"]);

  const repoBindingsLayer = Layer.succeed(RepoBindings.RepoBindingRepository, {
    get: (id) =>
      Effect.succeed(
        id === projectId && options.binding !== null ? Option.some(options.binding) : Option.none(),
      ),
    list: () => Effect.succeed(options.binding !== null ? [options.binding] : []),
    bind: () => Effect.die("unused"),
    unlink: () => Effect.die("unused"),
    remove: () => Effect.void,
    listByRepoScopeKey: () => Effect.succeed([]),
  });

  const baseDeps = Layer.mergeAll(
    NodeServices.layer,
    projectLayer,
    enrichmentLayer,
    gitLayer,
    repoBindingsLayer,
  );

  const deps =
    options.profileSync === undefined
      ? baseDeps
      : Layer.merge(
          baseDeps,
          Layer.succeed(ProfileSyncService.ProfileSyncService, {
            profileIdentity: () =>
              Effect.sync(() => {
                options.profileSync!.onProfileIdentity?.();
                return {
                  profileId: options.profileSync!.profileId,
                  memberId: options.profileSync!.memberId,
                };
              }),
            status: () =>
              Effect.sync(() => {
                options.profileSync!.onStatus?.();
                return {
                  profileId: options.profileSync!.profileId,
                  memberId: options.profileSync!.memberId,
                };
              }),
          } as unknown as ProfileSyncService.ProfileSyncService["Service"]),
        );

  return memoryProjectsLayer.pipe(Layer.provideMerge(deps));
};

describe("MemoryProjects", () => {
  it.effect(
    "reuses detectRemoteIdentityChange so credentialed remoteUrlAtBind does not falsely flag remoteChanged (P2-2)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "memory-projects-" });

        // Bound with a legacy scope key whose remoteUrlAtBind carried credentials (including `?` and `#`).
        // Reusing `detectRemoteIdentityChange` strips credentials before normalizing, so switching to
        // a clean HTTPS remote for the exact same repo must NOT trigger `remoteChanged`.
        const sameRepoLayer = makeHarness({
          workspaceRoot,
          identity: identityFor("github.com/acme/app", "https://github.com/acme/app.git"),
          binding: {
            projectId,
            repoScopeKey: "github.com/acme/legacy-alias",
            boundVia: "clone",
            boundAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
            remoteUrlAtBind: "https://token:p?ss#word@github.com/acme/app.git",
          },
        });
        const sameScope = yield* Effect.gen(function* () {
          const projects = yield* MemoryProjects;
          return yield* projects.scopeOf(projectId);
        }).pipe(Effect.provide(sameRepoLayer));
        assert.isDefined(sameScope);
        assert.strictEqual(sameScope.reason, "bound");
        assert.strictEqual(sameScope.scope, repoScope("github.com/acme/legacy-alias"));
        assert.isUndefined(sameScope.remoteChanged);

        // A genuinely different remote repository MUST still flag `remoteChanged: true` while keeping
        // the sticky bound scope (never auto-rebinding).
        const changedRepoLayer = makeHarness({
          workspaceRoot,
          identity: identityFor("github.com/other/repo", "https://github.com/other/repo.git"),
          binding: {
            projectId,
            repoScopeKey: "github.com/acme/app",
            boundVia: "clone",
            boundAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
            remoteUrlAtBind: "https://token:p?ss#word@github.com/acme/app.git",
          },
        });
        const changedScope = yield* Effect.gen(function* () {
          const projects = yield* MemoryProjects;
          return yield* projects.scopeOf(projectId);
        }).pipe(Effect.provide(changedRepoLayer));
        assert.isDefined(changedScope);
        assert.strictEqual(changedScope.reason, "bound");
        assert.strictEqual(changedScope.scope, repoScope("github.com/acme/app"));
        assert.isTrue(changedScope.remoteChanged);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses profileSync.profileIdentity() instead of status() to detect Sync Profile membership (P1-4)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "memory-projects-" });

        let identityCalls = 0;
        let statusCalls = 0;
        const inProfileLayer = makeHarness({
          workspaceRoot,
          identity: identityFor("github.com/acme/app", "https://github.com/acme/app.git"),
          binding: null,
          profileSync: {
            profileId: "profile-1",
            memberId: "member-1",
            onProfileIdentity: () => {
              identityCalls += 1;
            },
            onStatus: () => {
              statusCalls += 1;
            },
          },
        });
        const unboundScope = yield* Effect.gen(function* () {
          const projects = yield* MemoryProjects;
          return yield* projects.scopeOf(projectId);
        }).pipe(Effect.provide(inProfileLayer));
        assert.isDefined(unboundScope);
        assert.strictEqual(unboundScope.reason, "unbound");
        assert.strictEqual(identityCalls, 1);
        assert.strictEqual(statusCalls, 0);

        const noProfileLayer = makeHarness({
          workspaceRoot,
          identity: identityFor("github.com/acme/app", "https://github.com/acme/app.git"),
          binding: null,
          profileSync: {
            profileId: null,
            memberId: null,
            onProfileIdentity: () => {
              identityCalls += 1;
            },
            onStatus: () => {
              statusCalls += 1;
            },
          },
        });
        const standaloneScope = yield* Effect.gen(function* () {
          const projects = yield* MemoryProjects;
          return yield* projects.scopeOf(projectId);
        }).pipe(Effect.provide(noProfileLayer));
        assert.isDefined(standaloneScope);
        assert.strictEqual(standaloneScope.reason, "standalone");
        assert.strictEqual(standaloneScope.scope, repoScope("github.com/acme/app"));
        assert.strictEqual(identityCalls, 2);
        assert.strictEqual(statusCalls, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
