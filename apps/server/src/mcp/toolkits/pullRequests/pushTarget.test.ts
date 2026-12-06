import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationProjectShell,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as PullRequestPushTarget from "./pushTarget.ts";

const PROJECT_ID = ProjectId.make("project-push-target");
const THREAD_ID = ThreadId.make("thread-push-target");

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "oni-push-target-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/**
 * The stores, folders and Git only: no `GitManager`, `OrchestratorV2` or provider registry, as
 * provider drivers build it below hydration.
 */
const layerPushTarget = (input: {
  readonly workspaceRoot: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  readonly folders?: ReadonlyArray<{ readonly name: string; readonly isGitRepository: boolean }>;
}) => {
  const project: OrchestrationProjectShell = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: input.workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const thread = {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini" },
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode ?? "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      latestUserMessageAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
    }),
    ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
  };
  return PullRequestPushTarget.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) => Effect.succeed(threadId === THREAD_ID ? thread : null),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          getShell: (projectId) =>
            Effect.succeed(projectId === PROJECT_ID ? Option.some(project) : Option.none()),
        }),
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({
          forThread: () =>
            Effect.succeed({
              folders: (input.folders ?? []).map((folder) => ({
                ...folder,
                path: `${input.workspaceRoot}/${folder.name}`,
              })),
              extraRoots: [],
            }),
        }),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provide(layerGit),
  );
};

const git = Effect.fnUntraced(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver.execute({
    operation: "push-target-test",
    cwd,
    args: ["-c", "user.name=Push target", "-c", "user.email=push-target@example.test", ...args],
  });
});

/** A repository at `folder` with one commit on `main`. */
const repository = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(folder, { recursive: true });
  yield* git(folder, "init", "-b", "main");
  yield* git(folder, "commit", "--allow-empty", "-m", "initial");
});

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-push-target-" }),
  );
});

describe("PullRequestPushTarget.resolve", () => {
  it.effect("pushes a head checked out in a sibling worktree from that worktree", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* tempDir;
      const checkout = path.join(root, "repo");
      const sibling = path.join(root, "repo-tools");
      yield* repository(checkout);
      yield* git(checkout, "worktree", "add", "-b", "tools", sibling);

      const target = yield* PullRequestPushTarget.PullRequestPushTarget.pipe(
        Effect.provide(
          layerPushTarget({ workspaceRoot: checkout, runtimeMode: "auto-accept-edits" }),
        ),
      );
      expect(yield* target.resolve({ threadId: THREAD_ID, head: "tools" })).toEqual({
        cwd: sibling,
        branch: "tools",
        fullAccess: false,
      });
      expect(yield* target.resolve({ threadId: THREAD_ID })).toEqual({
        cwd: checkout,
        branch: "main",
        fullAccess: false,
      });
    }).pipe(Effect.scoped, Effect.provide(layerGit)),
  );

  it.effect("pushes from the one repository inside a project folder that is not one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* tempDir;
      yield* repository(path.join(root, "app"));
      yield* fileSystem.makeDirectory(path.join(root, "notes"));

      const target = yield* PullRequestPushTarget.PullRequestPushTarget.pipe(
        Effect.provide(
          layerPushTarget({
            workspaceRoot: root,
            runtimeMode: "full-access",
            folders: [
              { name: "app", isGitRepository: true },
              { name: "notes", isGitRepository: false },
            ],
          }),
        ),
      );
      expect(yield* target.resolve({ threadId: THREAD_ID })).toEqual({
        cwd: path.join(root, "app"),
        branch: "main",
        fullAccess: true,
      });
    }).pipe(Effect.scoped, Effect.provide(layerGit)),
  );

  it.effect("fails for a thread that is gone", () =>
    Effect.gen(function* () {
      const target = yield* PullRequestPushTarget.PullRequestPushTarget.pipe(
        Effect.provide(layerPushTarget({ workspaceRoot: "/nowhere", runtimeMode: "full-access" })),
      );
      const error = yield* target
        .resolve({ threadId: ThreadId.make("thread-gone") })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestForgeError" });
    }),
  );
});

describe("PullRequestPushTarget.runsHooksUnasked", () => {
  it.effect("only where the thread's own commands run unasked, as pull_request_create rules", () =>
    Effect.gen(function* () {
      const linked = { sessionId: "session-linked", label: "Linked agent" };
      const rows: ReadonlyArray<readonly [Parameters<typeof layerPushTarget>[0], boolean]> = [
        [{ workspaceRoot: "/w", runtimeMode: "full-access" }, true],
        [{ workspaceRoot: "/w", runtimeMode: "full-access", interactionMode: "plan" }, false],
        [{ workspaceRoot: "/w", runtimeMode: "full-access", linkOrigin: linked }, false],
        [
          {
            workspaceRoot: "/w",
            runtimeMode: "full-access",
            linkOrigin: { ...linked, access: "full-access" },
          },
          true,
        ],
        [{ workspaceRoot: "/w", runtimeMode: "auto-accept-edits" }, false],
      ];
      for (const [thread, expected] of rows) {
        const target = yield* PullRequestPushTarget.PullRequestPushTarget.pipe(
          Effect.provide(layerPushTarget(thread)),
        );
        expect(yield* target.runsHooksUnasked(THREAD_ID), JSON.stringify(thread)).toBe(expected);
        expect(yield* target.runsHooksUnasked(ThreadId.make("thread-gone"))).toBe(false);
      }
    }),
  );
});
