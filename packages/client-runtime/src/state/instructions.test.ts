import { expect, it } from "@effect/vitest";
import {
  type AgentInstructionsScope,
  EnvironmentId,
  type InstructionsChange,
  type InstructionsReadInput,
  type InstructionsReadResult,
  ProjectId,
  WS_METHODS,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createInstructionsEnvironmentAtoms } from "./instructions.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("instructions-environment"),
  label: "Instructions environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const entry = (scope: AgentInstructionsScope, text: string) => ({
  scope,
  text,
  updatedAt: null,
  bytes: text.length,
});

it.effect("reads again when another client saves the scope it shows, and only then", () =>
  Effect.gen(function* () {
    const [one, two] = [ProjectId.make("project-one"), ProjectId.make("project-two")];
    const saved = new Map<string, string>([
      ["environment", "Use pnpm."],
      [one, "Be brief."],
      [two, "Be loud."],
    ]);
    const reads = new Map<string, number>();
    const events = yield* Queue.unbounded<InstructionsChange>();
    const client = {
      [WS_METHODS.instructionsRead]: (input: InstructionsReadInput) =>
        Effect.sync((): InstructionsReadResult => {
          const key = input.projectId ?? "environment";
          reads.set(key, (reads.get(key) ?? 0) + 1);
          const environment = entry({ type: "environment" }, saved.get("environment") ?? "");
          return input.projectId === undefined
            ? { environment, warnBytes: 100 }
            : {
                environment,
                project: entry(
                  { type: "project", projectId: input.projectId },
                  saved.get(input.projectId) ?? "",
                ),
                warnBytes: 100,
              };
        }),
      [WS_METHODS.instructionsSubscribe]: () => Stream.fromQueue(events),
    } as unknown as WsRpcProtocolClient;
    const session = { client } as RpcSession;
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
      closed: Effect.never,
    });
    const environments = EnvironmentRegistry.EnvironmentRegistry.of({
      run: (_environmentId, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      followStream: (_environmentId, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const runtime = Atom.runtime(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
    );
    const atoms = createInstructionsEnvironmentAtoms(runtime);
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const environmentId = TARGET.environmentId;
    const shown = {
      environment: atoms.read({ environmentId, input: {} }),
      one: atoms.read({ environmentId, input: { projectId: one } }),
      two: atoms.read({ environmentId, input: { projectId: two } }),
    };
    for (const atom of Object.values(shown)) {
      const unmount = registry.mount(atom);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
    }
    const settled = (
      atom: (typeof shown)[keyof typeof shown],
      until: (result: InstructionsReadResult) => boolean,
    ) =>
      AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(
          (result) => AsyncResult.isSuccess(result) && !result.waiting && until(result.value),
        ),
        Stream.runHead,
      );
    for (const atom of Object.values(shown)) yield* settled(atom, () => true);

    saved.set(one, "Be terse.");
    yield* Queue.offer(events, { scope: { type: "project", projectId: one } });
    yield* settled(shown.one, (result) => result.project?.text === "Be terse.");

    saved.set("environment", "Use bun.");
    yield* Queue.offer(events, { scope: { type: "environment" } });
    for (const atom of Object.values(shown)) {
      yield* settled(atom, (result) => result.environment.text === "Use bun.");
    }

    // Project one's save read only project one again; the environment's save read every scope.
    expect(Object.fromEntries(reads)).toEqual({ environment: 2, [one]: 3, [two]: 2 });
  }),
);
