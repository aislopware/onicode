import type { ProviderDriverKind, ServerProvider, ServerProviderSkill } from "@onicode/contracts";

import type { StoredSkill } from "./SkillStore.ts";

/** The scope provider snapshots give the skills Onicode delivers. */
export const ONICODE_SKILL_SCOPE = "onicode";

const normalize = (value: string) => value.replaceAll("\\", "/");
const parentOf = (file: string) => file.replace(/[\\/][^\\/]+$/, "");

/** A skill in a provider's own folder, which the store links read-only and delivers elsewhere. */
export interface LinkedNativeSkill {
  readonly name: string;
  readonly description?: string;
  readonly directory: string;
  /** Its SKILL.md. */
  readonly path: string;
  /** The provider whose folder holds it. */
  readonly driver: ProviderDriverKind;
  /** Every driver that loads it itself. */
  readonly nativeTo: ReadonlyArray<ProviderDriverKind>;
}

/**
 * A plain skill folder another provider can load. Plugin skills stay their plugin's, built-in
 * skills (Codex's `.system`) their provider's, and a zip member has no folder.
 */
function isLinkable(skill: ServerProviderSkill): boolean {
  const path = normalize(skill.path);
  return (
    skill.enabled &&
    skill.scope !== ONICODE_SKILL_SCOPE &&
    skill.scope !== "system" &&
    skill.scope !== "plugin" &&
    !skill.name.includes(":") &&
    skill.displayName?.includes(":") !== true &&
    /\/SKILL\.md$/i.test(path) &&
    !path.includes("/.system/") &&
    !path.includes("/plugins/") &&
    !/\.zip\//i.test(path)
  );
}

const skillsAt = (provider: ServerProvider, cwd: string | undefined) =>
  (cwd === undefined
    ? undefined
    : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills) ??
  provider.skills;

/**
 * The skills in enabled providers' own folders, as their scans list them for `cwd` (or the
 * machine), by name: the first provider to list one linkable owns the link, and every provider
 * that lists the name, in any order, has it natively.
 */
export function linkedNativeSkills(
  providers: ReadonlyArray<ServerProvider>,
  cwd?: string,
): ReadonlyArray<LinkedNativeSkill> {
  const byName = new Map<string, LinkedNativeSkill>();
  const listedBy = new Map<string, Set<ProviderDriverKind>>();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const skill of skillsAt(provider, cwd)) {
      if (skill.scope === ONICODE_SKILL_SCOPE) continue;
      const key = skill.name.toLowerCase();
      const listed = listedBy.get(key) ?? new Set<ProviderDriverKind>();
      listed.add(provider.driver);
      listedBy.set(key, listed);
      if (byName.has(key) || !isLinkable(skill)) continue;
      byName.set(key, {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        directory: parentOf(skill.path),
        path: skill.path,
        driver: provider.driver,
        nativeTo: [],
      });
    }
  }
  return [...byName].map(([key, skill]) => ({ ...skill, nativeTo: [...listedBy.get(key)!] }));
}

interface DeliveredSkill {
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly directory: string;
}

function withDelivered(
  skills: ReadonlyArray<ServerProviderSkill>,
  delivered: ReadonlyArray<DeliveredSkill>,
  storeDirectories: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderSkill> {
  // A provider that scans the store itself (Codex, through its extra roots) lists them as its own.
  const native = skills.filter(
    (skill) => !storeDirectories.some((directory) => normalize(skill.path).startsWith(directory)),
  );
  const names = new Set(native.map((skill) => skill.name.toLowerCase()));
  const added = delivered
    .filter((skill) => !names.has(skill.name.toLowerCase()))
    .map((skill): ServerProviderSkill => ({
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      path: skill.path,
      scope: ONICODE_SKILL_SCOPE,
      enabled: true,
    }));
  return added.length === 0 && native.length === skills.length ? skills : [...native, ...added];
}

/**
 * Provider snapshots with every skill Onicode delivers beside each provider's own: the store's,
 * and other providers' folders for the same folder scan. So the composer, the agent tool lists
 * and older clients see them with no new field. A provider's own skill of the same name wins.
 */
export function withStoreSkills(
  providers: ReadonlyArray<ServerProvider>,
  stored: ReadonlyArray<StoredSkill>,
): ReadonlyArray<ServerProvider> {
  const installed = stored
    .filter((skill) => skill.source._tag !== "native")
    .map((skill) => ({ ...skill, path: `${skill.directory}/SKILL.md` }));
  const storeDirectories = installed.map((skill) => `${normalize(skill.directory)}/`);
  const deliveredFor = (cwd: string | undefined): ReadonlyArray<DeliveredSkill> => {
    const names = new Set(installed.map((skill) => skill.name.toLowerCase()));
    return [
      ...installed,
      ...linkedNativeSkills(providers, cwd).filter((skill) => !names.has(skill.name.toLowerCase())),
    ];
  };
  const machine = deliveredFor(undefined);
  if (machine.length === 0 && !providers.some((provider) => provider.workspaceSnapshots)) {
    return providers;
  }
  return providers.map((provider) => ({
    ...provider,
    skills: withDelivered(provider.skills, machine, storeDirectories),
    ...(provider.workspaceSnapshots === undefined
      ? {}
      : {
          workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
            ...snapshot,
            skills: withDelivered(snapshot.skills, deliveredFor(snapshot.cwd), storeDirectories),
          })),
        }),
  }));
}

/**
 * The folders holding the skills Onicode delivers to Codex: the store and other providers' skill
 * folders (Codex's own it already scans), plus `pluginRoots`, the skill folders of Codex's plugin
 * copies. Without plugin copies (`undefined`, Codex before 0.172) the plugins' own skill folders.
 * Codex replaces the whole list on every call, so this is the one list every caller sends.
 */
/**
 * The stored skills Codex lists from Onicode: the ones `codexSkillRoots` sends, with the plugin
 * skills of `copiedPluginIds`, the plugins Codex reads from its copies (`undefined`: all of them,
 * sent from the plugins' own folders).
 */
export function codexDeliveredSkills<S extends Pick<StoredSkill, "nativeTo" | "source">>(
  skills: ReadonlyArray<S>,
  copiedPluginIds?: ReadonlySet<string>,
) {
  return skills.filter((skill) =>
    skill.source._tag === "plugin"
      ? copiedPluginIds === undefined || copiedPluginIds.has(skill.source.pluginId)
      : !skill.nativeTo?.some((driver) => driver === "codex"),
  );
}

export function codexSkillRoots(
  skills: ReadonlyArray<Pick<StoredSkill, "directory" | "nativeTo" | "source">>,
  pluginRoots?: ReadonlyArray<string>,
) {
  const parent = (directory: string) => directory.replace(/[\\/][^\\/]+[\\/]?$/, "");
  return [
    ...new Set([
      ...skills
        .filter((skill) =>
          skill.source._tag === "plugin"
            ? pluginRoots === undefined
            : !skill.nativeTo?.some((driver) => driver === "codex"),
        )
        .map((skill) => parent(skill.directory)),
      ...(pluginRoots ?? []),
    ]),
  ].toSorted();
}
