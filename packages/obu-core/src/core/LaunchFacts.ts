import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";

/** What the browser's GPU turned out to be; `undefined` until a launch has probed it. */
export type GpuState =
  | { readonly _tag: "Hardware"; readonly renderer: string }
  | { readonly _tag: "Software"; readonly renderer: string }
  | { readonly _tag: "Missing" };

export interface LaunchFactsState {
  readonly gpuState: GpuState | undefined;
  readonly launchedHeadless: boolean;
  readonly launchedNoSandbox: boolean;
  readonly attachedBrowser: boolean;
  readonly incognito: boolean;
  readonly stealthInjectFailed: boolean;
  readonly uaOverrideFailed: boolean;
  /** WebGL went away after a launch that had it. Cleared by the next GPU probe. */
  readonly glMidSessionLoss: boolean;
}

export const initialLaunchFacts: LaunchFactsState = {
  gpuState: undefined,
  launchedHeadless: false,
  launchedNoSandbox: false,
  attachedBrowser: false,
  incognito: false,
  stealthInjectFailed: false,
  uaOverrideFailed: false,
  glMidSessionLoss: false,
};

/** Facts about the running browser that the launcher writes and stealth and diagnostics read. */
export class LaunchFacts extends Context.Service<
  LaunchFacts,
  {
    readonly facts: SubscriptionRef.SubscriptionRef<LaunchFactsState>;
    readonly get: Effect.Effect<LaunchFactsState>;
    readonly update: (change: Partial<Omit<LaunchFactsState, "gpuState">>) => Effect.Effect<void>;
    readonly setGpuState: (gpuState: GpuState | undefined) => Effect.Effect<void>;
    readonly reset: Effect.Effect<void>;
  }
>()("@onicode/obu-core/core/LaunchFacts") {}

const make = Effect.gen(function* () {
  const facts = yield* SubscriptionRef.make(initialLaunchFacts);
  const update = Effect.fn("LaunchFacts.update")(function* (
    change: Partial<Omit<LaunchFactsState, "gpuState">>,
  ) {
    yield* SubscriptionRef.update(facts, (current) => ({ ...current, ...change }));
  });
  const setGpuState = Effect.fn("LaunchFacts.setGpuState")(function* (
    gpuState: GpuState | undefined,
  ) {
    yield* SubscriptionRef.update(facts, (current) => ({
      ...current,
      gpuState,
      glMidSessionLoss: false,
    }));
  });
  return LaunchFacts.of({
    facts,
    get: SubscriptionRef.get(facts),
    update,
    setGpuState,
    reset: SubscriptionRef.set(facts, initialLaunchFacts),
  });
});

export const layer = Layer.effect(LaunchFacts, make);
