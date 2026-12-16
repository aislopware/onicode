import { UsageDay, type UsageSummaryInput } from "@onicode/contracts";
import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";

vi.mock(import("./presentation"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const presentation = {
    entry: { target: { label: "workstation" } },
    connection: { phase: "disconnected" },
  };
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(new Map([["workstation", presentation]])) as never,
    },
  };
});
vi.mock(import("./session"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const session = Atom.make(AsyncResult.success(null));
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});

import { useUsage } from "./usage";

const WINDOW: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-11-01"),
  untilDay: UsageDay.make("2026-11-28"),
  timeZone: "UTC",
};

function EnvironmentErrors() {
  const { environments } = useUsage(WINDOW);
  return environments.map((environment) => (
    <p key={environment.environmentId}>{environment.error}</p>
  ));
}

it("resolves environment errors again when the locale switches", async () => {
  await setLocale("en");
  await using _locale = {
    [Symbol.asyncDispose]: () => setLocale("en"),
  };
  await using _screen = await render(<EnvironmentErrors />);
  await expect.element(page.getByText("This environment is not connected.")).toBeVisible();

  await act(() => setLocale("de"));

  await expect.element(page.getByText("Diese Umgebung ist nicht verbunden.")).toBeVisible();
});
