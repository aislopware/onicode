// oxlint-disable effecttsgo/node-builtin-import -- Read-only SQLite probe checks whether a Sync Profile exists on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  type MemoryScopeId,
  type ProjectId,
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
} from "@onicode/contracts";
import { normalizeGitRemoteUrl } from "@onicode/shared/git";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as ProfileLedger from "../profileSync/ProfileLedger.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { repoScope } from "./MemoryStore.ts";

function hasPersistedSyncProfile(stateDir: string): boolean {
  const dbPath = NodePath.join(stateDir, "profile.sqlite");
  if (!NodeFS.existsSync(dbPath)) return false;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT 1 FROM profile LIMIT 1").get() !== undefined;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export type ProjectMemoryScopeReason =
  | "bound"
  | "standalone"
  | "unlinked"
  | "unbound"
  | "unresolved";

/** One project's memory scope: its repository's, shared by every worktree and clone of it. */
export interface ProjectMemoryScope {
  readonly projectId: ProjectId;
  readonly scope: MemoryScopeId;
  readonly label: string;
  readonly workspaceRoot: string;
  /** The `local:` scope the project used before its repository had a remote. */
  readonly localScope: MemoryScopeId;
  /** Why this scope was selected; `lastKnownScope` fallback applies ONLY to `"unresolved"`. */
  readonly reason: ProjectMemoryScopeReason;
  /** The folder is missing, so whether its repository has a remote cannot be told. */
  readonly unresolved?: boolean;
  /** Sticky bound repository scope key when bound via `repo_bindings`. */
  readonly repoScopeKey?: string;
  /** True when git remote identity changed after the project was bound (never auto-rebound). */
  readonly remoteChanged?: boolean;
}

export class MemoryProjects extends Context.Service<
  MemoryProjects,
  {
    readonly scopeOf: (projectId: ProjectId) => Effect.Effect<ProjectMemoryScope | undefined>;
    readonly all: Effect.Effect<ReadonlyArray<ProjectMemoryScope>>;
    /** Claude Code's native memory directory for the project's repository. */
    readonly claudeMemoryDirectory: (workspaceRoot: string) => Effect.Effect<string | undefined>;
    /** Codex's global memory directory. */
    readonly codexMemoryDirectory: Effect.Effect<string>;
  }
>()("onicode/memory/MemoryProjects") {}

/** Claude names a project folder by its path with every other character as `-`. */
const claudeProjectFolderName = (root: string) => root.replace(/[^a-zA-Z0-9]/g, "-");

export const layer = Layer.effect(
  MemoryProjects,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const repoBindings = yield* Effect.serviceOption(RepoBindings.RepoBindingRepository);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);

    const isInSyncProfile = Effect.fnUntraced(function* () {
      const profileSyncOpt = yield* Effect.serviceOption(ProfileSyncService.ProfileSyncService);
      if (Option.isSome(profileSyncOpt)) {
        const status = yield* profileSyncOpt.value.status().pipe(Effect.orElseSucceed(() => null));
        return status !== null && status.profileId !== null;
      }
      const profileLedgerOpt = yield* Effect.serviceOption(ProfileLedger.ProfileLedger);
      if (Option.isSome(profileLedgerOpt)) {
        const profile = yield* profileLedgerOpt.value
          .getProfile()
          .pipe(Effect.orElseSucceed(() => null));
        return profile !== null;
      }
      if (Option.isSome(serverConfig)) {
        return hasPersistedSyncProfile(serverConfig.value.stateDir);
      }
      return false;
    });

    const realPath = (value: string) =>
      fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

    const describe = Effect.fn("MemoryProjects.describe")(function* (project: {
      readonly id: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) {
      const root = yield* realPath(project.workspaceRoot);
      const localScope = repoScope(`local:${root}`);
      const identity = yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
      const unresolved =
        identity === null &&
        !(yield* fs.stat(project.workspaceRoot).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ));

      // Sticky `repo_bindings` closes the `git remote set-url` rebind attack: never auto-rebind.
      if (Option.isSome(repoBindings)) {
        const binding = yield* repoBindings.value
          .get(project.id)
          .pipe(Effect.orElseSucceed(() => Option.none<RepoBindings.StoredRepoBinding>()));
        if (Option.isSome(binding)) {
          if (binding.value.boundVia === "unlinked") {
            return {
              projectId: project.id,
              scope: localScope,
              label: project.title,
              workspaceRoot: project.workspaceRoot,
              localScope,
              reason: "unlinked",
              ...(unresolved ? { unresolved } : {}),
            } satisfies ProjectMemoryScope;
          }
          if (binding.value.repoScopeKey !== null) {
            const boundKey = binding.value.repoScopeKey;
            const baseBoundKey = (boundKey.split("::")[0] ?? boundKey).trim().toLowerCase();
            const currentGroupingKey =
              identity === null ? null : repositoryGroupingKeyOf(identity).trim().toLowerCase();
            const boundRemoteKey =
              binding.value.remoteUrlAtBind !== null
                ? normalizeGitRemoteUrl(binding.value.remoteUrlAtBind).trim().toLowerCase()
                : null;
            const remoteChanged =
              currentGroupingKey !== null &&
              currentGroupingKey !== baseBoundKey &&
              (boundRemoteKey === null || currentGroupingKey !== boundRemoteKey);
            return {
              projectId: project.id,
              scope: repoScope(boundKey),
              label:
                identity === null
                  ? project.title
                  : (repositoryGroupingDisplayNameOf(identity) ?? project.title),
              workspaceRoot: project.workspaceRoot,
              localScope,
              reason: "bound",
              repoScopeKey: boundKey,
              ...(remoteChanged ? { remoteChanged } : {}),
              ...(unresolved ? { unresolved } : {}),
            } satisfies ProjectMemoryScope;
          }
        }
        // Fail closed only when joined to a Sync Profile; standalone servers keep repo:<groupingKey>.
        if (yield* isInSyncProfile()) {
          return {
            projectId: project.id,
            scope: localScope,
            label: project.title,
            workspaceRoot: project.workspaceRoot,
            localScope,
            reason: "unbound",
            ...(unresolved ? { unresolved } : {}),
          } satisfies ProjectMemoryScope;
        }
      }

      return {
        projectId: project.id,
        scope: identity === null ? localScope : repoScope(repositoryGroupingKeyOf(identity)),
        label:
          identity === null
            ? project.title
            : (repositoryGroupingDisplayNameOf(identity) ?? project.title),
        workspaceRoot: project.workspaceRoot,
        localScope,
        reason: identity === null ? "unresolved" : "standalone",
        ...(unresolved ? { unresolved } : {}),
      } satisfies ProjectMemoryScope;
    });

    const scopeOf = Effect.fn("MemoryProjects.scopeOf")(function* (projectId: ProjectId) {
      const project = yield* projects
        .getById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project)) return undefined;
      return yield* describe(project.value);
    });

    const all = projects.listShells().pipe(
      Effect.orElseSucceed(() => []),
      Effect.flatMap((shells) =>
        Effect.forEach(shells, (shell) => describe(shell), { concurrency: 4 }),
      ),
      Effect.withSpan("MemoryProjects.all"),
    );

    const claudeMemoryDirectory = Effect.fn("MemoryProjects.claudeMemoryDirectory")(function* (
      workspaceRoot: string,
    ) {
      const configured = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
      const configDir = configured.length > 0 ? configured : path.join(home, ".claude");
      // Claude keeps one memory for a repository's worktrees: the main checkout's.
      const common = yield* git
        .execute({
          operation: "MemoryProjects.claudeMemoryDirectory",
          cwd: workspaceRoot,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const commonDir =
        common !== undefined && common.exitCode === 0 ? common.stdout.trim() : undefined;
      const root =
        commonDir !== undefined && path.basename(commonDir) === ".git"
          ? path.dirname(commonDir)
          : workspaceRoot;
      const folder = claudeProjectFolderName(yield* realPath(root));
      const projectsDir = path.join(configDir, "projects");
      if (folder.length <= 200) return path.join(projectsDir, folder, "memory");
      // Claude cuts longer names at 200 characters and appends a hash of the path.
      const entries = yield* fs
        .readDirectory(projectsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const match = entries.find((entry) => entry.startsWith(`${folder.slice(0, 200)}-`));
      return match === undefined ? undefined : path.join(projectsDir, match, "memory");
    });

    return MemoryProjects.of({
      scopeOf,
      all,
      claudeMemoryDirectory,
      codexMemoryDirectory: Effect.sync(() => {
        const codexHome = environment.CODEX_HOME?.trim() ?? "";
        return path.join(codexHome.length > 0 ? codexHome : path.join(home, ".codex"), "memories");
      }),
    });
  }),
);
