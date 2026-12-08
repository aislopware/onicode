import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@onicode/contracts";
import { compileResolvedKeybindingsConfig } from "@onicode/shared/keybindings";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

it("folds a provider's models under each backend, opening the thread's backend", async () => {
  const instanceId = ProviderInstanceId.make("fx");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("fx"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      subProviders: [
        { name: "Grok", unavailableReason: "Signed out. Run `fx login grok` on this machine." },
        { name: "Vercel AI Gateway" },
        { name: "Codex" },
      ],
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = new Map([
    [
      instanceId,
      [
        { slug: "gateway:opus", name: "Opus", subProvider: "Vercel AI Gateway" },
        { slug: "codex:gpt", name: "GPT", subProvider: "Codex" },
      ],
    ],
  ]);

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="codex:gpt"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      keybindings={compileResolvedKeybindingsConfig([
        { key: "ctrl+]", command: "modelPicker.nextProvider", when: "modelPickerOpen" },
      ])}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /GPT/ })).toBeVisible();
  const optionNames = () =>
    page
      .getByRole("option")
      .elements()
      .map((row) => row.textContent?.match(/^(Vercel AI Gateway|Codex|GPT|Opus)/)?.[1]);
  expect(optionNames()).toEqual(["Vercel AI Gateway", "Codex", "GPT"]);
  await expect
    .element(page.getByText("Signed out. Run `fx login grok` on this machine."))
    .toBeVisible();

  // A signed-out backend leads the section, and the provider shortcut still lands on fx.
  await userEvent.keyboard("{Control>}]{/Control}");
  await expect
    .element(page.getByRole("option", { name: /Vercel AI Gateway/ }))
    .toHaveAttribute("data-highlighted");

  await page.getByRole("option", { name: /Vercel AI Gateway/ }).click();
  await vi.waitFor(() =>
    expect(optionNames()).toEqual(["Vercel AI Gateway", "Opus", "Codex", "GPT"]),
  );
});

it("opens on favorites and recent picks, with every provider listed under them", async () => {
  const entries = deriveProviderInstanceEntries(
    [
      { name: "Claude", models: ["Opus", "Haiku", "Sonnet"] },
      { name: "Codex", models: ["Sol"] },
    ].map(({ name, models }) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name === "Claude" ? "claudeAgent" : name.toLowerCase()),
      displayName: name,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: models.map((model) => ({
        slug: model.toLowerCase(),
        name: model,
        isCustom: false,
        capabilities: {},
      })),
      slashCommands: [],
      skills: [],
    })),
  );
  const [claude] = entries;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: claude!.instanceId, model: "haiku" }],
  });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };

  const keybindings = compileResolvedKeybindingsConfig([
    ...([1, 2, 3, 4, 5, 6] as const).map((index) => ({
      key: `mod+${index}`,
      command: `modelPicker.jump.${index}` as const,
      when: "modelPickerOpen",
    })),
    { key: "ctrl+[", command: "modelPicker.previousProvider", when: "modelPickerOpen" },
  ]);

  const picker = (lockedProvider: ProviderDriverKind | null = null) => (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={claude!.instanceId}
      model="opus"
      lockedProvider={lockedProvider}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      keybindings={keybindings}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />
  );
  await using screen = await render(picker());
  await screen.getByRole("button", { name: "Choose model" }).click();
  const rows = () =>
    page
      .getByRole("option")
      .elements()
      .map((row) => [
        row.textContent?.match(/Haiku|Opus|Sonnet|Sol/)?.[0],
        row.querySelector("[data-model-jump-label]")?.textContent?.slice(-1),
      ]);
  const names = () => rows().map(([name]) => name);
  // The favorite, then the selected model as the newest pick, which Recent marks as selected,
  // then every provider's models.
  const whole = ["Haiku", "Opus", "Opus", "Haiku", "Sonnet", "Sol"];
  await vi.waitFor(() => expect(names()).toEqual(whole));
  await expect
    .element(page.getByRole("option", { name: /Opus/ }).first())
    .toHaveAttribute("aria-selected", "true");

  // Typing searches every model, not only the ones in view.
  await userEvent.keyboard("sol");
  await vi.waitFor(() => expect(names()).toContain("Sol"));
  await userEvent.clear(page.getByPlaceholder("Search models"));
  await vi.waitFor(() => expect(names()).toEqual(whole));

  // Without favorites the first models take the jump shortcuts. Opus is listed under Recent
  // and under its provider, and takes one, on its first row.
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, favorites: [] });
  await screen.rerender(picker());
  await vi.waitFor(() =>
    expect(rows()).toEqual([
      ["Opus", "1"],
      ["Opus", undefined],
      ["Haiku", "2"],
      ["Sonnet", "3"],
      ["Sol", "4"],
    ]),
  );

  // The provider shortcut steps through the provider tabs. Each lists only its provider's
  // models, with the first one ready for Enter.
  await userEvent.keyboard("{Control>}[[{/Control}");
  await vi.waitFor(() => expect(names()).toEqual(["Sol"]));
  await expect
    .element(page.getByRole("tab", { name: "Codex" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("option", { name: /Sol/ }))
    .toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Control>}[[{/Control}");
  await vi.waitFor(() => expect(names()).toEqual(["Opus", "Haiku", "Sonnet"]));
  await expect
    .element(page.getByRole("option", { name: /Opus/ }))
    .toHaveAttribute("data-highlighted");

  // Search still covers every provider, and clearing it returns to the tab.
  await userEvent.keyboard("sol");
  await vi.waitFor(() => expect(names()).toContain("Sol"));
  await userEvent.clear(page.getByPlaceholder("Search models"));
  await vi.waitFor(() => expect(names()).toEqual(["Opus", "Haiku", "Sonnet"]));

  await page.getByRole("tab", { name: "All models" }).click();
  await vi.waitFor(() => expect(names()).toEqual(["Opus", "Opus", "Haiku", "Sonnet", "Sol"]));

  // A thread that cannot leave Claude disables the other providers' tabs, and the shortcut
  // passes them by.
  await screen.rerender(picker(claude!.driverKind));
  await expect.element(page.getByRole("tab", { name: "Codex" })).toBeDisabled();
  await userEvent.keyboard("{Control>}[[{/Control}");
  await vi.waitFor(() => expect(names()).toEqual(["Opus", "Haiku", "Sonnet"]));
});

it("keeps the touch keyboard down when the picker opens", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex] = entries;
  const matchMedia = window.matchMedia.bind(window);
  using _touch = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query === "(pointer: coarse)"
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList)
      : matchMedia(query),
  );

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models");
  const popup = search.element().closest('[data-slot="popover-popup"]');
  await vi.waitFor(() => expect(document.activeElement).toBe(popup));
  await expect.element(page.getByRole("option", { name: /Claude model/ })).toBeVisible();
  await expect.element(search).not.toHaveFocus();
});

it("keeps the selected model's options, favorites and every provider in the one popup", async () => {
  const entries = deriveProviderInstanceEntries(
    [
      { name: "Claude", status: "ready" as const, models: ["Opus", "Haiku"] },
      { name: "Codex", status: "ready" as const, models: ["Sol"] },
      { name: "Grok", status: "error" as const, models: [] },
    ].map(({ name, status, models }) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name === "Claude" ? "claudeAgent" : name.toLowerCase()),
      displayName: name,
      enabled: true,
      installed: true,
      version: null,
      status,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: models.map((model) => ({
        slug: model.toLowerCase(),
        name: model,
        isCustom: false,
        capabilities: {},
      })),
      slashCommands: [],
      skills: [],
    })),
  );
  const [claude] = entries;
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+]", command: "modelPicker.nextProvider", when: "modelPickerOpen" },
  ]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: claude!.instanceId, model: "haiku" }],
  });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };

  function Picker() {
    const [selection, setSelection] = useState({ instanceId: claude!.instanceId, model: "haiku" });
    return (
      <>
        <output aria-label="Selected model">{selection.model}</output>
        <ProviderModelPicker
          environmentId={null}
          activeInstanceId={selection.instanceId}
          model={selection.model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
          keybindings={keybindings}
          triggerAriaLabel="Choose model"
          onInstanceModelChange={(instanceId, model) => setSelection({ instanceId, model })}
          getModelDisabledReason={(_, model) => (model === "sol" ? "Sol is busy" : null)}
          effortColumn={<span>Levels of {selection.model}</span>}
        />
      </>
    );
  }

  await using screen = await render(<Picker />);
  await screen.getByRole("button", { name: "Choose model" }).click();
  const popup = page
    .getByPlaceholder("Search models")
    .element()
    .closest("[data-slot=popover-popup]")!;
  // The options sit under the list, inside the popup, and no second surface opens beside it.
  await vi.waitFor(() => expect(popup.textContent).toContain("Levels of haiku"));
  expect(document.querySelectorAll("[data-slot=popover-popup], [role=menu]")).toHaveLength(1);

  // Haiku is listed under Favorites and again under its provider; Favorites holds the selection.
  const haiku = page.getByRole("option", { name: /Haiku/ });
  await expect.element(haiku.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect.element(haiku.nth(1)).toHaveAttribute("aria-selected", "false");

  // The provider shortcut opens the next provider's tab with its first model highlighted, so
  // Enter picks from that provider.
  await expect.element(haiku.nth(0)).toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Control>}]{/Control}");
  await expect
    .element(page.getByRole("option", { name: /Opus/ }))
    .toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Enter}");
  const selected = screen.getByRole("status", { name: "Selected model" });
  await expect.element(selected).toHaveTextContent("opus");
  await page.getByRole("tab", { name: "All models" }).click();

  // The star on a row is its own control: pressing it does not pick the model.
  await haiku.nth(1).getByRole("button", { name: "Remove from favorites" }).click();
  await expect.element(selected).toHaveTextContent("opus");

  // A provider with nothing to list says why, and a row that cannot be picked says why on hover.
  await expect.element(page.getByText("Grok provider is unavailable.")).toBeVisible();
  await page.getByRole("option", { name: /Sol/ }).hover();
  await expect.element(page.getByText("Sol is busy")).toBeVisible();
});
