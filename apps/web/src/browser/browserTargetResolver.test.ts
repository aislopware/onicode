import { EnvironmentId } from "@onicode/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();

vi.mock("~/state/session", () => ({ readPreparedConnection }));

describe("browser target resolver", () => {
  beforeEach(() => readPreparedConnection.mockReset());

  it.each([
    {
      case: "a public relay",
      httpBaseUrl: "https://relay.example.com",
      tag: "BearerConnectionTarget",
    },
    { case: "an SSH forward", httpBaseUrl: "http://127.0.0.1:41234", tag: "SshConnectionTarget" },
    {
      case: "a saved route through the user's own SSH forward",
      httpBaseUrl: "http://localhost:41234",
      tag: "BearerConnectionTarget",
    },
  ])("gives the system browser no route to $case's loopback", async ({ httpBaseUrl, tag }) => {
    // Opening localhost there would show a different server on this computer.
    readPreparedConnection.mockReturnValue({
      httpBaseUrl,
      target: { _tag: tag, connectionId: "saved:remote" },
    });
    const { resolveExternalServerUrl } = await import("./browserTargetResolver");
    for (const url of [
      "http://localhost:5173",
      "http://localhost.:5173",
      "http://app.localhost:5173",
      "http://127.0.0.2:5173",
      "http://[::]:5173",
      "http://[::ffff:127.0.0.1]:5173",
      "http://[::ffff:7f00:1]:5173",
    ]) {
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), url)).toBeNull();
    }
    expect(
      resolveExternalServerUrl(EnvironmentId.make("environment-1"), "https://example.com/"),
    ).toBe("https://example.com/");
    // The environment's own origin, such as a signed file URL, is what the connection reaches.
    const asset = `${httpBaseUrl}/api/assets/report.pdf?ticket=t`;
    expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), asset)).toBe(asset);
  });

  it("opens links that aren't web pages as written", async () => {
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:41234",
      target: { _tag: "SshConnectionTarget", connectionId: "saved:remote" },
    });
    const { resolveExternalLinkUrl } = await import("./browserTargetResolver");
    for (const url of ["magnet:?xt=urn:btih:abc", "itms-apps:?id=1", "mailto:a@example.com"]) {
      expect(resolveExternalLinkUrl(EnvironmentId.make("environment-1"), url)).toBe(url);
    }
    // Loose spellings the system browser still reads as this computer's localhost.
    for (const url of [
      "http://localhost:5173/",
      "http:localhost:5173",
      "http:/localhost:5173",
      " http://localhost:5173",
    ]) {
      expect(resolveExternalLinkUrl(EnvironmentId.make("environment-1"), url)).toBeNull();
    }
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "http://192.168.1.25:3773",
      target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
    });
    const { resolveExternalServerUrl } = await import("./browserTargetResolver");
    // Schemeless server-picker values name the environment's loopback too.
    for (const url of ["localhost:3000/app", "0.0.0.0:3000/app"]) {
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), url)).toBe(
        "http://192.168.1.25:3000/app",
      );
    }
    expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::]:8000/")).toBe(
      "http://192.168.1.25:8000/",
    );
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl } =
      await import("./browserTargetResolver");
    for (const target of [
      { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
      { _tag: "PrimaryConnectionTarget" },
    ]) {
      readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target });
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
        "http://localhost:3001/",
      );
    }
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "http://192.168.1.25:3773",
      target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
    });
    // The webview's partition tunnels to the environment; the system browser has no tunnel.
    expect(resolveDiscoveredServerUrl("localhost:3001/")).toBe("http://localhost:3001/");
    expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
      "http://192.168.1.25:3001/",
    );
  });

  it("tunnels only environments whose loopback is not this machine's, once that is known", async () => {
    const { tunnelsEnvironmentLoopback } = await import("./browserTargetResolver");
    // Before the catalog has the environment, routing it either way could be wrong.
    expect(tunnelsEnvironmentLoopback(undefined)).toBeUndefined();
    expect(
      tunnelsEnvironmentLoopback({
        _tag: "PrimaryConnectionTarget",
      } as unknown as Parameters<typeof tunnelsEnvironmentLoopback>[0]),
    ).toBe(false);
    expect(
      tunnelsEnvironmentLoopback({
        _tag: "SshConnectionTarget",
        connectionId: "saved:remote",
      } as unknown as Parameters<typeof tunnelsEnvironmentLoopback>[0]),
    ).toBe(true);
  });
});
