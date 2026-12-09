import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@onicode/contracts";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import {
  buildProjectGroups,
  groupIconFallbacks,
  projectIconFallbacksByKey,
  derivePhysicalProjectKey,
  resolveGroupDefaultProject,
  resolveScratchProjectScopeKey,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

describe("load balancing shared project machines", () => {
  const now = 100_000;
  const resources = {
    sampledAt: now,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 8_000,
    totalMemoryBytes: 16_000,
  };

  it("compares three machines using free capacity and preference", () => {
    const candidates = [
      { environmentId: "busy", resources: { ...resources, cpuUtilization: 0.9 }, weight: 1 },
      { environmentId: "idle", resources, weight: 1 },
      { environmentId: "preferred", resources: { ...resources, cpuCount: 4 }, weight: 3 },
    ];
    expect(chooseLoadBalancedEnvironment(candidates, now)).toBe("preferred");
    expect(chooseLoadBalancedEnvironment(candidates.slice(0, 2), now)).toBe("idle");
  });

  it("rejects stale, unknown, excluded and saturated machines", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "stale",
            resources: { ...resources, sampledAt: now - 15_001 },
            weight: 1,
          },
          { environmentId: "unknown", resources: null, weight: 1 },
          {
            environmentId: "no-cpu-sample",
            resources: { ...resources, cpuUtilization: null },
            weight: 1,
          },
          { environmentId: "excluded", resources, weight: 0 },
          {
            environmentId: "cpu-full",
            resources: { ...resources, cpuUtilization: 0.95 },
            weight: 1,
          },
          {
            environmentId: "memory-full",
            resources: { ...resources, availableMemoryBytes: 100 },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBeNull();
  });
});
const repositoryIdentity = {
  canonicalKey: "github.com/onicode/onicode",
  locator: {
    source: "git-remote" as const,
    remoteName: "upstream",
    remoteUrl: "https://github.com/onicode/onicode.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "onicode",
  name: "onicode",
  displayName: "Onicode",
};

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function settings(
  mode: ProjectGroupingSettings["sidebarProjectGroupingMode"],
  overrides: ProjectGroupingSettings["sidebarProjectGroupingOverrides"] = {},
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
  };
}

describe("buildProjectGroups", () => {
  it.each(["repository", "repository_path", "separate"] as const)(
    "coalesces scratch homes in %s mode without merging ordinary same-title projects",
    (mode) => {
      const remoteEnvironmentId = EnvironmentId.make("remote");
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          title: "No project",
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
        }),
        makeProject("scratch-duplicate", "/remote/scratch/", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
          repositoryIdentity: null,
          updatedAt: "2026-07-02T00:00:00.000Z",
        }),
        makeProject("ordinary", "/ordinary", { title: "No project" }),
        makeProject("reserved-collision", "/other", {
          title: "No project",
          repositoryIdentity: { ...repositoryIdentity, canonicalKey: "\0no-project" },
        }),
      ];
      const groups = buildProjectGroups({
        projects,
        groupScratchProjects: true,
        settings: settings(mode, { [derivePhysicalProjectKey(projects[0]!)]: "separate" }),
        preferredEnvironmentId: remoteEnvironmentId,
      });
      expect(groups).toHaveLength(3);
      const scratch = groups.find((group) => group.representative.isScratch)!;
      expect(scratch.label).toBe("No project");
      expect(scratch.representative.id).toBe(projects[2]?.id);
      expect(scratch.members).toHaveLength(2);
      expect(scratch.memberProjectRefs).toEqual(
        projects.slice(0, 3).map((project) => ({
          environmentId: project.environmentId,
          projectId: project.id,
        })),
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[1]!), projects)).toBe(
        scratch.key,
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[3]!), projects)).toBe(
        derivePhysicalProjectKey(projects[3]!),
      );
      expect(groups.filter((group) => !group.representative.isScratch)).toHaveLength(2);
    },
  );

  it("translates default scratch names in separate groups and keeps custom titles", () => {
    const bracketed: M = (encodedMsg, options) => {
      const english = mFallback(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    const groups = buildProjectGroups(
      {
        projects: [
          makeProject("scratch-default", "/scratch/a", {
            title: "No project",
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-named", "/scratch/b", {
            title: "Sketches",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-reset", "/scratch/c", {
            title: "No project",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
        ],
        settings: settings("repository"),
      },
      bracketed,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "[No project]",
      "Sketches",
      "[No project]",
    ]);
  });

  it("preserves every physical clone as a selectable member in repository modes", () => {
    const projects = [
      makeProject("onicode", "/work/onicode"),
      makeProject("onicode-2", "/work/onicode-2"),
      makeProject("onicode-3", "/work/onicode-3"),
    ];

    for (const mode of ["repository", "repository_path"] as const) {
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
        "onicode",
        "onicode-2",
        "onicode-3",
      ]);
      expect(groups[0]?.memberProjectRefs).toHaveLength(3);
    }
  });

  it("represents a repository group by its root checkout, even when it was added last", () => {
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const local = { ...repositoryIdentity, rootPath: "/work/workspace" };
    const remote = { ...repositoryIdentity, rootPath: "/srv/workspace" };
    const archivedTool = makeProject("old-tool", "/work/workspace/_archive/old-tool", {
      repositoryIdentity: local,
    });
    const app = makeProject("app-a", "/work/workspace/app-a", { repositoryIdentity: local });
    const remoteApp = makeProject("remote-app", "/srv/workspace/app-a", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const remoteRoot = makeProject("remote-root", "/srv/workspace", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const root = makeProject("workspace", "/work/workspace", { repositoryIdentity: local });
    const representativeOf = (
      projects: ReadonlyArray<EnvironmentProject>,
      preferredEnvironmentId: EnvironmentId | null = null,
    ) =>
      buildProjectGroups({ projects, settings: settings("repository"), preferredEnvironmentId })[0]
        ?.representative.id;

    expect(representativeOf([archivedTool, app, root])).toBe("workspace");
    expect(representativeOf([archivedTool, app, remoteApp, remoteRoot, root], environmentId)).toBe(
      "workspace",
    );
    expect(
      representativeOf([archivedTool, app, remoteApp, remoteRoot, root], remoteEnvironmentId),
    ).toBe("remote-root");
    // A local root is not worth leaving the current environment for.
    expect(representativeOf([archivedTool, root, remoteApp], remoteEnvironmentId)).toBe(
      "remote-app",
    );
    expect(representativeOf([archivedTool, app])).toBe("old-tool");
    // An open sub-folder beats an archived root.
    expect(representativeOf([app, { ...root, archivedAt: "2026-07-02T00:00:00.000Z" }])).toBe(
      "app-a",
    );

    const archivedRoot = { ...root, archivedAt: "2026-04-01T00:00:00.000Z" };
    expect(representativeOf([archivedRoot, app, remoteRoot])).toBe("remote-root");
    expect(representativeOf([archivedRoot, remoteApp], environmentId)).toBe("remote-app");
    expect(
      representativeOf(
        [archivedRoot, { ...remoteApp, archivedAt: "2026-04-01T00:00:00.000Z" }],
        environmentId,
      ),
    ).toBe("workspace");

    // A new thread with no current or last-used project starts from the first project's group.
    const all = [archivedTool, app, remoteApp, remoteRoot, root];
    expect(resolveGroupDefaultProject(archivedTool, all, settings("repository")).id).toBe(
      "workspace",
    );
    expect(resolveGroupDefaultProject(remoteApp, all, settings("repository")).id).toBe(
      "remote-root",
    );
    expect(resolveGroupDefaultProject(archivedTool, all, settings("separate")).id).toBe("old-tool");
  });

  it("keeps a fork apart from its upstream checkout and labels it by its own remote", () => {
    const fork = makeProject("fork", "/work/onicode-fork", {
      repositoryIdentity: {
        ...repositoryIdentity,
        origin: {
          canonicalKey: "github.com/julius/onicode-fork",
          displayName: "julius/onicode-fork",
        },
      },
    });
    const forkWorktree = makeProject("fork-2", "/work/onicode-fork-2", {
      repositoryIdentity: fork.repositoryIdentity,
    });
    const projects = [makeProject("onicode", "/work/onicode"), fork, forkWorktree];

    const groups = buildProjectGroups({ projects, settings: settings("repository") });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/onicode/onicode",
      "github.com/julius/onicode-fork",
    ]);
    expect(groups[1]?.members.map((member) => member.project.id)).toEqual(["fork", "fork-2"]);
    expect(groups[1]?.label).toBe("julius/onicode-fork");
  });

  // regression: #15049 a rename to the repository name snapped back to the display path

  it("applies a physical-project override without dropping its siblings", () => {
    const first = makeProject("onicode", "/work/onicode");
    const second = makeProject("onicode-2", "/work/onicode-2");
    const third = makeProject("onicode-3", "/work/onicode-3");
    const groups = buildProjectGroups({
      projects: [first, second, third],
      settings: settings("repository", {
        [derivePhysicalProjectKey(second)]: "separate",
      }),
    });

    expect(groups).toHaveLength(2);
    expect(groups.flatMap((group) => group.members.map((member) => member.project.id))).toEqual([
      "onicode",
      "onicode-3",
      "onicode-2",
    ]);
  });

  it("dedupes stale registrations at one physical path using the freshest project", () => {
    const stale = makeProject("stale", "/work/onicode", {
      repositoryIdentity: null,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("fresh", "/work/onicode/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const groups = buildProjectGroups({
      projects: [stale, fresh],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members).toHaveLength(1);
    expect(groups[0]?.representative.id).toBe("fresh");
    expect(groups[0]?.memberProjectRefs).toHaveLength(2);
  });
});

describe("project pins and archives", () => {
  const at = "2026-07-02T00:00:00.000Z";
  const remote = EnvironmentId.make("remote");
  const group = (...projects: EnvironmentProject[]) =>
    buildProjectGroups({ projects, settings: settings("repository") })[0]!;

  it("keeps a project visible while its machines disagree", () => {
    const local = makeProject("local", "/work/onicode");
    const other = makeProject("remote", "/work/onicode", { environmentId: remote });
    const partial = group({ ...local, pinnedAt: at, archivedAt: at }, other);
    expect(partial).toMatchObject({ pinned: true, archived: false });
    expect(group({ ...local, archivedAt: at }, { ...other, archivedAt: at }).archived).toBe(true);
  });

  it("represents a group by an open copy, even over the preferred machine's archived one", () => {
    const local = makeProject("local", "/work/onicode", { archivedAt: at });
    const other = makeProject("remote", "/work/onicode", { environmentId: remote });
    const [preferred] = buildProjectGroups({
      projects: [local, other],
      settings: settings("repository"),
      preferredEnvironmentId: environmentId,
    });
    expect(preferred?.representative).toMatchObject({ environmentId: remote, id: "remote" });
    const archived = group(local, { ...other, archivedAt: at });
    expect(archived.representative).toMatchObject({ environmentId, id: "local" });
  });
});

describe("groupIconFallbacks", () => {
  it("lists the group's other open members in order, leaving out its representative", () => {
    const remote = EnvironmentId.make("remote");
    const root = makeProject("root", "/work/onicode");
    const web = makeProject("web", "/work/onicode/apps/web");
    const remoteRoot = makeProject("root", "/work/onicode", { environmentId: remote });
    const archived = makeProject("docs", "/work/onicode/apps/docs", {
      archivedAt: "2026-07-02T00:00:00.000Z",
    });
    expect(groupIconFallbacks([web, archived, root, remoteRoot], root)).toEqual([web, remoteRoot]);
  });

  it("keys grouped members' fallbacks by project and keeps arrays whose members are unchanged", () => {
    const root = makeProject("root", "/work/onicode");
    const web = makeProject("web", "/work/onicode/apps/web");
    const alone = makeProject("alone", "/work/alone", { repositoryIdentity: null });
    const grouping = settings("repository");
    const first = projectIconFallbacksByKey({ projects: [root, web, alone], settings: grouping });
    expect(first).toEqual(
      new Map([
        [`${environmentId}:root`, [web]],
        [`${environmentId}:web`, [root]],
      ]),
    );

    const renamedAlone = { ...alone, title: "Alone" };
    expect(
      projectIconFallbacksByKey({ projects: [root, web, renamedAlone], settings: grouping }, first),
    ).toBe(first);

    const renamedWeb = { ...web, title: "Web" };
    const next = projectIconFallbacksByKey(
      { projects: [root, renamedWeb, renamedAlone], settings: grouping },
      first,
    );
    expect(next.get(`${environmentId}:root`)).toEqual([renamedWeb]);
    expect(next.get(`${environmentId}:web`)).toBe(first.get(`${environmentId}:web`));
  });
});
