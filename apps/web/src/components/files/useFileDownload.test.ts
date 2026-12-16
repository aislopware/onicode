import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = vi.hoisted(() => ({
  canRead: true,
  createUrl: vi.fn(async () => ({
    _tag: "Success",
    value: { relativeUrl: "/api/assets/t/a.zip" },
  })),
  download: vi.fn(async () => {}),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  // GT's testing entry renders the English source with no provider and no React.
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mSource };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canRead,
  readPreparedConnection: () => ({ httpBaseUrl: "https://host.example/" }) as never,
}));
vi.mock("~/state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.createUrl }));
vi.mock("../media/mediaContent", () => ({ downloadMedia: state.download }));
vi.mock("~/composerDraftStore", () => ({
  useComposerDraftStore: {
    getState: () => ({
      getDraftThreadByRef: (ref: { threadId: string }) =>
        ref.threadId === "draft-thread" ? {} : null,
    }),
  },
}));

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread-1");
const draftResource = {
  _tag: "draft-workspace-file",
  cwd: "/repo",
  path: "/repo/dist/a.zip",
  disposition: "attachment",
};

it.each([
  { thread: null, resource: draftResource },
  // A draft's Markdown preview knows its thread ref, which the server does not have yet.
  { thread: ThreadId.make("draft-thread"), resource: draftResource },
  // Servers older than draft downloads sign a draft's file only for previewable types.
  {
    thread: threadId,
    resource: { _tag: "media-file", threadId, path: "/repo/dist/a.zip", disposition: "attachment" },
  },
])(
  "saves the host file through an attachment asset URL, and only with file access ($resource._tag)",
  async ({ thread, resource }) => {
    state.canRead = true;
    state.createUrl.mockClear();
    await useFileDownload(environmentId, thread)!("/repo", Promise.resolve("/repo/dist/a.zip"));
    expect(state.download).toHaveBeenCalledWith("https://host.example/api/assets/t/a.zip", "a.zip");
    expect(state.createUrl).toHaveBeenCalledWith({ environmentId, input: { resource } });
    state.canRead = false;
    expect(useFileDownload(environmentId, thread)).toBeNull();
  },
);

it("starts one download of a file while it is in flight", async () => {
  state.canRead = true;
  state.createUrl.mockClear();
  const downloaded = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(() => downloaded.promise);
  const download = useFileDownload(environmentId, threadId)!;
  const first = download("/repo", "/repo/a.zip");
  await download("/repo", "/repo/a.zip");
  downloaded.resolve();
  await first;
  await download("/repo", "/repo/a.zip");
  expect(state.createUrl).toHaveBeenCalledTimes(2);
});
