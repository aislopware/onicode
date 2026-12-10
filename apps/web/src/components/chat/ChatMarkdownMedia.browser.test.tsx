import type { PreparedConnection } from "@onicode/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { authoredImageFrameStyle, ChatMarkdownAssetImage } from "./ChatMarkdownMedia";

// Every evaluation of the URL query is one mint: the first read, then one per refresh.
const assetQuery = vi.hoisted(() => ({ mints: 0 }));
vi.mock(import("~/state/assets"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const createUrl = Atom.family((key: string) =>
    Atom.make(() => {
      assetQuery.mints += 1;
      return AsyncResult.success({
        relativeUrl: key.includes(".mp4")
          ? `/asset/mint-${assetQuery.mints}/clip.mp4`
          : "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
    }).pipe(Atom.keepAlive),
  );
  const actual = await original();
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: (target: { readonly input: unknown }) => createUrl(JSON.stringify(target.input)),
    },
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const Option = await import("effect/Option");
  const { PrimaryConnectionTarget } = await import("@onicode/client-runtime/connection");
  const { EnvironmentId } = await import("@onicode/contracts");
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Local",
    httpBaseUrl: "http://localhost:1",
    wsBaseUrl: "ws://localhost:1",
  });
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
    target,
  };
  return {
    ...(await original()),
    usePreparedConnection: () => Option.some(prepared),
  };
});
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

describe("ChatMarkdownAssetImage", () => {
  it("loads a host video's new URL once the workspace changes", async () => {
    assetQuery.mints = 0;
    // Never visible, so the player keeps preload="none" and never requests the fake URL.
    using _observer = stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const video = (workspaceMutationId: string) => (
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "media-file",
          threadId: ThreadId.make("thread-1"),
          path: "/renders/clip.mp4",
        }}
        kind="video"
        alt="clip"
        workspaceMutationId={workspaceMutationId}
        // A height-only video keeps its 16:9 width instead of filling the row squashed.
        style={{ maxHeight: "min(30rem, 120px)" }}
        frameStyle={authoredImageFrameStyle(undefined, "120")}
      />
    );
    await using screen = await render(video("mutation-1"));
    await expect
      .element(screen.getByLabelText("clip"))
      .toHaveAttribute("src", "http://localhost:1/asset/mint-2/clip.mp4");
    expect(screen.getByLabelText("clip").element().getAttribute("style")).toContain(
      "max-width: min(100%, 30rem, 213.333",
    );

    await screen.rerender(video("mutation-2"));
    await expect
      .element(screen.getByLabelText("clip"))
      .toHaveAttribute("src", "http://localhost:1/asset/mint-3/clip.mp4");
  });
});
