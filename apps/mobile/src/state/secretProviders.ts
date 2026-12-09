import {
  createSecretProvidersEnvironmentAtoms,
  offersSecretProviderLifecycle,
} from "@onicode/client-runtime/state/secret-providers";

import { connectionAtomRuntime } from "../connection/runtime";

export { offersSecretProviderLifecycle };

export const secretProvidersEnvironment =
  createSecretProvidersEnvironmentAtoms(connectionAtomRuntime);
