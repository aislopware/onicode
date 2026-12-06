import {
  createScriptStateEnvironmentAtoms,
  offersScriptState,
} from "@onicode/client-runtime/state/scriptState";
import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentThreadShells } from "./threads";

export const scriptStateEnvironment = createScriptStateEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.threadShellAtom,
);

/** Whether `environmentId` saves script state and this client may clear it. */
export const canClearScriptStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      offersScriptState(get(environmentPresentations.serverConfigsAtom).get(environmentId)) &&
      get(scriptStateEnvironment.clear.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`script-state:clearable:${environmentId}`)),
);

export function readCanClearScriptState(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canClearScriptStateAtom(environmentId));
}
