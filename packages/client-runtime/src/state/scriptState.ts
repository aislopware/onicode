import { type ServerConfig, WS_METHODS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Whether an environment's scripts save state between runs; older servers keep none. */
export const offersScriptState = (
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
): boolean => config?.environment.capabilities.codeMode === true && config.settings.codeMode;

/**
 * The values, functions and packages a thread's scripts saved, and the MCP servers they may call
 * without asking, on its environment's server.
 */
export function createScriptStateEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread-script-state:read",
    tag: WS_METHODS.threadScriptStateRead,
  });
  return {
    read,
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-script-state:clear",
      tag: WS_METHODS.threadScriptStateClear,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => registry.refresh(read({ environmentId, input }))),
    }),
    /** `/mcp`'s `revoke-thread-allow`, so every provider has a way to see and undo the allow. */
    revokeServerAllow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-script-state:revoke-server-allow",
      tag: WS_METHODS.providerSessionMcpServerAction,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(read({ environmentId, input: { threadId: input.threadId } })),
        ),
    }),
  };
}
