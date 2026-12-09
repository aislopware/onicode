import {
  type EnvironmentId,
  type InstructionsChange,
  type ProjectId,
  WS_METHODS,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Whether an environment keeps user instructions; older servers have none. */
export const offersInstructions = (
  config:
    | { readonly environment: { readonly capabilities: { readonly instructions?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.instructions === true;

/** Whether a save of `change.scope` changes what a read of `projectId` returns. */
const changesRead = (change: InstructionsChange, projectId: ProjectId | undefined): boolean =>
  change.scope.type === "environment" || change.scope.projectId === projectId;

interface SeenChanges {
  readonly last: InstructionsChange | undefined;
  readonly count: number;
}

/** The environment's instructions, or a project's with them, and the human save for either. */
export function createInstructionsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:instructions:changes",
    tag: WS_METHODS.instructionsSubscribe,
  });
  // Counts the saves that change one read, so a project's save leaves other projects' reads alone.
  const changedReads = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId | null];
    return Atom.make((get): SeenChanges => {
      const seen = Option.getOrElse(get.self<SeenChanges>(), () => ({
        last: undefined,
        count: 0,
      }));
      const result = get(changes({ environmentId, input: {} }));
      if (!AsyncResult.isSuccess(result)) return seen;
      const change = result.value;
      // The same change comes back when only the result's waiting flag moves.
      return change === seen.last || !changesRead(change, projectId ?? undefined)
        ? seen
        : { last: change, count: seen.count + 1 };
    }).pipe(Atom.withLabel(`environment-data:instructions:changed:${key}`));
  });
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:instructions:read",
    tag: WS_METHODS.instructionsRead,
    // Saves while no editor was open went unheard: read it on every open.
    staleTimeMs: 0,
    // Other clients' saves and approved agent proposals land with no write from this client.
    refreshTrigger: ({ environmentId, input }) =>
      changedReads(JSON.stringify([environmentId, input.projectId ?? null])),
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
    readShared: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:instructions:readShared",
      tag: WS_METHODS.instructionsReadShared,
    }),
    writeShared: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:instructions:writeShared",
      tag: WS_METHODS.instructionsWriteShared,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.scope]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          const projectId: ProjectId | undefined =
            input.scope.type === "repo" ? input.scope.projectId : undefined;
          registry.refresh(
            read({ environmentId, input: projectId === undefined ? {} : { projectId } }),
          );
        }),
    }),
  };
}
