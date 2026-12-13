import type { ConnectionCatalogEntry } from "@onicode/client-runtime/connection";
import type { EnvironmentCatalogState } from "@onicode/client-runtime/state/connections";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadHandoffFollowAction } from "./threadHandoffFollow";

const TARGET_ENV = EnvironmentId.make("env-target");
const TARGET_THREAD = ThreadId.make("thread-target");

const departedHandoff = {
  handoffId: "handoff-1",
  state: "departed" as const,
  environmentId: TARGET_ENV,
  threadId: TARGET_THREAD,
  label: "Build box",
  requestedAt: "2026-12-13T00:00:00.000Z",
  completedAt: "2026-12-13T00:00:01.000Z",
};

function catalog(isReady: boolean, enabled?: boolean): EnvironmentCatalogState {
  return {
    isReady,
    entries:
      enabled === undefined
        ? new Map()
        : new Map([[TARGET_ENV, { enabled } as ConnectionCatalogEntry]]),
  };
}

describe("resolveThreadHandoffFollowAction", () => {
  it("does not follow or connect a cached departed thread before catalog hydration", () => {
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(false),
        focused: true,
        connectedThere: false,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(false),
        focused: true,
        connectedThere: true,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("stays on the copy when the target environment is turned off after hydration", () => {
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(true, false),
        focused: true,
        connectedThere: false,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("connects once after hydration when enabled and not yet connected", () => {
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(true, true),
        focused: true,
        connectedThere: false,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "connect", environmentId: TARGET_ENV });
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(true, true),
        focused: true,
        connectedThere: false,
        alreadyTried: true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("replaces with the target thread after hydration when connected and focused", () => {
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(true, true),
        focused: true,
        connectedThere: true,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "replace", environmentId: TARGET_ENV, threadId: TARGET_THREAD });
    expect(
      resolveThreadHandoffFollowAction({
        handoff: departedHandoff,
        catalog: catalog(true, true),
        focused: false,
        connectedThere: true,
        alreadyTried: false,
      }),
    ).toEqual({ kind: "none" });
  });
});
