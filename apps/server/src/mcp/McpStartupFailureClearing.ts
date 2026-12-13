import type { ServerSettings as ServerSettingsValue } from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import { isAgentMcpServerOff, isOniMcpServer } from "@onicode/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

function shouldClearStartupFailureOnSettingsChange(
  before: ServerSettingsValue | undefined,
  current: ServerSettingsValue,
  failure: Pick<McpProviderSessions.StartupFailure, "name" | "definedBy" | "projectId">,
): boolean {
  const { name, definedBy, projectId } = failure;
  if (definedBy === "agent") {
    return isAgentMcpServerOff(current, name) || isOniMcpServer(current, name, projectId);
  }
  if (before === undefined) return false;
  const config = (value: ServerSettingsValue) =>
    projectId === null
      ? value.mcpServers[name]
      : value.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return JSON.stringify(config(before)) !== JSON.stringify(config(current));
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    // A removed or disabled server won't start again to report recovery.
    const changes = yield* settings.subscribeChanges;
    let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    yield* changes.pipe(
      Stream.runForEach((current) => {
        const before = previous;
        previous = current;
        return sessions.clearStartupFailures((failure) =>
          shouldClearStartupFailureOnSettingsChange(before, current, failure),
        );
      }),
      Effect.forkScoped,
    );
  }),
);
