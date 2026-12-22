import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@onicode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import { providerAccountIdentityKey } from "@onicode/shared/providerPools";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as PoolHealthTracker from "./PoolHealthTracker.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const makeTestProvider = (instanceId: string, email: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", type: "oauth", label: email },
  checkedAt: "2026-12-16T00:00:00.000Z",
  models: [
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
});

it.effect(
  "projects live PoolHealthTracker marks onto ServerProvider snapshots and streamChanges",
  () =>
    Effect.gen(function* () {
      const provider = makeTestProvider("antigravity-3", "family@example.com");
      const identityKey = providerAccountIdentityKey(provider);
      const changes = yield* PubSub.unbounded<void>();
      const snapshotChanges = yield* PubSub.unbounded<ServerProvider>();
      const instance = {
        instanceId: provider.instanceId,
        driverKind: provider.driver,
        snapshot: {
          getSnapshot: Effect.succeed(provider),
          refresh: Effect.succeed(provider),
          streamChanges: Stream.fromPubSub(snapshotChanges),
        },
      };
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));

      const trackerLayer = PoolHealthTracker.layer;
      const services = yield* Layer.build(
        Layer.mergeAll(ProviderRegistry.layer, trackerLayer).pipe(
          Layer.provide(trackerLayer),
          Layer.provide(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: (id) =>
                Effect.succeed(id === provider.instanceId ? (instance as never) : undefined),
              listInstances: Effect.succeed([instance as never]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.fromPubSub(changes),
              subscribeChanges: PubSub.subscribe(changes),
            }),
          ),
          Layer.provide(
            Layer.succeed(
              ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
              ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator.of({
                reconcile: () => Effect.void,
                reloadSecrets: () => Effect.void,
                rebuild: () => Effect.void,
                applySecret: () => Effect.succeed([]),
              }),
            ),
          ),
          Layer.provide(ModelManifest.layerTest),
          Layer.provide(ProviderLatestVersions.layer),
          Layer.provide(ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS)),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "oni-provider-registry-pool-health-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ).pipe(Scope.provide(scope));

      yield* Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const tracker = yield* PoolHealthTracker.PoolHealthTracker;

        const initial = yield* registry.getProviders;
        assert.strictEqual(initial[0]?.poolHealth, undefined);

        const updates = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
        const streamFiber = yield* registry.streamChanges.pipe(
          Stream.runForEach((snapshot) => Queue.offer(updates, snapshot)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const nowMs = yield* Clock.currentTimeMillis;
        yield* tracker.recordFailure({
          identityKey,
          driver: provider.driver,
          scope: "gemini",
          kind: "quota_hard",
          resetAtMs: nowMs + 600_000,
        });

        const closedEvent = yield* Queue.take(updates);
        assert.strictEqual(closedEvent[0]?.poolHealth?.[0]?.state, "closed");
        assert.strictEqual(closedEvent[0]?.poolHealth?.[0]?.kind, "quota_hard");

        const currentClosed = yield* registry.getProviders;
        assert.strictEqual(currentClosed[0]?.poolHealth?.[0]?.state, "closed");

        yield* tracker.transitionToUnproven({ identityKey, scope: "gemini" });
        const unprovenEvent = yield* Queue.take(updates);
        assert.strictEqual(unprovenEvent[0]?.poolHealth?.[0]?.state, "unproven");

        const canaryToken = "canary-test-1";
        const claimed = yield* tracker.tryClaimCanary({
          identityKey,
          scope: "gemini",
          token: canaryToken,
        });
        assert.isTrue(claimed);
        yield* tracker.recordFirstOutput({
          identityKey,
          scope: "gemini",
          token: canaryToken,
          runStartedAtMs: nowMs + 1_000,
        });

        const reopenedEvent = yield* Queue.take(updates);
        assert.strictEqual(reopenedEvent[0]?.poolHealth, undefined);

        yield* Fiber.interrupt(streamFiber);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped),
);
