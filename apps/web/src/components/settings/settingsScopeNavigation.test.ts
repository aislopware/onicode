import type { ParsedLocation } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { redirectSettingsEntry } from "./settingsScopeNavigation";

describe("settings scope navigation", () => {
  it.each([
    ["/settings", "/settings/general"],
    ["/settings/", "/settings/general"],
    ["/settings/integrations/", "/settings/browser"],
  ])("redirects %s to %s", (pathname, to) => {
    const location = { pathname, hash: "" } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to }) }),
    );
  });
});
