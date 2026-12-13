import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { canFollowDepartedThread, createEnvironmentCatalogAtoms } from "./connections.ts";

const ENVIRONMENT_ID = EnvironmentId.make("catalog-environment");

const connectionState = (
  overrides: Partial<SupervisorConnectionState>,
): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  ...overrides,
});

const makeCatalogHarness = Effect.fn("TestCatalog.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make(
    connectionState({ phase: "connected", attempt: 1, generation: 1 }),
  );
  const session = yield* SubscriptionRef.make(Option.some({} as RpcSession.RpcSession));
  const supervisor = {
    state,
    session,
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const catalog = createEnvironmentCatalogAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
  );
  const atom = catalog.sessionGenerationAtom(ENVIRONMENT_ID);
  const atoms = AtomRegistry.make();
  const unmount = atoms.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      atoms.dispose();
    }),
  );
  yield* Effect.yieldNow;
  /** Moves the supervisor to `next`, with a new session object when one is established. */
  const generationAfter = (
    next: SupervisorConnectionState,
    nextSession: Option.Option<RpcSession.RpcSession> = Option.none(),
  ) =>
    SubscriptionRef.set(session, nextSession).pipe(
      Effect.andThen(SubscriptionRef.set(state, next)),
      Effect.andThen(Effect.yieldNow),
      Effect.map(() => atoms.get(atom)),
    );
  return { generation: () => atoms.get(atom), generationAfter };
});

const lastFailure = new ConnectionTransientError({ reason: "transport", detail: "Down." });
const newSession = () => Option.some({} as RpcSession.RpcSession);

describe("environment catalog atoms", () => {
  it.effect("changes the session generation only when a new session comes up", () =>
    Effect.gen(function* () {
      const { generation, generationAfter } = yield* makeCatalogHarness();
      const first = generation();
      // A retry reports the generation it is attempting before it is established.
      expect(
        yield* generationAfter(
          connectionState({ phase: "connecting", stage: "opening", generation: 2, lastFailure }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "backoff", generation: 1, lastFailure, retryAt: 1 }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "connected", attempt: 2, generation: 2 }),
          newSession(),
        ),
      ).not.toBe(first);
    }),
  );

  it.effect(
    "refuses to follow a departed thread before catalog hydration and stays off for disabled machines once hydrated",
    () =>
      Effect.gen(function* () {
        const disabledId = EnvironmentId.make("env-disabled");
        const enabledId = EnvironmentId.make("env-enabled");
        const unknownId = EnvironmentId.make("env-unknown");
        const hydrateGate = yield* Deferred.make<void>();
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(
          new Map([
            [disabledId, { enabled: false } as ConnectionCatalogEntry],
            [enabledId, { enabled: true } as ConnectionCatalogEntry],
          ]),
        );
        const registryLayer = Layer.effect(
          EnvironmentRegistry.EnvironmentRegistry,
          Deferred.await(hydrateGate).pipe(
            Effect.as(
              EnvironmentRegistry.EnvironmentRegistry.of({
                entries,
              } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            ),
          ),
        );
        const catalog = createEnvironmentCatalogAtoms(Atom.runtime(registryLayer));
        const atoms = AtomRegistry.make();
        const unmount = atoms.mount(catalog.catalogValueAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmount();
            atoms.dispose();
          }),
        );
        yield* Effect.yieldNow;

        // Before the catalog stream hydrates, catalogValueAtom is not ready so no departed thread follows.
        const initial = atoms.get(catalog.catalogValueAtom);
        expect(initial.isReady).toBe(false);
        expect(canFollowDepartedThread(initial, disabledId)).toBe(false);
        expect(canFollowDepartedThread(initial, enabledId)).toBe(false);
        expect(canFollowDepartedThread(initial, unknownId)).toBe(false);

        yield* Deferred.succeed(hydrateGate, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const hydrated = atoms.get(catalog.catalogValueAtom);
        expect(hydrated.isReady).toBe(true);
        expect(canFollowDepartedThread(hydrated, disabledId)).toBe(false);
        expect(canFollowDepartedThread(hydrated, enabledId)).toBe(true);
        expect(canFollowDepartedThread(hydrated, unknownId)).toBe(true);
      }),
  );
});
