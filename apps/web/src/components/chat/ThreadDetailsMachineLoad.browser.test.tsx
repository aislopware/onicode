import { EnvironmentId, type HostResourcesSnapshot } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  phase: "connected",
  sample: null as unknown,
  /** Whether the live query has a reader, which is what makes it poll. */
  queryRead: false,
  phaseAtom: Symbol("phaseAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
}));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      connectionPhaseAtom: () => state.phaseAtom,
    },
  };
});
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: () => state.resourcesAtom,
    },
  };
});
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  const { Atom } = await import("effect/reactivity");
  const realUseAtomValue = actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown;
  const placeholder = Atom.make(null);
  const ignore = () => null;
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      const selected = (value: unknown) => (select ? select(value) : value);
      const mocked = atom === state.resourcesAtom || atom === state.phaseAtom;
      // Mocked atoms still run the real hook, so the hook count matches across renders.
      const real = mocked
        ? realUseAtomValue(placeholder, select ? ignore : undefined)
        : realUseAtomValue(atom, select);
      if (!mocked) return real;
      if (atom === state.resourcesAtom) {
        state.queryRead = true;
        return selected(
          state.sample === null
            ? { _tag: "Initial", waiting: true }
            : { _tag: "Success", value: state.sample, waiting: false },
        );
      }
      return selected(state.phase);
    },
  };
});

const GiB = 1024 ** 3;
const sample = (cpuUtilization: number) =>
  ({
    sampledAt: 1,
    cpuUtilization,
    cpuCount: 8,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 8 * GiB,
  }) as HostResourcesSnapshot;

function setup(options: { readonly phase: string; readonly sample: HostResourcesSnapshot | null }) {
  state.phase = options.phase;
  state.sample = options.sample;
  state.queryRead = false;
}

describe("ThreadDetailsMachineLoad", () => {
  it("stops reading the live query while disconnected", async () => {
    setup({ phase: "connected", sample: sample(0.42) });
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("42%");

    setup({ phase: "backoff", sample: sample(0.42) });
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");
    expect(state.queryRead).toBe(false);

    setup({ phase: "connected", sample: sample(0.17) });
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("17%");
  });
});
