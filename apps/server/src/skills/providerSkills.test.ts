import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSkillsList } from "./listSkills.ts";
import {
  codexDeliveredSkills,
  codexViewSkills,
  linkedNativeSkills,
  withStoreSkills,
} from "./providerSkills.ts";
import { mentionedSkills, skillBlocks } from "./skillExpansion.ts";
import type { StoredSkill } from "./SkillStore.ts";

const skill = (
  name: string,
  path: string,
  extra: Partial<ServerProviderSkill> = {},
): ServerProviderSkill => ({ name, path, enabled: true, scope: "user", ...extra });

const provider = (
  driver: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  workspaceSnapshots?: ServerProvider["workspaceSnapshots"],
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    skills,
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
  }) as unknown as ServerProvider;

const installed: StoredSkill = {
  slug: "deploy",
  name: "deploy",
  description: "Ship it.",
  directory: "/state/skills/deploy",
  source: { _tag: "git", url: "https://example.com/acme/skills.git" },
  installedAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  contentHash: "abc",
};

const claude = provider("claudeAgent", [
  skill("review", "/home/user/.claude/skills/review/SKILL.md"),
  skill("lint", "/home/user/.claude/plugins/cache/acme/lint/skills/lint/SKILL.md", {
    scope: "plugin",
  }),
]);
const codex = provider("codex", [
  skill("triage", "/home/user/.agents/skills/triage/SKILL.md"),
  skill("review", "/home/user/.agents/skills/review/SKILL.md"),
  skill("skill-creator", "/home/user/.codex/skills/.system/skill-creator/SKILL.md", {
    scope: "system",
  }),
  // Codex scans the store as an extra root and lists its skills as its own.
  skill("deploy", "/state/skills/deploy/SKILL.md"),
]);
const opencode = provider("opencode", []);

describe("linkedNativeSkills", () => {
  it("links plain provider folders once, naming every driver that loads them", () => {
    expect(linkedNativeSkills([claude, codex, opencode])).toEqual([
      {
        name: "review",
        directory: "/home/user/.claude/skills/review",
        path: "/home/user/.claude/skills/review/SKILL.md",
        driver: "claudeAgent",
        nativeTo: ["claudeAgent", "codex"],
      },
      {
        name: "triage",
        directory: "/home/user/.agents/skills/triage",
        path: "/home/user/.agents/skills/triage/SKILL.md",
        driver: "codex",
        nativeTo: ["codex"],
      },
      {
        name: "deploy",
        directory: "/state/skills/deploy",
        path: "/state/skills/deploy/SKILL.md",
        driver: "codex",
        nativeTo: ["codex"],
      },
    ]);
    // A provider listed first with a copy it cannot link still has the name natively.
    const pluginReview = provider("codex", [
      skill("review", "/home/user/.codex/plugins/acme/skills/review/SKILL.md", { scope: "plugin" }),
    ]);
    expect(linkedNativeSkills([pluginReview, claude])[0]?.nativeTo).toEqual([
      "codex",
      "claudeAgent",
    ]);
  });
});

describe("withStoreSkills", () => {
  it("adds each skill a provider lacks, once, and lets its own skill of a name win", () => {
    const [decoratedClaude, decoratedCodex, decoratedOpenCode] = withStoreSkills(
      [claude, codex, opencode],
      [installed],
    );
    const names = (decorated: ServerProvider | undefined) =>
      decorated?.skills.map((entry) => `${entry.name}:${entry.scope}`);
    expect(names(decoratedClaude)).toEqual([
      "review:user",
      "lint:plugin",
      "deploy:onicode",
      "triage:onicode",
    ]);
    // Codex's listing of the store is replaced by Onicode's own entry.
    expect(names(decoratedCodex)).toEqual([
      "triage:user",
      "review:user",
      "skill-creator:system",
      "deploy:onicode",
    ]);
    expect(names(decoratedOpenCode)).toEqual([
      "deploy:onicode",
      "review:onicode",
      "triage:onicode",
    ]);
  });

  it("delivers a folder's project skills to the other providers' scans of that folder", () => {
    const cwd = "/work/app";
    const snapshot = (skills: ReadonlyArray<ServerProviderSkill>) => [
      { cwd, checkedAt: "2026-12-01T00:00:00.000Z", slashCommands: [], skills },
    ];
    const [, decoratedOpenCode, decoratedCodex] = withStoreSkills(
      [
        provider(
          "claudeAgent",
          [],
          snapshot([
            skill("release", `${cwd}/.claude/skills/release/SKILL.md`, { scope: "project" }),
          ]),
        ),
        provider("opencode", [], snapshot([])),
        provider("codex", [], snapshot([])),
      ],
      [],
    );
    expect(decoratedOpenCode?.skills).toEqual([]);
    expect(decoratedOpenCode?.workspaceSnapshots?.[0]?.skills.map((entry) => entry.name)).toEqual([
      "release",
    ]);
    // Codex's skill roots serve every thread of its app-server, so no folder's skills reach it.
    expect(decoratedCodex?.workspaceSnapshots?.[0]?.skills).toEqual([]);
  });

  it("knows a Windows store path whatever the case of its drive letter", () => {
    const store = { ...installed, directory: "C:\\state\\skills\\deploy" };
    const scanned = provider("codex", [skill("deploy", "c:/state/skills/deploy/SKILL.md")]);
    expect(withStoreSkills([scanned], [store])[0]?.skills.map((entry) => entry.scope)).toEqual([
      "onicode",
    ]);
  });
});

describe("codexViewSkills", () => {
  const local = { _tag: "local", path: "/src" } as const;
  const native = {
    _tag: "native",
    driver: ProviderDriverKind.make("claudeAgent"),
    path: "/home/user/.claude/skills",
  } as const;
  const plugin = { _tag: "plugin", pluginId: "acme", pluginName: "Acme" } as const;
  const skills = [
    { directory: "/state/skills/deploy", source: local },
    { directory: "/state/skills/notes", source: local },
    { directory: "/home/user/.claude/skills/review", source: native },
    {
      directory: "/home/user/.agents/skills/triage",
      source: native,
      nativeTo: [ProviderDriverKind.make("codex")],
    },
    {
      directory: "/state/plugins/installed/acme/h1/skills/lint",
      source: plugin,
      nativeTo: [ProviderDriverKind.make("codex")],
    },
  ];

  it("links each skill's own folder, never a parent Codex would scan whole", () => {
    expect(codexViewSkills(skills, false).map((entry) => entry.directory)).toEqual([
      "/state/skills/deploy",
      "/state/skills/notes",
      "/home/user/.claude/skills/review",
      "/state/plugins/installed/acme/h1/skills/lint",
    ]);
    // Plugin skills come from Codex's own plugin copies when it has them.
    expect(codexViewSkills(skills, true).map((entry) => entry.directory)).toEqual([
      "/state/skills/deploy",
      "/state/skills/notes",
      "/home/user/.claude/skills/review",
    ]);
  });

  it("counts the plugin skills Codex lists, from their folders or from its copies", () => {
    const delivered = (ids?: ReadonlySet<string>) =>
      codexDeliveredSkills(skills, ids).map((entry) => entry.directory);
    const store = [
      "/state/skills/deploy",
      "/state/skills/notes",
      "/home/user/.claude/skills/review",
    ];
    const lint = "/state/plugins/installed/acme/h1/skills/lint";
    expect(delivered()).toEqual([...store, lint]);
    expect(delivered(new Set(["acme"]))).toEqual([...store, lint]);
    expect(delivered(new Set())).toEqual(store);
  });
});

describe("buildSkillsList", () => {
  it("shows how each provider gets each skill and the switches that apply", () => {
    const projectId = ProjectId.make("project-a");
    const decorated = withStoreSkills([claude, codex, opencode], [installed]);
    const list = buildSkillsList({
      revision: 3,
      stored: [installed],
      providers: decorated,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        disabledSkills: ["triage"],
        projectSettingsOverrides: { [projectId]: { disabledSkills: { triage: false } } },
      },
      projectId,
      overrides: { skills: { review: false } },
      cwd: undefined,
      mcpSkills: [{ server: "docs", name: "style-guide" }],
    });
    const rows = Object.fromEntries(list.skills.map((row) => [`${row.origin}:${row.name}`, row]));
    expect(Object.keys(rows)).toEqual([
      "onicode:deploy",
      "native:lint",
      "native:review",
      "native:skill-creator",
      "mcp:style-guide",
      "native:triage",
    ]);
    expect(rows["onicode:deploy"]?.providers).toEqual([
      { instanceId: "claudeAgent" },
      { instanceId: "codex" },
      { instanceId: "opencode" },
    ]);
    expect(rows["native:review"]).toMatchObject({
      path: "/home/user/.claude/skills/review/SKILL.md",
      driver: "claudeAgent",
      settingsEnabled: true,
      enabled: false,
      providers: [
        { instanceId: "claudeAgent", scope: "user" },
        { instanceId: "codex", scope: "user" },
        { instanceId: "opencode", delivered: true },
      ],
    });
    // The project turns back on what the environment turned off.
    expect(rows["native:triage"]).toMatchObject({ settingsEnabled: true, enabled: true });
    // OpenCode applies switches; agy can't reach inside a plugin, and an unknown driver can't at all.
    expect(rows["native:lint"]?.providers).toEqual([
      { instanceId: "claudeAgent", scope: "plugin" },
    ]);
    expect(rows["mcp:style-guide"]).toMatchObject({ mcpServer: "docs", providers: [] });
  });

  it("says agy can't switch off a skill named unlike its folder, which its exclude matches", () => {
    const agy = provider("antigravity", [
      skill("Cool Skill", "/home/user/.gemini/antigravity/skills/my-folder/SKILL.md"),
      skill("deploy", "/home/user/.gemini/antigravity/skills/deploy/SKILL.md"),
    ]);
    const list = buildSkillsList({
      revision: 0,
      stored: [],
      providers: [agy],
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      overrides: undefined,
      cwd: undefined,
    });
    expect(list.skills.map((row) => [row.name, row.providers[0]?.switchUnsupported])).toEqual([
      ["Cool Skill", true],
      ["deploy", undefined],
    ]);
  });

  it("names the provider whose folder holds a project skill, whichever is listed first", () => {
    const cwd = "/work/app";
    const snapshot = (skills: ReadonlyArray<ServerProviderSkill>) => [
      { cwd, checkedAt: "2026-12-01T00:00:00.000Z", slashCommands: [], skills },
    ];
    const providers = withStoreSkills(
      [
        provider("codex", [], snapshot([])),
        provider(
          "claudeAgent",
          [],
          snapshot([
            skill("release", `${cwd}/.claude/skills/release/SKILL.md`, { scope: "project" }),
          ]),
        ),
      ],
      [],
    );
    const list = buildSkillsList({
      revision: 0,
      stored: [],
      providers,
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      overrides: undefined,
      cwd,
    });
    expect(list.skills.find((row) => row.name === "release")).toMatchObject({
      driver: "claudeAgent",
      source: { _tag: "native", driver: "claudeAgent" },
    });
  });

  it("marks an installed skill shadowed where the provider's own skill of that name wins", () => {
    const list = buildSkillsList({
      revision: 0,
      stored: [{ ...installed, name: "review", slug: "review" }],
      providers: withStoreSkills([claude], [{ ...installed, name: "review", slug: "review" }]),
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      overrides: undefined,
      cwd: undefined,
    });
    expect(list.skills.find((row) => row.origin === "onicode")?.providers).toEqual([
      { instanceId: "claudeAgent", shadowed: true },
    ]);
  });

  it("honors plugin:skill switches and attaches optional originLabel/originDetail without extending SkillOrigin", () => {
    const pluginSkill: StoredSkill = {
      ...installed,
      slug: "acme-off",
      name: "off",
      source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
    };
    const disabledCodex: ServerProvider = { ...codex, enabled: false };
    const list = buildSkillsList({
      revision: 1,
      stored: [pluginSkill],
      providers: withStoreSkills([claude, disabledCodex], [pluginSkill]),
      settings: { ...DEFAULT_SERVER_SETTINGS, disabledSkills: ["Acme:off"] },
      projectId: null,
      overrides: undefined,
      cwd: undefined,
    });
    expect(list.skills.find((row) => row.name === "off")).toMatchObject({
      origin: "onicode",
      originLabel: "Acme",
      originDetail: "acme",
      settingsEnabled: false,
      enabled: false,
    });
    expect(list.skills.find((row) => row.name === "triage")).toBeUndefined();
  });
});

describe("skill expansion", () => {
  const delivered = [
    { slug: "deploy", name: "deploy", directory: "/state/skills/deploy", contentHash: "a" },
    {
      slug: "review",
      name: "review",
      directory: "/home/user/.claude/skills/review",
      contentHash: "native:/home/user/.claude/skills/review/SKILL.md",
      nativeTo: ["claudeAgent", "opencode"],
    },
  ];

  it("expands only skills the provider can't load itself", () => {
    const text = "Please $deploy then $review and $unknown";
    expect(mentionedSkills(text, delivered, "opencode").map((entry) => entry.name)).toEqual([
      "deploy",
    ]);
    expect(mentionedSkills(text, delivered, "pi").map((entry) => entry.name)).toEqual([
      "deploy",
      "review",
    ]);
    expect(mentionedSkills(text, delivered, "claudeAgent")).toEqual([]);
  });

  it("appends instructions without frontmatter within one budget", () => {
    const file = (entry: { readonly directory: string }) => `${entry.directory}/SKILL.md`;
    const blocks = skillBlocks(
      [
        { skill: delivered[0]!, body: "---\nname: deploy\n---\nRun the release.\n" },
        // The cut falls inside the first emoji: Codex never answers a lone surrogate.
        { skill: delivered[1]!, body: `${"x".repeat(65_519)}${"🚀".repeat(4096)}` },
      ],
      file,
    );
    expect(blocks.isWellFormed()).toBe(true);
    expect(blocks).toContain(
      '<skill name="deploy" folder="/state/skills/deploy">\nRun the release.\n</skill>',
    );
    expect(blocks).not.toContain("name: deploy");
    expect(blocks).toContain(
      "[Truncated. The rest is in /home/user/.claude/skills/review/SKILL.md.]",
    );
    expect(skillBlocks([], file)).toBe("");
  });
});
