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
  it("toggles weather sync and lets the user pick or reset a city", async () => {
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

    const locationTrigger = screen.getByRole("button", { name: "Weather location" });
    await expect.element(locationTrigger).toBeVisible();
    await userEvent.click(locationTrigger);

    const searchInput = page.getByLabelText("Search city");
    await expect.element(searchInput).toBeVisible();
    await userEvent.type(searchInput, "Tokyo");

    const tokyoOption = page.getByRole("button", { name: /Tokyo.*Japan/ });
    await expect.element(tokyoOption).toBeVisible();
    await userEvent.click(tokyoOption);

    await expect.element(locationTrigger).toHaveTextContent("Tokyo, Japan");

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
});
