import { OrchestratorMcpFailure } from "@onicode/contracts";
import { THEME_GUIDE } from "@onicode/shared/themeCss";
import { BUILT_IN_THEME_ID } from "@onicode/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import * as EnvironmentTheme from "../../../environmentTheme.ts";
import * as ProfileSyncService from "../../../profileSync/ProfileSyncService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { ThemeToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ThemeToolkit, {
  oni_theme_read: McpToolAccess.reads(({ themeId }) =>
    Effect.gen(function* () {
      const themes = yield* EnvironmentTheme.EnvironmentThemeService;
      const {
        current,
        themesDir,
        themes: published,
        theme,
      } = yield* themes.read(themeId).pipe(
        Effect.catchTags({
          EnvironmentThemeRefusedError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          ServerSettingsError: () => Effect.fail(unavailable()),
        }),
      );
      return {
        current,
        builtIn: [BUILT_IN_THEME_ID],
        published: published.map(({ id, name, css, background }) => ({
          id,
          name,
          hasCss: Boolean(css),
          hasBackground: background !== undefined,
        })),
        ...(theme === undefined ? {} : { theme: Struct.omit(theme, ["id", "background"]) }),
        themesDir,
        guide: THEME_GUIDE,
      };
    }),
  ),
  oni_theme_set: McpToolAccess.writesEnvironment(({ themeId, theme, appearance }, check) =>
    Effect.gen(function* () {
      const input =
        themeId !== undefined
          ? { themeId, theme, appearance }
          : theme === undefined && appearance !== undefined
            ? { appearance }
            : undefined;
      if (input === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.",
        });
      }
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const themes = yield* EnvironmentTheme.EnvironmentThemeService;
      const set = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        yield* themes.apply(input).pipe(
          Effect.catchTags({
            EnvironmentThemeRefusedError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
              ),
            EnvironmentThemeNotSelectedError: () => Effect.fail(unavailable()),
          }),
        );
        const profileSyncOpt = yield* Effect.serviceOption(ProfileSyncService.ProfileSyncService);
        const serverSettingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
        if (Option.isSome(profileSyncOpt) && Option.isSome(serverSettingsOpt)) {
          const changedKeys = new Set<string>();
          if (themeId !== undefined) {
            changedKeys.add("defaultTheme");
            changedKeys.add("defaultThemeSetAt");
          }
          if (appearance !== undefined) {
            changedKeys.add("defaultAppearance");
            changedKeys.add("defaultAppearanceSetAt");
          }
          if (changedKeys.size > 0) {
            const currentSettings = yield* serverSettingsOpt.value.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            if (currentSettings !== null) {
              yield* profileSyncOpt.value
                .publishLocalSettingsChange({
                  userSettings: currentSettings,
                  explicitlyChangedKeys: changedKeys,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Failed to publish MCP theme default update to profile sync",
                      {
                        error,
                      },
                    ),
                  ),
                );
            }
          }
        }
        return {
          ...(themeId === undefined ? {} : { themeId }),
          ...(appearance === undefined ? {} : { appearance }),
          published: theme !== undefined,
        };
      });
      return yield* scope.thread === undefined
        ? set
        : executor.withLock(scope.thread.threadId, set);
    }),
  ),
});
