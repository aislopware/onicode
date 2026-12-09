import {
  createMemoryEnvironmentAtoms,
  offersMemory,
  offersMemoryTidy,
} from "@onicode/client-runtime/state/memory";
import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { instructionsEnvironment } from "./instructions";
import { environmentPresentations } from "./presentation";

export const memoryEnvironment = createMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  instructionsEnvironment.read,
);

/** False only for a connected server too old to keep memory; unknown until it connects. */
export const memoryOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return config === undefined || offersMemory(config);
  }).pipe(Atom.withLabel(`memory:offered:${environmentId}`)),
);

/** True when the server advertises `memory.tidy` for on-demand consolidation runs. */
export const memoryTidyOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return config !== undefined && offersMemoryTidy(config);
  }).pipe(Atom.withLabel(`memory:tidy-offered:${environmentId}`)),
);
