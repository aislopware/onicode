import * as BitwardenDriver from "@onicode/secret-provider-bitwarden/server/driver";
import { builtInSecretProviderDefinitions } from "@onicode/secret-provider-definitions/registry";
import * as OnePasswordDriver from "@onicode/secret-provider-onepassword/server/driver";

/** In the shared registry's order. */
export const BUILT_IN_SECRET_PROVIDER_DRIVER_LIST = [
  OnePasswordDriver.driver,
  BitwardenDriver.driver,
] as const;

export const secretProviderDefinitions = builtInSecretProviderDefinitions;
