import {
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@onicode/client-runtime/connection";
import { EnvironmentId } from "@onicode/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { mcpUrlRowState } from "./SavedEnvironmentRows.logic";

const ENTRY: ConnectionCatalogEntry = {
  target: new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "This machine",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
  }),
  profile: Option.none(),
  enabled: true,
};

const rowState = (publicAccess: Parameters<typeof mcpUrlRowState>[0]["publicAccess"]) =>
  mcpUrlRowState({ entry: ENTRY, connectedTarget: null, publicAccess });

describe("mcpUrlRowState", () => {
  it("waits for Funnel while public agents are on, without offering the route address", () => {
    const starting = { _tag: "pending", description: "Starting Tailscale Funnel…" };
    expect(rowState({ agents: true, status: { _tag: "off" } })).toEqual(starting);
    expect(rowState({ agents: true, status: { _tag: "starting" } })).toEqual(starting);
    expect(rowState({ agents: true, status: { _tag: "failed", reason: "policy-denied" } })).toEqual(
      {
        _tag: "pending",
        description: "Your organization does not allow connections from other devices.",
      },
    );
    expect(rowState({ agents: true, status: null })).toEqual({ _tag: "hidden" });
  });

  it("offers the public address once Funnel answers, and the route address otherwise", () => {
    expect(
      rowState({ agents: true, status: { _tag: "on", origin: "https://node.tailnet.ts.net" } }),
    ).toEqual({ _tag: "public", url: "https://node.tailnet.ts.net/mcp" });
    const environment = { _tag: "environment", url: "http://127.0.0.1:3773/mcp" };
    expect(rowState({ agents: false, status: { _tag: "on", origin: "https://x.ts.net" } })).toEqual(
      environment,
    );
    expect(rowState(null)).toEqual(environment);
  });
});
