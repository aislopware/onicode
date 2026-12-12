import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { type SettingsSearchItem } from "./settingsSearch";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = vi.hoisted((): { items: ReadonlyArray<SettingsSearchItem> } => ({
  items: [],
}));

function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM]) {
  settingsSearch.items = items;
}

vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => search.element().dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(search).toHaveValue("");
});

it("keeps the query after opening a result on a wide layout and clears it when narrowed", async () => {
  const accent: SettingsSearchItem = {
    id: "theme-accent",
    title: "Theme accent",
    to: "/settings/general",
  };
  setup([THEME_ITEM, accent]);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");

  await page.getByRole("option", { name: /^Theme\s*Appearance/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme"));
  expect(screen.router?.state.location.pathname).toBe("/settings/appearance");
  await expect.element(search).toHaveValue("theme");

  await page.getByRole("option", { name: /Theme accent/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme-accent"));
  expect(screen.router?.state.location.pathname).toBe("/settings/general");
  await expect.element(search).toHaveValue("theme");

  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeInTheDocument();

  await search.fill("theme");
  await page.getByRole("option", { name: /Theme accent/ }).click();
  await page.viewport(640, 800);
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Appearance" })).toBeInTheDocument();
  await page.getByRole("button", { name: "Search settings" }).click();
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).toBeVisible();
});

it("navigates from a section label in the compact search overlay and closes on blank space or Escape", async () => {
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(640, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("button", { name: "Search settings" }).click();
  await expect.element(page.getByRole("combobox", { name: "Search settings" })).toHaveFocus();

  await page.getByText("Appearance").click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  await page.getByRole("button", { name: "Search settings" }).click();
  await page.getByRole("heading", { name: "Agents" }).click();
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };
  const searchButton = page.getByRole("button", { name: "Search settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  await searchButton.click();
  await search.fill("theme");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await userEvent.keyboard("{Escape}");
  await expect.element(searchButton).toHaveFocus();
  expect(documentEscapes).toBe(0);

  await page.viewport(1280, 800);
  await search.click();
  await userEvent.keyboard("{Escape}");
  expect(documentEscapes).toBe(1);
});

it("keeps scrollbar drags and desktop section button focus working while search is focused", async () => {
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );

  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.click();
  await expect.element(search).toHaveFocus();

  // Mousedown on the scrollable container (e.g. native scrollbar drag) must not be prevented.
  const sidebarContent = document.querySelector<HTMLElement>('[data-slot="sidebar-content"]');
  expect(sidebarContent).not.toBeNull();
  const scrollMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(() => sidebarContent!.dispatchEvent(scrollMouseDown));
  expect(scrollMouseDown.defaultPrevented).toBe(false);

  // Clicking a section button on desktop must not prevent focus so ArrowDown keyboard nav works.
  await search.click();
  await expect.element(search).toHaveFocus();
  const appearanceButton = page.getByRole("button", { name: "Appearance" });
  const buttonMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(() => appearanceButton.element().dispatchEvent(buttonMouseDown));
  expect(buttonMouseDown.defaultPrevented).toBe(false);

  await appearanceButton.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(appearanceButton).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}");
  const sections = Array.from(document.querySelectorAll<HTMLElement>("[data-settings-section]"));
  const appearanceIndex = sections.indexOf(appearanceButton.element() as HTMLElement);
  expect(appearanceIndex).toBeGreaterThanOrEqual(0);
  const nextSection = sections[appearanceIndex + 1];
  expect(nextSection).toBeDefined();
  expect(document.activeElement).toBe(nextSection);
});

it("scopes compact overlay mousedown preventDefault to buttons so scrollbar drags are not blocked", async () => {
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(640, 800);
  await using _screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );

  await page.getByRole("button", { name: "Search settings" }).click();
  await expect.element(page.getByRole("combobox", { name: "Search settings" })).toHaveFocus();

  const appearanceButton = page.getByRole("button", { name: "Appearance" });
  const buttonMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(() => appearanceButton.element().dispatchEvent(buttonMouseDown));
  expect(buttonMouseDown.defaultPrevented).toBe(true);

  const sidebarContent = document.querySelector<HTMLElement>('[data-slot="sidebar-content"]');
  expect(sidebarContent).not.toBeNull();
  const scrollMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(() => sidebarContent!.dispatchEvent(scrollMouseDown));
  expect(scrollMouseDown.defaultPrevented).toBe(false);
});

it("clears search on Escape when focus is on the clear button without closing Settings", async () => {
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(640, 800);
  await using _screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };

  const searchButton = page.getByRole("button", { name: "Search settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  await searchButton.click();
  await search.fill("theme");
  await userEvent.keyboard("{Tab}");
  const clearButton = page.getByRole("button", { name: "Clear settings search" });
  await expect.element(clearButton).toHaveFocus();

  // First Escape clears the query and returns focus to the input instead of closing Settings.
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toHaveFocus();
  expect(documentEscapes).toBe(0);

  // Second Escape closes the compact overlay and restores focus to the trigger button.
  await userEvent.keyboard("{Escape}");
  await expect.element(searchButton).toHaveFocus();
  expect(documentEscapes).toBe(0);

  // On desktop, Escape on the clear button also clears search first, then lets the next Escape close Settings.
  await page.viewport(1280, 800);
  await search.fill("theme");
  await userEvent.keyboard("{Tab}");
  await expect.element(clearButton).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toHaveFocus();
  expect(documentEscapes).toBe(0);

  await userEvent.keyboard("{Escape}");
  expect(documentEscapes).toBe(1);
});
