import { EnvironmentId } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget } from "./model.ts";
import {
  makePullRequestRoutingPermissions,
  PullRequestRoutingPermissions,
} from "./pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { makeFakePlatform } from "../../testkit/FakePlatform.ts";

const makeBearerRegistration = (input: {
  readonly environmentId: EnvironmentId;
  readonly connectionId: string;
  readonly url: string;
  readonly token: string;
}) =>
  new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      connectionId: input.connectionId,
      environmentId: input.environmentId,
      label: "Test Host",
    }),
    profile: new BearerConnectionProfile({
      connectionId: input.connectionId,
      environmentId: input.environmentId,
      label: "Test Host",
      httpBaseUrl: input.url,
      wsBaseUrl: input.url.replace(/^https:/, "wss:"),
    }),
    credential: new BearerConnectionCredential({
      token: input.token,
    }),
  });

const makeRegistry = Effect.gen(function* () {
  const platform = yield* makeFakePlatform();
  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        platform.makeLayer(),
        Layer.succeed(
          Persistence.EnvironmentOwnedDataCleanup,
          Persistence.EnvironmentOwnedDataCleanup.of({ clear: () => Effect.void }),
        ),
        Layer.effect(
          PullRequestRoutingPermissions,
          makePullRequestRoutingPermissions({
            read: Effect.sync(() => platform.storage.prRoutingPermissions),
            write: (next) =>
              Effect.sync(() => {
                platform.storage.prRoutingPermissions = next;
              }),
          }),
        ),
        Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: () => Effect.never,
            preflight: () => Effect.succeed("unchecked"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        ),
      ),
    ),
  );
  return yield* EnvironmentRegistry.EnvironmentRegistry.pipe(Effect.provide(layer));
});

const supervisorConnectionIdStream = Stream.unwrap(
  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
    Effect.map((supervisor) =>
      Stream.make(
        supervisor.target._tag === "BearerConnectionTarget"
          ? `target:${supervisor.target.connectionId}`
          : `target:${supervisor.target._tag}`,
      ).pipe(Stream.concat(Stream.never)),
    ),
  ),
);

describe("EnvironmentRegistry.followStream", () => {
  it.effect(
    "does not run onRemoved when replacing a supervisor on route addition or reorder, and runs it on removal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* makeRegistry;
          const environmentId = EnvironmentId.make("env-replace");
          const route1 = "bearer:env-replace:route-1";
          const route2 = "bearer:env-replace:route-2";

          yield* registry.register(
            makeBearerRegistration({
              environmentId,
              connectionId: route1,
              url: "https://route-1.example.test",
              token: "tok-1",
            }),
          );

          const observed = yield* Queue.unbounded<string>();
          let removedRuns = 0;
          const follower = yield* registry
            .followStream(environmentId, supervisorConnectionIdStream, {
              onRemoved: Stream.fromEffect(
                Effect.sync(() => {
                  removedRuns += 1;
                  return "removed";
                }),
              ),
            })
            .pipe(
              Stream.runForEach((value) => Queue.offer(observed, value)),
              Effect.forkScoped,
            );

          expect(yield* Queue.take(observed)).toBe(`target:${route1}`);

          // Adding a second route replaces the supervisor in place (route2 becomes primary) without removing the environment.
          yield* registry.register(
            makeBearerRegistration({
              environmentId,
              connectionId: route2,
              url: "https://route-2.example.test",
              token: "tok-2",
            }),
          );
          expect(yield* Queue.take(observed)).toBe(`target:${route2}`);
          expect(removedRuns).toBe(0);

          // Reordering routes replaces the supervisor again with route1 primary.
          yield* registry.reorderRoutes(environmentId, [route1, route2]);
          expect(yield* Queue.take(observed)).toBe(`target:${route1}`);
          expect(removedRuns).toBe(0);

          // Removing the environment triggers onRemoved once.
          yield* registry.remove(environmentId);
          expect(yield* Queue.take(observed)).toBe("removed");
          expect(removedRuns).toBe(1);

          yield* Fiber.interrupt(follower);
        }),
      ),
  );

  it.effect(
    "still runs onRemoved to completion before the replacement supervisor after a rapid remove and re-add",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* makeRegistry;
          const environmentId = EnvironmentId.make("env-rapid-readd");
          const route1 = "bearer:env-rapid-readd:route-1";
          const route2 = "bearer:env-rapid-readd:route-2";
          const route3 = "bearer:env-rapid-readd:route-3";

          yield* registry.register(
            makeBearerRegistration({
              environmentId,
              connectionId: route1,
              url: "https://rapid-1.example.test",
              token: "tok-1",
            }),
          );

          const observed = yield* Queue.unbounded<string>();
          const firstResetStarted = yield* Deferred.make<void>();
          const holdFirstReset = yield* Deferred.make<void>();
          let resetStarts = 0;
          let resetCompletions = 0;

          const follower = yield* registry
            .followStream(environmentId, supervisorConnectionIdStream, {
              onRemoved: Stream.fromEffect(
                Effect.gen(function* () {
                  resetStarts += 1;
                  if (resetStarts === 1) {
                    yield* Deferred.succeed(firstResetStarted, undefined);
                    yield* Deferred.await(holdFirstReset);
                  }
                  resetCompletions += 1;
                  return "removed";
                }),
              ),
            })
            .pipe(
              Stream.runForEach((value) => Queue.offer(observed, value)),
              Effect.forkScoped,
            );

          expect(yield* Queue.take(observed)).toBe(`target:${route1}`);

          // Remove the environment and pause onRemoved mid-flight so the re-add interrupts it.
          yield* registry.remove(environmentId);
          yield* Deferred.await(firstResetStarted);

          yield* registry.register(
            makeBearerRegistration({
              environmentId,
              connectionId: route2,
              url: "https://rapid-2.example.test",
              token: "tok-2",
            }),
          );

          expect(yield* Queue.take(observed)).toBe("removed");
          expect(yield* Queue.take(observed)).toBe(`target:${route2}`);
          expect(resetStarts).toBe(2);
          expect(resetCompletions).toBe(1);

          // After onRemoved completes, a subsequent supervisor replacement does not re-run it.
          yield* registry.register(
            makeBearerRegistration({
              environmentId,
              connectionId: route3,
              url: "https://rapid-3.example.test",
              token: "tok-3",
            }),
          );
          expect(yield* Queue.take(observed)).toBe(`target:${route3}`);
          yield* registry.reorderRoutes(environmentId, [route2, route3]);
          expect(yield* Queue.take(observed)).toBe(`target:${route2}`);
          expect(resetCompletions).toBe(1);

          yield* Fiber.interrupt(follower);
        }),
      ),
  );

  it.effect("does not run onRemoved before an environment has ever been registered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const environmentId = EnvironmentId.make("env-unregistered");
        const route1 = "bearer:env-unregistered:route-1";
        const observed = yield* Queue.unbounded<string>();
        let removedRuns = 0;

        const follower = yield* registry
          .followStream(environmentId, supervisorConnectionIdStream, {
            onRemoved: Stream.fromEffect(
              Effect.sync(() => {
                removedRuns += 1;
                return "removed";
              }),
            ),
          })
          .pipe(
            Stream.runForEach((value) => Queue.offer(observed, value)),
            // Start synchronously so switchMap's pump fiber is queued first; one yieldNow then
            // deterministically drives the initial missing-entry None through switchMap before register().
            Effect.forkScoped({ startImmediately: true }),
          );

        yield* Effect.yieldNow;
        expect(removedRuns).toBe(0);

        yield* registry.register(
          makeBearerRegistration({
            environmentId,
            connectionId: route1,
            url: "https://unregistered-1.example.test",
            token: "tok-1",
          }),
        );

        expect(yield* Queue.take(observed)).toBe(`target:${route1}`);
        expect(removedRuns).toBe(0);

        yield* Fiber.interrupt(follower);
      }),
    ),
  );
});
