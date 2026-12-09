import * as SecretResolverCore from "@onicode/secret-provider-core/server/SecretResolver";
import type { ServerSettings } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";
import * as Settings from "../serverSettings.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const serverConfig = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerConfig.ServerConfig),
    );
    return SecretResolverCore.layer({
      drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
      secretProviders: serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.secretProviders),
        Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
      ),
      ...(serverConfig === undefined ? {} : { appDataDir: serverConfig.secretsDir }),
    });
  }),
);
