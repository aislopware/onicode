import { createMemoryEnvironmentAtoms } from "@onicode/client-runtime/state/memory";
import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

/** Whether this environment keeps Onicode memory. */
export const memoryOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(true).pipe(Atom.withLabel(`memory:offered:${environmentId}`)),
);

/** True when the server configuration is loaded and `memory.tidy` can run on demand. */
export const memoryTidyOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(environmentPresentations.serverConfigsAtom).has(environmentId)).pipe(
    Atom.withLabel(`memory:tidy-offered:${environmentId}`),
  ),
);
