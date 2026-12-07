// @effect-diagnostics nodeBuiltinImport:off - a free loopback port for the round trip.
// @effect-diagnostics globalFetch:off - the browser's side of the redirect, as plain HTTP.
import * as NodeNet from "node:net";
import { describe, expect, it } from "vite-plus/test";

import { receiveLoopbackAuthCallback } from "./loopbackAuthCallback.ts";
import { mcpAuthorizationRequest, mcpCallbackUrl } from "./mcpAuthorizationRequest.ts";

const page = (params: Record<string, string>, base = "https://auth.example.com/authorize") =>
  `${base}?${new URLSearchParams({ response_type: "code", state: "s-1", ...params })}`;

describe("mcpAuthorizationRequest", () => {
  it.each([
    ["127.0.0.1", "http://127.0.0.1:43123/callback"],
    ["localhost", "http://localhost:8976/oauth/callback"],
  ])("accepts a %s loopback redirect", (_, redirect) => {
    expect(mcpAuthorizationRequest(page({ redirect_uri: redirect }))).toMatchObject({
      redirectUri: redirect,
      state: "s-1",
    });
  });

  it.each([
    ["a remote redirect", page({ redirect_uri: "https://app.example.com/callback" })],
    ["an app scheme", page({ redirect_uri: "onicode://callback" })],
    ["no port", page({ redirect_uri: "http://127.0.0.1/callback" })],
    ["the default port, which reads as none", page({ redirect_uri: "http://127.0.0.1:80/c" })],
    [
      "an http page off loopback",
      page({ redirect_uri: "http://127.0.0.1:1/c" }, "http://a.example/x"),
    ],
    ["two states", `${page({ redirect_uri: "http://127.0.0.1:1/c" })}&state=s-2`],
    ["the implicit flow", page({ redirect_uri: "http://127.0.0.1:1/c", response_type: "token" })],
  ])("refuses %s", (_, url) => {
    expect(() => mcpAuthorizationRequest(url)).toThrow();
  });
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

describe("receiveLoopbackAuthCallback", () => {
  it("answers only the redirect for this sign-in and returns it whole, iss included", async () => {
    const port = await freePort();
    const request = mcpAuthorizationRequest(
      page({ redirect_uri: `http://127.0.0.1:${port}/callback` }),
    );
    const received = receiveLoopbackAuthCallback(request, {
      callbackUrl: (value) => mcpCallbackUrl(value, request),
      portInUse: "busy",
      openBrowser: async () => {
        const wrong = await fetch(`http://127.0.0.1:${port}/callback?code=c&state=other`);
        expect(wrong.status).toBe(400);
        const right = await fetch(
          `http://127.0.0.1:${port}/callback?code=c-1&state=s-1&iss=https%3A%2F%2Fauth.example.com`,
        );
        expect(right.status).toBe(200);
        return true;
      },
    });
    await expect(received).resolves.toBe(
      `http://127.0.0.1:${port}/callback?code=c-1&state=s-1&iss=https%3A%2F%2Fauth.example.com`,
    );
  });

  it("still opens the page when another listener, such as the agent's, holds the port", async () => {
    const port = await freePort();
    const holder = NodeNet.createServer();
    await new Promise<void>((resolve) => holder.listen(port, "127.0.0.1", resolve));
    try {
      const request = mcpAuthorizationRequest(
        page({ redirect_uri: `http://127.0.0.1:${port}/callback` }),
      );
      const opened: Array<string> = [];
      const receive = (openWhenPortInUse: boolean) =>
        receiveLoopbackAuthCallback(request, {
          callbackUrl: (value) => mcpCallbackUrl(value, request),
          portInUse: "busy",
          openWhenPortInUse,
          openBrowser: async (url) => {
            opened.push(url);
            return true;
          },
        });
      await expect(receive(false)).rejects.toThrow("busy");
      expect(opened).toEqual([]);
      await expect(receive(true)).rejects.toThrow("busy");
      expect(opened).toEqual([request.authorizationUrl]);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });
});
