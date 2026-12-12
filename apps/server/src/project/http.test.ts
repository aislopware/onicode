import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  type Project,
  ProjectId,
  type RepositoryIdentity,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  generateMemberKeys,
  type MemberKeyPair,
  ProfileCrypto,
} from "../profileSync/ProfileCrypto.ts";
import { openProfileLedger, ProfileLedger } from "../profileSync/ProfileLedger.ts";
import {
  makeWithOptions as makeProfileSyncWithOptions,
  ProfileSyncService,
} from "../profileSync/ProfileSyncService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectHttp from "./http.ts";
import * as ProjectService from "./ProjectService.ts";

class ProjectsTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.projects) {}

const makeMemoryCrypto = () =>
  Effect.gen(function* () {
    const keysRef = yield* Ref.make<Option.Option<MemberKeyPair>>(Option.none());
    return ProfileCrypto.of({
      loadMemberKeys: () => Ref.get(keysRef),
      ensureMemberKeys: () =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(keysRef);
          if (Option.isSome(existing)) return existing.value;
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      rotateMemberKeys: () =>
        Effect.gen(function* () {
          const created = generateMemberKeys();
          yield* Ref.set(keysRef, Option.some(created));
          return created;
        }),
      deleteMemberKeys: () => Ref.set(keysRef, Option.none()),
    });
  });

describe("project http", () => {
  it.effect(
    "Neon R2 P2-a: POST /api/projects/mutate wires applyProjectMutationBindingHook on create, workspaceRoot update, and delete",
    () =>
      Effect.gen(function* () {
        const persistCtx = yield* Layer.build(
          RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        );
        const repoBindings = Context.get(persistCtx, RepoBindings.RepoBindingRepository);
        const ledger = yield* openProfileLedger(":memory:");
        const crypto = yield* makeMemoryCrypto();
        const policy = yield* ManagedPolicy.fromDocument("/test/managed-policy.json", undefined);

        const sync = yield* makeProfileSyncWithOptions({
          environmentId: EnvironmentId.make("env-project-http"),
          label: "HTTP Box",
          platform: { os: "darwin", arch: "arm64" },
          readRepositoryIdentity: (root) =>
            root === "/work/http-repo"
              ? Effect.succeed({
                  canonicalKey: "github.com/acme/http-repo",
                  locator: {
                    source: "git-remote",
                    remoteName: "origin",
                    remoteUrl: "https://github.com/acme/http-repo.git",
                  },
                } as unknown as RepositoryIdentity)
              : Effect.succeed(null),
          collectRepoBindingEvidence: () =>
            Effect.succeed({
              hasRealGit: true,
              configSafe: true,
              isWorktree: false,
              reciprocalWorktreeParentRoot: null,
              boundParentRepoKey: null,
              oidProofStatus: "passed" as const,
            }),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProfileLedger, ledger),
              Layer.succeed(ProfileCrypto, crypto),
              Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
              Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
            ),
          ),
        );
        yield* sync.createProfile({ profileName: "HTTP Fleet" });

        const storedProjects = new Map<ProjectId, Project>();
        const now = "2026-12-10T00:00:00.000Z";
        const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
          create: (input) =>
            Effect.sync(() => {
              const project: Project = {
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              };
              storedProjects.set(project.id, project);
              return project;
            }),
          bootstrap: () => Effect.die("unused"),
          update: (input) =>
            Effect.gen(function* () {
              const existing = storedProjects.get(input.projectId);
              if (existing === undefined) {
                return yield* new ProjectService.ProjectNotFoundError({
                  projectId: input.projectId,
                });
              }
              const updated: Project = {
                ...existing,
                ...(input.title !== undefined ? { title: input.title } : {}),
                ...(input.workspaceRoot !== undefined
                  ? { workspaceRoot: input.workspaceRoot }
                  : {}),
                updatedAt: now,
              };
              storedProjects.set(updated.id, updated);
              return updated;
            }),
          finishClone: () => Effect.die("unused"),
          delete: (input) =>
            Effect.gen(function* () {
              const existing = storedProjects.get(input.projectId);
              if (existing === undefined) {
                return yield* new ProjectService.ProjectNotFoundError({
                  projectId: input.projectId,
                });
              }
              storedProjects.delete(input.projectId);
              return { ...existing, deletedAt: now };
            }),
          getById: (projectId) =>
            Effect.sync(() => Option.fromUndefinedOr(storedProjects.get(projectId))),
          getByWorkspaceRoot: () => Effect.succeedNone,
          workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
          snapshot: Effect.sync(() => ({
            projects: Array.from(storedProjects.values()),
            updatedAt: now,
          })),
          listPage: () => Effect.die("unused"),
          getShell: () => Effect.succeedNone,
          listShells: () => Effect.succeed([]),
          topologyRevision: Effect.succeed(0),
        });

        const startupLayer = Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        });

        const cloneTrackerLayer = Layer.succeed(ProjectCloneTracker.ProjectCloneTracker, {
          start: () => Effect.die("unused"),
          cancel: () => Effect.succeed(false),
          retry: () => Effect.succeed(false),
          discard: () => Effect.void,
          get: () => Effect.succeed(null),
          stream: Stream.empty,
        });

        const authLayer = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("session-http-test"),
              subject: "test",
              scopes: new Set([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
            }),
          ),
        );

        const groupDeps = Layer.mergeAll(
          projectServiceLayer,
          startupLayer,
          cloneTrackerLayer,
          Layer.succeed(ProfileSyncService, sync),
          Layer.succeed(RepoBindings.RepoBindingRepository, repoBindings),
        );

        const routes = HttpApiBuilder.layer(ProjectsTestApi).pipe(
          Layer.provide(ProjectHttp.layer.pipe(Layer.provide(groupDeps))),
          Layer.provide(authLayer),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeServices.layer),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const postMutate = (body: unknown) =>
          Effect.promise(() =>
            handler(
              new Request("http://environment.test/api/projects/mutate", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            ),
          );

        const p1 = ProjectId.make("proj-http-bind");

        // 1. Create triggers repo binding evaluation (`user_add_folder` -> bound).
        const createRes = yield* postMutate({
          type: "project.create",
          commandId: "cmd-create-1",
          projectId: p1,
          title: "HTTP Repo",
          workspaceRoot: "/work/http-repo",
        });
        expect(createRes.status).toBe(200);
        const boundAfterCreate = yield* repoBindings.get(p1);
        expect(Option.map(boundAfterCreate, (b) => b.repoScopeKey)).toEqual(
          Option.some("github.com/acme/http-repo"),
        );

        // 2. Title-only update does NOT invalidate the existing binding.
        const titleRes = yield* postMutate({
          type: "project.update",
          commandId: "cmd-update-title",
          projectId: p1,
          title: "HTTP Repo Renamed",
        });
        expect(titleRes.status).toBe(200);
        expect(Option.isSome(yield* repoBindings.get(p1))).toBe(true);

        // 3. Updating workspaceRoot invalidates stale binding (`workspace_root_changed`).
        const moveRes = yield* postMutate({
          type: "project.update",
          commandId: "cmd-update-root",
          projectId: p1,
          workspaceRoot: "/work/http-moved",
        });
        expect(moveRes.status).toBe(200);
        expect(Option.isNone(yield* repoBindings.get(p1))).toBe(true);

        // 4. Re-bind, then delete via HTTP -> removes binding & repo attention.
        yield* sync.bindRepoProject({
          projectId: p1,
          repoScopeKey: "github.com/acme/http-repo",
          boundVia: "manual",
        });
        expect(Option.isSome(yield* repoBindings.get(p1))).toBe(true);

        const deleteRes = yield* postMutate({
          type: "project.delete",
          commandId: "cmd-delete-1",
          projectId: p1,
        });
        expect(deleteRes.status).toBe(200);
        expect(Option.isNone(yield* repoBindings.get(p1))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
