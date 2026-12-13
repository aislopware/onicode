import type { ConnectionCatalogEntry } from "@onicode/client-runtime/connection";
import type { EnvironmentCatalogState } from "@onicode/client-runtime/state/connections";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadHandoffFollowNavigation } from "./ThreadHandoffBanner";

const SOURCE_ENV = EnvironmentId.make("env-source");
const TARGET_ENV = EnvironmentId.make("env-target");
const SOURCE_THREAD = ThreadId.make("thread-source");
const TARGET_THREAD = ThreadId.make("thread-target");

const departedShell = {
  environmentId: SOURCE_ENV,
  id: SOURCE_THREAD,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: SOURCE_THREAD },
  handoff: {
    handoffId: "handoff-1",
    state: "departed" as const,
    environmentId: TARGET_ENV,
    threadId: TARGET_THREAD,
    label: "Build box",
    requestedAt: "2026-12-13T00:00:00.000Z",
    completedAt: "2026-12-13T00:00:01.000Z",
  },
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

describe("resolveThreadHandoffFollowNavigation", () => {
  it("returns null while the environment catalog has not hydrated", () => {
    expect(resolveThreadHandoffFollowNavigation(departedShell, catalog(false), [])).toBeNull();
    expect(
      resolveThreadHandoffFollowNavigation(departedShell, catalog(false), [TARGET_ENV]),
    ).toBeNull();
  });

  it("stays on the departed copy when the target environment is turned off after hydration", () => {
    expect(
      resolveThreadHandoffFollowNavigation(departedShell, catalog(true, false), []),
    ).toBeNull();
  });

  it("follows over the link with connect=true when ready, not turned off, and not connected", () => {
    expect(resolveThreadHandoffFollowNavigation(departedShell, catalog(true, true), [])).toEqual({
      kind: "linked",
      params: {
        viaEnvironmentId: SOURCE_ENV,
        linkedEnvironmentId: TARGET_ENV,
        linkedThreadId: TARGET_THREAD,
      },
      search: { connect: true },
    });
  });

  it("navigates directly when ready, not turned off, and already connected", () => {
    expect(
      resolveThreadHandoffFollowNavigation(departedShell, catalog(true, true), [TARGET_ENV]),
    ).toEqual({
      kind: "direct",
      params: {
        environmentId: TARGET_ENV,
        threadId: TARGET_THREAD,
      },
    });
  });
});
