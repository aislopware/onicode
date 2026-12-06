import { type ScopedThreadRef, WS_METHODS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Whether an environment keeps script state; older servers keep none. Not an older server's
 * code-mode setting: state and server allows outlive it, so they stay in view to clear and revoke.
 */
export const offersScriptState = (
  config:
    | { readonly environment: { readonly capabilities: { readonly codeMode?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.codeMode === true;

interface ScriptStateShell {
  readonly latestRun: { readonly runId: string; readonly status: string } | null;
}

/**
 * Changes when the thread's latest run waits on a card, goes on after it, or ends: when an allow
 * was just given or a script just saved values. Other shell changes leave it alone.
 */
export const scriptStateRefreshSignal = (shell: ScriptStateShell | null): string | null =>
  shell?.latestRun == null ? null : `${shell.latestRun.runId}:${shell.latestRun.status}`;

/**
 * The values, functions and packages a thread's scripts saved, and the MCP servers they may call
 * without asking, on its environment's server. An open read follows the thread's runs.
 */
export function createScriptStateEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ScriptStateShell | null>,
) {
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread-script-state:read",
    tag: WS_METHODS.threadScriptStateRead,
    refreshTrigger: ({ environmentId, input }) =>
      Atom.map(
        threadShellAtom({ environmentId, threadId: input.threadId }),
        scriptStateRefreshSignal,
      ),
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
