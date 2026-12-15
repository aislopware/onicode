import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as ExpoCrypto from "expo-crypto";

import { ClientCapabilities } from "@onicode/client-runtime/platform";
import { layerRemoteHttpClient } from "@onicode/client-runtime/rpc";
import Constants from "expo-constants";

import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { isProtectedDataAvailableSync, whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerHttpClient = layerRemoteHttpClient(fetch);
const layerClientAppVersion = Layer.succeed(
  ClientCapabilities.ClientAppVersion,
  Constants.expoConfig?.version ?? "0.0.0",
);

// Hermes has no WebCrypto, so Effect's own SecureRandom layer cannot run here.
const layerSecureRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make(ExpoCrypto.getRandomBytes),
);

type RuntimeLayerSource =
  | typeof layerSecureRandom
  | typeof NativeWebSocket.layer
  | typeof layerHttpClient
  | typeof layerClientAppVersion
  | typeof Persistence.layer;

const layerRuntime = Layer.mergeAll(
  layerSecureRandom,
  NativeWebSocket.layer,
  layerClientAppVersion,
).pipe(
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(
    Layer.effectDiscard(
      Effect.suspend(() =>
        isProtectedDataAvailableSync() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
      ),
    ),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
