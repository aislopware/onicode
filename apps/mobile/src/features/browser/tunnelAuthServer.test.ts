import { describe, expect, it } from "vite-plus/test";

import { tunnelAuthServer } from "./tunnelAuthServer";

describe("tunnelAuthServer", () => {
  it("names the scheme and port of the one origin the page requested on the challenging host", () => {
    const origins = ["http://localhost:5173", "https://fonts.example", "https://[::1]:8443"];
    expect(tunnelAuthServer({ origin: "localhost", origins })).toBe("http://localhost:5173");
    expect(tunnelAuthServer({ origin: "::1", origins })).toBe("https://[::1]:8443");
    expect(tunnelAuthServer({ origin: "fonts.example", origins })).toBe("https://fonts.example");
  });

  it("names the host alone when no requested origin or several match it", () => {
    expect(
      tunnelAuthServer({
        origin: "localhost",
        origins: ["http://localhost:5173", "http://localhost:3000"],
      }),
    ).toBe("localhost");
    expect(tunnelAuthServer({ origin: "127.0.0.1", origins: ["http://localhost:5173"] })).toBe(
      "127.0.0.1",
    );
    expect(tunnelAuthServer({ origin: "localhost", origins: [] })).toBe("localhost");
  });

  it("keeps an origin iOS already gave in full", () => {
    expect(tunnelAuthServer({ origin: "http://localhost:5173" })).toBe("http://localhost:5173");
  });
});
