import { useAtomValue } from "@effect/atom-react";
import {
  createInstructionsEnvironmentAtoms,
  offersInstructions,
} from "@onicode/client-runtime/state/instructions";
import type { EnvironmentId } from "@onicode/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const instructionsEnvironment = createInstructionsEnvironmentAtoms(connectionAtomRuntime);

/** Whether `environmentId` keeps instructions and this app may read and change them. */
export function useCanManageInstructions(environmentId: EnvironmentId | null): boolean {
  const offered = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => environmentId !== null && offersInstructions(configs.get(environmentId)),
  );
  const permitted = useAtomValue(instructionsEnvironment.write.permissionAtom(environmentId));
  return offered && permitted;
}
