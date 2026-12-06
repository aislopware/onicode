import {
  OrchestratorMcpFailure,
  type ProjectId,
  type SkillsError,
  type ThreadId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import { listSkills, readSkill, skillsTarget } from "../../../skills/listSkills.ts";
import { SkillFetcher } from "../../../skills/SkillFetcher.ts";
import { setSkillEnabled } from "../../../skills/skillSwitches.ts";
import { SkillStore } from "../../../skills/SkillStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { SkillsToolkit } from "./tools.ts";

const failure = (error: SkillsError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-found"
        ? "not_found"
        : error.reason === "slug-taken" || error.reason === "stale-token"
          ? "conflict"
          : error.reason === "io"
            ? "orchestration_error"
            : "invalid_request",
    message: error.message,
  });

/** The thread asked about, else the calling thread, else the project. */
const target = Effect.fn("SkillsToolkit.target")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
}) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId =
    input.threadId ?? (input.projectId === undefined ? scope.thread?.threadId : undefined);
  return yield* skillsTarget({ threadId, projectId: input.projectId });
});

export const layer = McpToolAccess.toLayer(SkillsToolkit, {
  oni_skills_list: McpToolAccess.reads(({ threadId, projectId }) =>
    target({ threadId, projectId }).pipe(
      Effect.flatMap((resolved) => listSkills(resolved)),
      Effect.mapError(failure),
    ),
  ),
  oni_skill_read: McpToolAccess.reads(({ threadId, projectId, name, file }) =>
    target({ threadId, projectId }).pipe(
      Effect.flatMap((resolved) => readSkill({ ...resolved, name, file })),
      Effect.mapError(failure),
    ),
  ),
  oni_skill_search: McpToolAccess.reads(({ query, limit }) =>
    Effect.gen(function* () {
      const fetcher = yield* SkillFetcher;
      const skills = yield* fetcher
        .search(query, Math.min(Math.max(limit ?? 10, 1), 50))
        .pipe(Effect.mapError(failure));
      return { skills };
    }),
  ),
  oni_skill_install: McpToolAccess.writesEnvironment(({ source, ref, confirm, skills, rename }) =>
    Effect.gen(function* () {
      const store = yield* SkillStore;
      if (confirm !== undefined) {
        const result = yield* store
          .install({ token: confirm, skills, rename })
          .pipe(Effect.mapError(failure));
        return { installed: result.installed };
      }
      if (source === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass `source` to preview it, or `confirm` with a preview's token.",
        });
      }
      return { preview: yield* store.preview({ source, ref }).pipe(Effect.mapError(failure)) };
    }),
  ),
  oni_skill_update: McpToolAccess.writesEnvironment(({ slug, apply }) =>
    Effect.gen(function* () {
      const store = yield* SkillStore;
      if (apply !== undefined) {
        yield* store.applyUpdate(slug, apply).pipe(Effect.mapError(failure));
        return { applied: true };
      }
      return { check: yield* store.checkUpdate(slug).pipe(Effect.mapError(failure)) };
    }),
  ),
  oni_skill_delete: McpToolAccess.writesEnvironment(({ slug }) =>
    Effect.gen(function* () {
      yield* (yield* SkillStore).remove(slug).pipe(Effect.mapError(failure));
      return { deleted: slug };
    }),
  ),
  oni_skill_import: McpToolAccess.writesEnvironment(({ path, driver, slug }) =>
    Effect.gen(function* () {
      const result = yield* (yield* SkillStore)
        .importNative({ skillFile: path, driver, slug })
        .pipe(Effect.mapError(failure));
      return { installed: result.installed };
    }),
  ),
  oni_skill_set_enabled: McpToolAccess.writesEnvironment(({ name, enabled, projectId }) =>
    setSkillEnabled({ name, enabled, projectId }).pipe(
      Effect.mapError(() => unavailable()),
      Effect.as({ name, enabled }),
    ),
  ),
});
