import { createMemoryEnvironmentAtoms } from "@onicode/client-runtime/state/memory";

import { connectionAtomRuntime } from "../connection/runtime";
import { instructionsEnvironment } from "./instructions";

export const memoryEnvironment = createMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  instructionsEnvironment.read,
);
