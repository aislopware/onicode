import { ClientCapabilities } from "@onicode/client-runtime/platform";
import { makeEnvironmentHttpApiClient } from "@onicode/client-runtime/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { APP_VERSION } from "../../branding";
import { resolvePrimaryEnvironmentHttpUrl } from "./target";

type PrimaryEnvironmentHttpApiClient = Effect.Success<
  ReturnType<typeof makeEnvironmentHttpApiClient>
>;

export interface PrimaryEnvironmentHttpClient {
  readonly PrimaryEnvironmentHttpClient: unique symbol;
}

export const PrimaryEnvironmentHttpClient: Context.Service<
  PrimaryEnvironmentHttpClient,
  PrimaryEnvironmentHttpApiClient
> = Context.Service("@onicode/web/environments/primary/httpClient/PrimaryEnvironmentHttpClient");

const make = Effect.suspend(() =>
  makeEnvironmentHttpApiClient(resolvePrimaryEnvironmentHttpUrl("/")).pipe(
    Effect.provideService(ClientCapabilities.ClientAppVersion, APP_VERSION),
  ),
);

export const layer = Layer.effect(PrimaryEnvironmentHttpClient, make);
