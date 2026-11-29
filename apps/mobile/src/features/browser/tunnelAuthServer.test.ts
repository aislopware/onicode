import { describe, expect, it } from "vite-plus/test";

import { tunnelAuthServer } from "./tunnelAuthServer";

describe("tunnelAuthServer", () => {
  it("names the main frame's origin when the challenge is on its host", () => {
    expect(
      tunnelAuthServer({ origin: "localhost", mainFrameOrigin: "http://localhost:3000" }),
    ).toBe("http://localhost:3000");
    expect(tunnelAuthServer({ origin: "::1", mainFrameOrigin: "https://[::1]:8443" })).toBe(
      "https://[::1]:8443",
    );
  });

  it("names the host alone when the challenge can't be tied to the main frame", () => {
    // A page on :5173 whose /api redirected to :3000: the native side sends no main-frame origin.
    expect(tunnelAuthServer({ origin: "localhost" })).toBe("localhost");
    expect(
      tunnelAuthServer({ origin: "127.0.0.1", mainFrameOrigin: "http://localhost:5173" }),
    ).toBe("127.0.0.1");
  });

  it("keeps an origin iOS already gave in full", () => {
    expect(tunnelAuthServer({ origin: "http://localhost:5173" })).toBe("http://localhost:5173");
  });
});
