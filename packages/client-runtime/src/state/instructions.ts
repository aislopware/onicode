import { type ProjectId, WS_METHODS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Whether an environment keeps user instructions; older servers have none. */
export const offersInstructions = (
  config:
    | { readonly environment: { readonly capabilities: { readonly instructions?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.instructions === true;

/** The environment's instructions, or a project's with them, and the human save for either. */
export function createInstructionsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:instructions:read",
    tag: WS_METHODS.instructionsRead,
    // An approved agent proposal changes it with no write from this client: read it on every open.
    staleTimeMs: 0,
  });
  return {
    read,
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:instructions:write",
      tag: WS_METHODS.instructionsWrite,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.scope]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          const projectId: ProjectId | undefined =
            input.scope.type === "project" ? input.scope.projectId : undefined;
          registry.refresh(
            read({ environmentId, input: projectId === undefined ? {} : { projectId } }),
          );
        }),
    }),
  };
}
