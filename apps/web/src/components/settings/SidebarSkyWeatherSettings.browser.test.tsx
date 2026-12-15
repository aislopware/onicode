import { useState } from "react";
import type { SidebarSkyWeatherLocation } from "@onicode/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarSkyWeatherSettings } from "./SidebarSkyWeatherSettings";

function Harness({
  initialEnabled = true,
  initialLocation = null,
}: {
  readonly initialEnabled?: boolean;
  readonly initialLocation?: SidebarSkyWeatherLocation | null;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [location, setLocation] = useState<SidebarSkyWeatherLocation | null>(initialLocation);

  return (
    <SharedTooltipProvider>
      <SidebarSkyWeatherSettings
        enabled={enabled}
        location={location}
        onUpdate={(patch) => {
          if (patch.sidebarSkyWeatherEnabled !== undefined) {
            setEnabled(patch.sidebarSkyWeatherEnabled);
          }
          if (patch.sidebarSkyWeatherLocation !== undefined) {
            setLocation(patch.sidebarSkyWeatherLocation);
          }
        }}
      />
    </SharedTooltipProvider>
  );
}

describe("SidebarSkyWeatherSettings", () => {
  it("toggles weather sync, exposes selected city in accessible label, and supports keyboard selection", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                name: "Tokyo",
                admin1: "Tokyo",
                country: "Japan",
                latitude: 35.6762,
                longitude: 139.6503,
                timezone: "Asia/Tokyo",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    using _fetch = stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    await using screen = await render(<Harness />);

    const locationTrigger = screen.getByRole("button", { name: /^Weather location:/ });
    await expect.element(locationTrigger).toBeVisible();
    await expect.element(locationTrigger).toHaveAccessibleName(/Weather location: Automatic/);
    await userEvent.click(locationTrigger);

    const searchInput = page.getByLabelText("Search city");
    await expect.element(searchInput).toBeVisible();
    await userEvent.type(searchInput, "Tokyo");

    // During debounce, must show Searching and never flash "No matching cities.".
    await expect.element(page.getByText("No matching cities.")).not.toBeInTheDocument();

    const tokyoOption = page.getByRole("option", { name: /Tokyo.*Japan/ });
    await expect.element(tokyoOption).toBeVisible();
    // Selecting with Enter picks the highlighted city and closes the popover.
    await userEvent.keyboard("{Enter}");

    await expect.element(locationTrigger).toHaveTextContent("Tokyo, Japan");
    await expect.element(locationTrigger).toHaveAccessibleName("Weather location: Tokyo, Japan");

    // Resetting returns to automatic location.
    const resetLocation = screen.getByRole("button", {
      name: "Reset weather location to automatic",
    });
    await userEvent.click(resetLocation);
    await expect.element(locationTrigger).toHaveTextContent("Automatic");

    // Turning off weather sync hides the location row.
    const weatherSwitch = screen.getByRole("switch", { name: "Sync scenery with weather" });
    await userEvent.click(weatherSwitch);
    await expect.element(locationTrigger).not.toBeInTheDocument();
  });

  it("clears searching state when closed mid-request and deduplicates city-state labels", async () => {
    let resolveSearch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveSearch = resolve;
        }),
    );
    using _fetch = stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    await using screen = await render(
      <Harness
        initialLocation={{
          name: "Singapore",
          country: "Singapore",
          latitude: 1.3521,
          longitude: 103.8198,
        }}
      />,
    );

    const locationTrigger = screen.getByRole("button", { name: "Weather location: Singapore" });
    await expect.element(locationTrigger).toHaveTextContent("Singapore");
    await expect.element(locationTrigger).not.toHaveTextContent("Singapore, Singapore");

    await userEvent.click(locationTrigger);
    const searchInput = page.getByLabelText("Search city");
    await userEvent.type(searchInput, "Hanoi");
    await expect.element(page.getByText("Searching…")).toBeVisible();

    // Pressing Enter while searching must NOT reset the manual city back to Automatic.
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).toBeVisible();
    await expect.element(locationTrigger).toHaveTextContent("Singapore");

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Close mid-request via Escape, then reopen: must not stay stuck on "Searching…".
    await userEvent.keyboard("{Escape}");
    await expect.element(searchInput).not.toBeInTheDocument();
    resolveSearch(new Response(JSON.stringify({ results: [] }), { status: 200 }));

    await userEvent.click(locationTrigger);
    await expect.element(page.getByLabelText("Search city")).toBeVisible();
    await expect.element(page.getByText("Searching…")).not.toBeInTheDocument();
  });

  it("ignores delayed responses from superseded queries when the user keeps typing", async () => {
    const pending: Array<{
      readonly url: string;
      readonly resolve: (response: Response) => void;
    }> = [];
    const fetchMock = vi.fn(
      (input: RequestInfo | URL) =>
        new Promise<Response>((resolve) => {
          pending.push({ url: String(input), resolve });
        }),
    );
    using _fetch = stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    await using screen = await render(<Harness />);
    const locationTrigger = screen.getByRole("button", { name: /^Weather location:/ });
    await userEvent.click(locationTrigger);

    const searchInput = page.getByLabelText("Search city");
    await userEvent.type(searchInput, "Tokyo");
    await vi.waitFor(() => {
      expect(pending).toHaveLength(1);
    });

    // Replace query with Paris before Tokyo's delayed response arrives.
    await userEvent.clear(searchInput);
    await userEvent.type(searchInput, "Paris");
    await vi.waitFor(() => {
      expect(pending).toHaveLength(2);
    });

    // Stale Tokyo response resolves late: must never appear while query is Paris.
    pending[0]!.resolve(
      new Response(
        JSON.stringify({
          results: [{ name: "Tokyo", country: "Japan", latitude: 35.68, longitude: 139.65 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await expect.element(page.getByRole("option", { name: /Tokyo/ })).not.toBeInTheDocument();

    // Paris response resolves: only Paris is displayed and selectable.
    pending[1]!.resolve(
      new Response(
        JSON.stringify({
          results: [{ name: "Paris", country: "France", latitude: 48.86, longitude: 2.35 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await expect.element(page.getByRole("option", { name: /Paris.*France/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Tokyo/ })).not.toBeInTheDocument();
  });
});
