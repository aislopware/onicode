import { SkillsError, type SkillRegistryHit, type SkillSource } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Skills from "skills";

/** One skill a fetched source declares. */
export interface FetchedSkill {
  readonly name: string;
  readonly description?: string;
  /** Relative to the source root. */
  readonly path?: string;
}

/** A fetched source, held until disposed: a temporary clone or download. */
export interface FetchedSource {
  readonly source: SkillSource;
  /** What to fetch again for an update: the input as typed and the ref it was pinned to. */
  readonly input: string;
  readonly ref?: string;
  readonly skills: ReadonlyArray<FetchedSkill>;
  /** Copies the named skills into `<directory>/.agents/skills/<name>` and returns each folder. */
  readonly copyInto: (
    directory: string,
    names: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly directory: string }>,
    SkillsError
  >;
  readonly dispose: Effect.Effect<void>;
}

/**
 * The `skills` package (vercel-labs) behind Onicode's own interface: it fetches git, registry and
 * local sources and copies skills into a staging folder. Never its agent-folder install, lock files
 * or telemetry.
 */
export class SkillFetcher extends Context.Service<
  SkillFetcher,
  {
    readonly fetch: (input: {
      readonly source: string;
      readonly ref?: string | undefined;
      readonly cwd: string;
    }) => Effect.Effect<FetchedSource, SkillsError>;
    readonly search: (
      query: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<SkillRegistryHit>, SkillsError>;
  }
>()("onicode/skills/SkillFetcher") {}

const REGISTRY_ID = /^[\w.-]+\/[\w.-]+@[\w.:-]+$/;
const URL_IN_WARNING = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** Strips embedded credentials, query parameters, and fragments from URLs before logging warnings. */
export function sanitizeWarningMessage(message: string): string {
  return message.replace(URL_IN_WARNING, (match) => {
    const trailing = match.match(/[.,;:)\]]+$/)?.[0] ?? "";
    const candidate = trailing.length > 0 ? match.slice(0, -trailing.length) : match;
    try {
      const parsed = new URL(candidate);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return `${parsed.toString()}${trailing}`;
    } catch {
      return `<redacted-url>${trailing}`;
    }
  });
}

const failure = (reason: SkillsError["reason"], fallback: string) => (cause: unknown) =>
  new SkillsError({
    reason,
    message:
      Skills.diagnostics.is(cause) && cause.message.trim().length > 0 ? cause.message : fallback,
    cause,
  });

function fetchReason(cause: unknown): SkillsError["reason"] {
  if (!Skills.diagnostics.is(cause)) return "fetch-failed";
  if (Skills.diagnostics.SKILLS_NO_VALID_SKILLS.is(cause)) return "no-skills";
  if (
    Skills.diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND.is(cause) ||
    Skills.diagnostics.SKILLS_INVALID_OPTION_VALUE.is(cause) ||
    Skills.diagnostics.SKILLS_UNSAFE_SUBPATH.is(cause) ||
    Skills.diagnostics.SKILLS_SUBPATH_OUTSIDE_REPO.is(cause)
  ) {
    return "invalid-source";
  }
  return "fetch-failed";
}

/** Onicode's badge for what the package fetched. */
export function classifySkillSource(input: string, info: Skills.SourceInfo): SkillSource {
  switch (info.type) {
    case "local":
    case "node_modules":
      return { _tag: "local", path: info.url };
    case "github":
    case "gitlab":
    case "git":
      if (REGISTRY_ID.test(input.trim())) {
        return {
          _tag: "registry",
          id: input.trim(),
          url: info.url,
          ...(info.commit === undefined ? {} : { commit: info.commit }),
        };
      }
      return {
        _tag: "git",
        url: info.url,
        ...(info.ref === undefined ? {} : { ref: info.ref }),
        ...(info.subpath === undefined ? {} : { subpath: info.subpath }),
        ...(info.commit === undefined ? {} : { commit: info.commit }),
      };
    case "well-known":
    case "download":
      return { _tag: "git", url: info.url };
  }
}

const makeLive = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config: Skills.SkillsConfig = {
    scope: "project",
    mode: "copy",
    lockfile: false,
    telemetry: false,
    duplicates: "error",
    symlinks: "reject",
    agents: { include: ["universal"], default: ["universal"] },
  };
  return SkillFetcher.of({
    fetch: Effect.fn("SkillFetcher.fetch")(function* ({ source: input, ref, cwd }) {
      const resolveWarnings: Array<{ readonly code: string; readonly message: string }> = [];
      const resolved = yield* Effect.tryPromise({
        try: (signal) =>
          Skills.resolveSource(input, {
            cwd,
            config,
            signal,
            onWarning: (warning) => {
              resolveWarnings.push({ code: warning.code, message: warning.message });
            },
            ...(ref === undefined ? {} : { ref }),
          }),
        catch: (cause) => failure(fetchReason(cause), `Couldn't fetch ${input}.`)(cause),
      });
      for (const warning of resolveWarnings) {
        yield* Effect.logWarning("Skill source warning", {
          sourceType: resolved.source.type,
          code: warning.code,
          message: sanitizeWarningMessage(warning.message),
        });
      }
      const dispose = Effect.promise(() => resolved.dispose()).pipe(Effect.ignore);
      return {
        source: classifySkillSource(input, resolved.source),
        input,
        ...(ref === undefined ? {} : { ref }),
        skills: resolved.skills.map((skill) => ({
          name: skill.name,
          ...(skill.description.trim().length === 0 ? {} : { description: skill.description }),
          ...(skill.path === undefined ? {} : { path: skill.path }),
        })),
        copyInto: Effect.fn("SkillFetcher.copyInto")(function* (directory, names) {
          const installWarnings: Array<{ readonly code: string; readonly message: string }> = [];
          const result = yield* Effect.tryPromise({
            try: (signal) =>
              Skills.installSkills(resolved, {
                cwd: directory,
                config,
                signal,
                skills: names,
                agents: ["universal"],
                scope: "project",
                mode: "copy",
                lockfile: false,
                telemetry: false,
                duplicates: "error",
                symlinks: "reject",
                onWarning: (warning) => {
                  installWarnings.push({ code: warning.code, message: warning.message });
                },
              }),
            catch: failure("fetch-failed", "Couldn't copy the skills."),
          });
          for (const warning of installWarnings) {
            yield* Effect.logWarning("Skill install warning", {
              sourceType: resolved.source.type,
              code: warning.code,
              message: sanitizeWarningMessage(warning.message),
            });
          }
          const [failed] = result.failed;
          if (failed !== undefined) {
            return yield* new SkillsError({ reason: "fetch-failed", message: failed.message });
          }
          return result.installed.map((target) => ({
            name: target.skill,
            directory: path.resolve(target.canonicalPath ?? target.path),
          }));
        }),
        dispose,
      } satisfies FetchedSource;
    }),
    search: Effect.fn("SkillFetcher.search")(function* (query, limit) {
      const result = yield* Effect.tryPromise({
        try: (signal) => Skills.searchSkills(query, { limit, signal, config }),
        catch: failure("fetch-failed", "Couldn't search the skills registry."),
      });
      return result.skills.map((hit) => ({
        name: hit.name,
        // The registry id `owner/repo@skill` previews just that skill.
        source: `${hit.source}@${hit.name}`,
        ...(hit.installs === undefined ? {} : { installs: hit.installs }),
        ...(hit.url === undefined ? {} : { url: hit.url }),
      }));
    }),
  });
});

export const layer = Layer.effect(SkillFetcher, makeLive);
