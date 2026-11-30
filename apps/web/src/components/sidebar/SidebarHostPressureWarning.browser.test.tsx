import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = { readonly environment: { readonly label: string } };
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  pressures: new Map<string, HostPressure>(),
  hostPressuresAtom: Symbol("hostPressuresAtom"),
}));
vi.mock(import("../../state/presentation"), async (original) => ({
  ...(await original()),
  hostPressuresAtom: state.hostPressuresAtom as never,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.hostPressuresAtom
        ? state.pressures
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useThreadShell: () => null,
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>) {
  state.configs = new Map(
    Object.keys(machines).map((label) => [EnvironmentId.make(label), { environment: { label } }]),
  );
  state.pressures = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        ...CALM_HOST_PRESSURE,
        heaviestAgents: [
          {
            threadId: ThreadId.make(`${label}-thread`),
            agent: "codex",
            memoryBytes: 6_000_000_000,
            cpuCores: 2,
          },
        ],
        ...pressure,
      },
    ]),
  );
}

const renderWarning = () =>
  render(
    <SidebarProvider>
      <SidebarHostPressureWarning />
    </SidebarProvider>,
  );

const warningTitles = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>("[data-host-pressure]")].map((button) =>
    button.getAttribute("aria-label"),
  );

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await renderWarning();
    expect(warningTitles(screen.container)).toEqual(["Memory is slowing agents on cups"]);
  });

  it("collapses strained machines into one notice listing each", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" }, vps: {} });
    await using screen = await renderWarning();
    const pills = screen.container.querySelectorAll<HTMLButtonElement>("[data-host-pressure]");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.getAttribute("aria-label")).toBe("Memory is slowing agents on 2 machines");

    await act(() => pills[0]!.click());
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="popover-popup"]');
      expect(popup?.textContent).toContain("cups");
      expect(popup?.textContent).toContain("nucbox");
      expect(popup?.textContent).not.toContain("vps");
    });
  });

  it("falls back to a generic title when machines are strained differently", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { disk: "severe", diskFreeBytes: 1_000_000 } });
    await using screen = await renderWarning();
    expect(warningTitles(screen.container)).toEqual(["2 machines need attention"]);
  });

  it("closes once a culprit's thread opens", async () => {
    setup({ cups: { memory: "severe" } });
    await using screen = await renderWarning();
    const pill = screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!;
    await act(() => pill.click());
    const culprit = await vi.waitFor(() => {
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-popup"] button'),
      ].find((candidate) => candidate.textContent === "codex");
      expect(button).toBeDefined();
      return button!;
    });

    await act(() => culprit.click());
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull(),
    );
  });

  it("names overload once when a machine is short on both CPU and I/O", async () => {
    setup({ A: { cpu: "severe", io: "severe" }, B: { memory: "severe" } });
    await using screen = await renderWarning();
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const popup = await vi.waitFor(() => {
      const element = document.querySelector('[data-slot="popover-popup"]');
      expect(element?.textContent).toContain("Work waits on disk reads and writes");
      return element!;
    });
    const machineA = [...popup.querySelectorAll("section")].find(
      (section) => section.querySelector("p")?.textContent === "A",
    );
    expect(machineA?.querySelectorAll("p")[1]?.textContent).toBe("Machine overloaded");
    expect(popup.textContent?.match(/Machine overloaded/g)).toHaveLength(2);
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await renderWarning();
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await act(() => untilClear.click());
    expect(warningTitles(screen.container)).toEqual([]);

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked pressures are not reactive, so remount to read the new episode.
    await screen.rerender(
      <SidebarProvider key="returned">
        <SidebarHostPressureWarning />
      </SidebarProvider>,
    );
    expect(warningTitles(screen.container)).toEqual(["Machine overloaded"]);
  });
});
