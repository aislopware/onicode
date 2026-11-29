import { type DesktopWslState, EnvironmentId } from "@onicode/contracts";
import { createAdvertisedEndpoint } from "@onicode/shared/advertisedEndpoint";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  applyWslEnableSelection,
  canRevokeOtherClients,
  formatAccessTimestamp,
  endpointDefaultPreferenceKey,
  isServerNetworkAccessible,
  parseManualDesktopSshTarget,
  resolveAccessEnvironmentId,
  resolveTailscaleServeBaseUrl,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";
import { formatDesktopSshTarget } from "./EnvironmentRow";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "filesystem:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["filesystem:read"],
    },
    {
      label: "keeps terminal:read when terminal:operate is cleared",
      current: ["terminal:read", "terminal:operate"],
      scope: "terminal:operate",
      checked: false,
      expected: ["terminal:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("canRevokeOtherClients", () => {
  it.each([
    { name: "only this client", sessions: [{ current: true }], pairingLinks: 0, expected: false },
    {
      name: "another client",
      sessions: [{ current: true }, { current: false }],
      pairingLinks: 0,
      expected: true,
    },
    {
      name: "an unused pairing link",
      sessions: [{ current: true }],
      pairingLinks: 1,
      expected: true,
    },
    { name: "sessions still loading", sessions: null, pairingLinks: 0, expected: true },
  ])("with $name: $expected", ({ sessions, pairingLinks, expected }) => {
    expect(canRevokeOtherClients(sessions, pairingLinks)).toBe(expected);
  });
});

describe("formatAccessTimestamp", () => {
  it("shows the time in the zone the app is in now, not the one it started in", () => {
    // Node re-resolves the default zone when TZ is assigned, like a renderer after the OS zone changes.
    const previous = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    using _restore = {
      [Symbol.dispose]: () => {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      },
    };
    const value = "2026-01-15T23:30:00.000Z";
    expect(formatAccessTimestamp(value, "locale", "en-US")).toBe(
      new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Tokyo",
      }).format(new Date(value)),
    );
  });

  const afternoon = new Date(2026, 0, 2, 13, 5).toISOString();

  it("follows the Time format setting", () => {
    expect(formatAccessTimestamp(afternoon, "24-hour", "en-US")).toContain("13:05");
    expect(formatAccessTimestamp(afternoon, "12-hour", "en-US")).toMatch(/1:05\s?PM/);
  });

  it("keeps a value it cannot parse", () => {
    expect(formatAccessTimestamp("soon", "24-hour", "en-US")).toBe("soon");
  });
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22.5", "1e3", "2222garbage"])("rejects explicit port %j", (port) => {
    expect(() => parseManualDesktopSshTarget({ host: "devbox", username: "", port })).toThrow(
      "SSH port must be between 1 and 65535.",
    );
  });
});

describe("formatDesktopSshTarget", () => {
  const target = { alias: "devbox", username: "root", hostname: "::1", port: 2222 };

  it("brackets an IPv6 host when a port is shown", () => {
    expect(formatDesktopSshTarget(target)).toBe("root@[::1]:2222");
    expect(
      parseManualDesktopSshTarget({ host: formatDesktopSshTarget(target), username: "", port: "" }),
    ).toMatchObject({ username: "root", hostname: "::1", port: 2222 });
    // ssh_config HostName [::1] reaches the target already bracketed.
    expect(formatDesktopSshTarget({ ...target, hostname: "[::1]" })).toBe("root@[::1]:2222");
  });

  it("leaves IPv6 without a port and named hosts unchanged", () => {
    expect(formatDesktopSshTarget({ ...target, username: null, port: null })).toBe("::1");
    expect(formatDesktopSshTarget({ ...target, hostname: "devbox" })).toBe("root@devbox:2222");
  });
});

describe("resolveTailscaleServeBaseUrl", () => {
  it.each([
    ["https://host.tail.ts.net:441/", 443, "https://host.tail.ts.net"],
    ["https://host.tail.ts.net:441/", 444, "https://host.tail.ts.net:444"],
  ] as const)("previews %s on port %i", (httpBaseUrl, port, expected) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, true)).toBe(expected);
  });

  it("returns null without a pending endpoint", () => {
    expect(resolveTailscaleServeBaseUrl(null, 443, true)).toBeNull();
  });

  it.each([
    ["https://host.tail.ts.net:441/", 0, false],
    ["not a URL", 443, true],
  ] as const)("preserves %s when port %i cannot be previewed", (httpBaseUrl, port, isPortValid) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, isPortValid)).toBe(httpBaseUrl);
  });
});

const baseWslState: DesktopWslState = {
  enabled: false,
  distro: null,
  available: true,
  wslOnly: true,
  distros: [],
  preflightError: null,
};

describe("applyWslEnableSelection", () => {
  it("clears WSL-only and updates the distro before enabling both backends", async () => {
    const calls: Array<string> = [];
    let persistedWslOnly = true;
    let persistedDistro: string | null = "Ubuntu";
    const setWslDistro = vi.fn(async (distro: string | null) => {
      calls.push(`setWslDistro:${distro ?? "default"}`);
      persistedDistro = distro;
      return { ...baseWslState, distro, wslOnly: persistedWslOnly };
    });
    const setWslBackendEnabled = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslBackendEnabled:${enabled}`);
      return {
        ...baseWslState,
        enabled,
        distro: persistedDistro,
        wslOnly: persistedWslOnly,
      };
    });
    const setWslOnly = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslOnly:${enabled}`);
      persistedWslOnly = enabled;
      return { ...baseWslState, distro: persistedDistro, wslOnly: enabled };
    });

    const state = await applyWslEnableSelection({
      bridge: { setWslDistro, setWslBackendEnabled, setWslOnly },
      mode: "both",
      nextDistro: "Debian",
      persistedDistro: "Ubuntu",
    });

    expect(calls).toEqual(["setWslOnly:false", "setWslDistro:Debian", "setWslBackendEnabled:true"]);
    expect(state).toMatchObject({ enabled: true, distro: "Debian", wslOnly: false });
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("resolves an explicit selection by unique endpoint id, not the shared preference key", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:http://100.84.12.8:4780", null)?.id).toBe(
      "tailscale-ip:http://100.84.12.8:4780",
    );
  });

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("endpointDefaultPreferenceKey", () => {
  it("keys a VPN address by itself, so its default survives a new backend port", () => {
    const vpnEndpoint = (address: string, port = 3773) =>
      createAdvertisedEndpoint({
        id: `vpn-ip:http://${address}:${port}`,
        label: "VPN IP",
        provider: { id: "vpn", label: "VPN", kind: "private-network", isAddon: true },
        httpBaseUrl: `http://${address}:${port}`,
        reachability: "private-network",
        source: "desktop-addon",
      });

    expect(endpointDefaultPreferenceKey(vpnEndpoint("100.81.22.33"))).not.toBe(
      endpointDefaultPreferenceKey(vpnEndpoint("100.82.22.33")),
    );
    expect(endpointDefaultPreferenceKey(vpnEndpoint("100.81.22.33", 3774))).toBe(
      endpointDefaultPreferenceKey(vpnEndpoint("100.81.22.33")),
    );
  });
});

describe("resolveAccessEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const service = EnvironmentId.make("service");
  const laptop = EnvironmentId.make("laptop");
  it.each([
    {
      label: "defaults to the primary environment",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: primary,
    },
    {
      label: "falls back to a connected saved environment without a primary",
      primaryEnvironmentId: null,
      environments: [
        { environmentId: laptop, connected: false },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: service,
    },
    {
      label: "keeps an explicit choice",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: laptop, connected: false },
      ],
      selected: laptop,
      expected: laptop,
    },
    {
      label: "drops a choice that is no longer listed",
      primaryEnvironmentId: null,
      environments: [{ environmentId: service, connected: true }],
      selected: laptop,
      expected: service,
    },
    {
      label: "has nothing to show without environments",
      primaryEnvironmentId: null,
      environments: [],
      selected: null,
      expected: null,
    },
  ])("$label", ({ primaryEnvironmentId, environments, selected, expected }) => {
    expect(resolveAccessEnvironmentId({ primaryEnvironmentId, environments, selected })).toBe(
      expected,
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback", directEndpoints: [], expected: false },
    { authPolicy: "loopback", directEndpoints: served, expected: true },
    { authPolicy: null, directEndpoints: served, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});
