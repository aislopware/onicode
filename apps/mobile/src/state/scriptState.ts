import { useAtomValue } from "@effect/atom-react";
import {
  createScriptStateEnvironmentAtoms,
  offersScriptState,
} from "@onicode/client-runtime/state/scriptState";
import type { EnvironmentId } from "@onicode/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const scriptStateEnvironment = createScriptStateEnvironmentAtoms(connectionAtomRuntime);

/** Whether `environmentId` saves script state and this app may clear it. */
export function useCanClearScriptState(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(scriptStateEnvironment.clear.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted && environmentId !== null && offersScriptState(configs.get(environmentId)),
  );
}
