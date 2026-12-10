import {
  makeLocalApi,
  makeWhoisCache,
  TailscaleLocalApi,
  TailscaleWhoisCache,
} from "@onicode/tailscale/localApi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AdbPorts } from "./AdbPorts.ts";
import { AgentDeviceProxy } from "./AgentDeviceProxy.ts";
import { AgentRegistry } from "./AgentRegistry.ts";
import { AgentSession } from "./AgentSession.ts";
import { Audit } from "./Audit.ts";
import { AuditShipper } from "./AuditShipper.ts";
import { DispatchWake } from "./DispatchWake.ts";
import { EventBus } from "./EventBus.ts";
import * as FarmDb from "./FarmDb.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HandoverTokens } from "./HandoverTokens.ts";
import { HubConfig } from "./HubConfig.ts";
import { HubServer } from "./HubServer.ts";
import { Idempotency } from "./Idempotency.ts";
import { FarmAuth } from "./Identity.ts";
import { LeaseAllocator } from "./LeaseAllocator.ts";
import { LeaseLifecycle } from "./LeaseLifecycle.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { StreamBroker } from "./StreamBroker.ts";
import { StreamRelays } from "./StreamRelays.ts";
import { UnifiedAgentDevice } from "./UnifiedAgentDevice.ts";
import { UnifiedSessions } from "./UnifiedSessions.ts";

/** Builds the Tailscale WhoIs cache honoring `HubConfig.tailscaleSocket` when set. */
export const TailscaleWhoisFromConfigLayer = Layer.effect(
  TailscaleWhoisCache,
  Effect.gen(function* () {
    const config = yield* HubConfig;
    const localApi = makeLocalApi(
      config.tailscaleSocket === undefined
        ? {}
        : { transport: { _tag: "unix", socketPath: config.tailscaleSocket } },
    );
    return yield* makeWhoisCache().pipe(Effect.provideService(TailscaleLocalApi, localApi));
  }),
);

/**
 * Zero-socket core hub services (requires `HubConfig`, `SqlClient`, and `TailscaleWhoisCache`).
 * Omits background sweeper, ADB TCP listeners, and VictoriaLogs worker so deterministic tests
 * using `TestClock` drive expiration and shipping explicitly.
 */
export const coreLayer = (() => {
  const layer0 = Layer.mergeAll(
    FarmMetrics.layer,
    EventBus.layer,
    DispatchWake.layer,
    UnifiedSessions.layer,
    LeaseStore.layer,
  );

  const layer1 = Layer.mergeAll(
    Audit.layer,
    HandoverTokens.layer,
    Idempotency.layer,
    LeaseSignals.layer,
  ).pipe(Layer.provideMerge(layer0));

  const layer2 = Layer.mergeAll(FarmAuth.layer, AgentRegistry.layer).pipe(
    Layer.provideMerge(layer1),
  );

  const layer3 = Layer.mergeAll(
    StreamBroker.layer,
    AgentSession.layer,
    LeaseLifecycle.layer,
    AuditShipper.layer,
  ).pipe(Layer.provideMerge(layer2));

  const layer4 = Layer.mergeAll(
    LeaseAllocator.layer,
    AgentDeviceProxy.layer,
    StreamRelays.layer,
  ).pipe(Layer.provideMerge(layer3));

  return UnifiedAgentDevice.layer.pipe(Layer.provideMerge(layer4));
})();

/**
 * Full live hub layer for production: opens SQLite from `HubConfig.db`, builds Tailscale WhoIs,
 * starts the HTTP/WS/PROXY/metrics server, ADB listeners, expiry sweeper, and VictoriaLogs worker.
 */
export const liveLayer = Layer.unwrap(
  Effect.map(HubConfig, (config) => {
    const base = Layer.mergeAll(FarmDb.layer(config.db), TailscaleWhoisFromConfigLayer);
    const core = coreLayer.pipe(Layer.provideMerge(base));
    const runtime = Layer.mergeAll(
      HubServer.layer,
      AdbPorts.layer,
      LeaseLifecycle.sweeperLayer,
      AuditShipper.workerLayer,
    ).pipe(Layer.provideMerge(core));
    return runtime;
  }),
);
