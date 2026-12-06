import { describe, expect, it } from "@effect/vitest";
import { mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each([
    "javascript:alert(1)",
    "file:///tmp/logo.png",
    "not a URL",
    "https://example.com/" + "x".repeat(4096),
  ])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
        ownServers: [],
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });

  it("shows the computer driver's tool under the driver, not as an integration", () => {
    const toolName = "mcp__computer__get_window_state";
    const title = "get window state";
    expect(mcpToolPresentation({ toolName, ownServers: ["computer"] })).toEqual({
      title,
      toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
    });
    // A server of the user's under that name, while Onicode's own is off.
    expect(mcpToolPresentation({ toolName, ownServers: [] })).toEqual({
      title,
      toolSource: { key: "mcp:computer", name: "computer", kind: "integration" },
    });
  });
});
