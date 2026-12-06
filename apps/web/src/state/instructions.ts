import {
  createInstructionsEnvironmentAtoms,
  offersInstructions,
} from "@onicode/client-runtime/state/instructions";
import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const instructionsEnvironment = createInstructionsEnvironmentAtoms(connectionAtomRuntime);

export type InstructionsAvailability = "connecting" | "unsupported" | "forbidden" | "available";

/** Whether this client can read and save `environmentId`'s instructions, and why not. */
export const instructionsAvailabilityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): InstructionsAvailability => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    if (!config) return "connecting";
    if (!offersInstructions(config)) return "unsupported";
    return get(instructionsEnvironment.write.permissionAtom(environmentId))
      ? "available"
      : "forbidden";
  }).pipe(Atom.withLabel(`instructions:availability:${environmentId}`)),
);
