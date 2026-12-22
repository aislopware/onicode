import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

/** Guests arrive through T3 Connect, which Onicode ships without. */
const NEVER_ATOM = Atom.make(false).pipe(Atom.withLabel("guest-share:available"));
export const canShareWithGuestAtom = (_environmentId: EnvironmentId) => NEVER_ATOM;
