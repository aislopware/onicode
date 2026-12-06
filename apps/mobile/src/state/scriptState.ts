import { useAtomValue } from "@effect/atom-react";
import {
  createScriptStateEnvironmentAtoms,
  offersScriptState,
} from "@onicode/client-runtime/state/scriptState";
import type { EnvironmentId } from "@onicode/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";
import { environmentThreadShells } from "./threads";

export const scriptStateEnvironment = createScriptStateEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.threadShellAtom,
);

/** Whether `environmentId` saves script state, so its threads have some to show. */
export function useOffersScriptState(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) => environmentId !== null && offersScriptState(configs.get(environmentId)),
  );
}

/** Whether `environmentId` saves script state and this app may clear it. */
export function useCanClearScriptState(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(scriptStateEnvironment.clear.permissionAtom(environmentId));
  return useOffersScriptState(environmentId) && permitted;
}
