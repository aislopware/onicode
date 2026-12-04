import { act, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  AssetSourceControlMediaUrlValidationError,
  AssetWorkspaceAssetNotFoundError,
  AuthFilesystemReadScope,
  EnvironmentId,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
} from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";
import { requireNativeModule } from "expo";
import type {
  AttachmentPreviewFile,
  downloadAttachmentForPreview,
} from "../../lib/attachmentDownload";
import type { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import type { useMediaActions } from "../../state/mediaActions";

const harness = vi.hoisted(() => ({
  refreshAssetUrl:
    vi.fn<(environmentId: string, resource: { url: string }) => Promise<string | null>>(),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  previews: [] as unknown[],
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  refreshAssetUrl: harness.refreshAssetUrl,
  useRefreshAssetUrl: (environmentId: string, resource: { url: string }) => () =>
    harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("./Dialog", () => ({ alert: harness.alert }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("./SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("./AppText", () => ({ AppText: () => null }));
vi.mock("../PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../MediaPreviewHeader", () => ({
  MediaPreviewHeader: ({
    media,
    draw,
  }: {
    media: ReturnType<typeof useMediaActions>;
    draw?: { onPress: () => void };
  }) => (
    <>
      {draw ? <button data-action="draw" onClick={draw.onPress} /> : null}
      {media.actions
        .filter(({ id }) => id === "save" || id === "save-to-library")
        .map(({ id, disabled, run, title }) => (
          <button
            key={id}
            data-action={id === "save" ? "share" : id}
            disabled={disabled}
            onClick={run}
          >
            {title}
          </button>
        ))}
    </>
  ),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
const grant = { authenticated: true, scopes: [AuthFilesystemReadScope] };
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: grant, error: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => AsyncResult.success(grant) },
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({ notificationAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Modal: () => null,
  Platform: { OS: "android", Version: 35 },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    if (!Header) return null;
    return (
      <>
        <Header imageIndex={index} />
        {props.images.map(({ uri }, imageIndex) => (
          <button key={uri} data-page={imageIndex} onClick={() => setIndex(imageIndex)} />
        ))}
      </>
    );
  },
}));

import { FilePreviewModal as AndroidFilePreviewModal } from "./FilePreviewModal.android";
import type {
  FilePreviewItem,
  FilePreviewSource,
  FilePreviewViewerProps,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";

function Viewer(props: FilePreviewViewerProps) {
  useState(() => harness.mounts++);
  harness.previews.push(props.source);
  const { onPresent } = props;
  // Stands in for the native presentation starting.
  useEffect(() => onPresent?.(() => harness.presentationFinished), [onPresent]);
  return null;
}

const environmentId = EnvironmentId.make("environment");
const image = (url: string): FilePreviewItem => ({
  kind: "image",
  environmentId,
  resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
});

async function openGallery(
  selected: FilePreviewItem,
  gallery: readonly FilePreviewItem[],
  progressiveGallery: boolean,
  onDraw?: (item: FilePreviewItem) => void,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.previews.length = 0;
  harness.mounts = 0;
  harness.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRequestClose = vi.fn();
  const source = { ...selected, gallery };
  await act(async () =>
    root.render(
      progressiveGallery ? (
        <FilePreviewSession
          source={source}
          onRequestClose={onRequestClose}
          progressiveGallery
          Viewer={Viewer}
          {...(onDraw ? { onDraw } : {})}
        />
      ) : (
        <AndroidFilePreviewModal
          source={source}
          onRequestClose={onRequestClose}
          {...(onDraw ? { onDraw } : {})}
        />
      ),
    ),
  );
  return {
    container,
    onRequestClose,
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

it.each(["completes", "fails"] as const)(
  "isolates Android gallery shares when the previous download %s after a swipe",
  async (outcome) => {
    const threadId = ThreadId.make("thread");
    const workspaceImage = (folder: string): FilePreviewItem => {
      const path = `${folder}/image.png`;
      const resource = { _tag: "media-file" as const, threadId, path };
      return {
        kind: "image",
        environmentId,
        resource,
        name: "image.png",
        actionsSource: { environmentId, resource, name: "image.png", mimeType: "image/png" },
      };
    };
    const first = workspaceImage("first");
    const second = workspaceImage("second");
    harness.refreshAssetUrl.mockImplementation(
      async (_environmentId, resource) =>
        "https://assets.test/" + ("path" in resource ? resource.path : resource.url),
    );
    const pendingFirst = Promise.withResolvers<void>();
    const pendingSecond = Promise.withResolvers<void>();
    harness.share
      .mockReset()
      .mockReturnValueOnce(pendingFirst.promise)
      .mockReturnValueOnce(pendingSecond.promise);
    await using preview = await openGallery(first, [first, second], false);
    const share = () => preview.container.querySelector<HTMLButtonElement>("[data-action=share]")!;

    await act(async () => share().click());
    expect(share().textContent).toBe("Opening share sheet…");
    const firstRequest = harness.share.mock.calls[0]![0];

    await act(async () =>
      preview.container.querySelector<HTMLButtonElement>("[data-page='1']")!.click(),
    );
    expect(share().textContent).toBe("Share");
    expect(share().disabled).toBe(false);
    expect(firstRequest.signal.aborted).toBe(true);

    await act(async () => share().click());
    expect(harness.share.mock.calls[1]?.[0].url).toBe("https://assets.test/second/image.png");
    await act(async () => {
      if (outcome === "fails") pendingFirst.reject(new Error("Download failed"));
      else pendingFirst.resolve();
    });
    expect(harness.alert).not.toHaveBeenCalled();
    expect(share().textContent).toBe("Opening share sheet…");

    await act(async () => pendingSecond.resolve());
    expect(share().disabled).toBe(false);
  },
);

it("hands the previous Android gallery image to the photo library once after a swipe", async () => {
  const remoteImage = (name: string): FilePreviewItem => {
    const uri = `https://assets.test/${name}`;
    return { ...image(uri), name, actionsSource: { uri, name, mimeType: "image/png" } };
  };
  const first = remoteImage("first.png");
  const second = remoteImage("second.png");
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => resource.url);
  const pending = Promise.withResolvers<AttachmentPreviewFile>();
  harness.download.mockReset().mockReturnValueOnce(pending.promise);
  const saveToMediaLibrary = vi.fn().mockRejectedValue(new Error("Library full"));
  vi.mocked(requireNativeModule).mockReturnValueOnce({ saveToMediaLibrary });
  await using preview = await openGallery(first, [first, second], false);

  await act(async () =>
    preview.container.querySelector<HTMLButtonElement>("[data-action=save-to-library]")!.click(),
  );
  expect(harness.download).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://assets.test/first.png" }),
  );
  await act(async () =>
    preview.container.querySelector<HTMLButtonElement>("[data-page='1']")!.click(),
  );
  expect(preview.container.querySelector<HTMLButtonElement>("[data-action=share]")!.disabled).toBe(
    false,
  );
  await act(async () =>
    preview.container.querySelector<HTMLButtonElement>("[data-page='0']")!.click(),
  );
  const saveImage = () =>
    preview.container.querySelector<HTMLButtonElement>("[data-action=save-to-library]")!;
  expect(saveImage().textContent).toBe("Saving image…");
  expect(saveImage().disabled).toBe(true);
  expect(preview.container.querySelector<HTMLButtonElement>("[data-action=share]")!.disabled).toBe(
    true,
  );
  await act(async () => saveImage().click());
  expect(harness.download).toHaveBeenCalledOnce();
  const uri = "file:///cache/first.png";
  await act(async () => pending.resolve({ uri, share: vi.fn(), dispose: vi.fn() }));

  expect(saveToMediaLibrary).toHaveBeenCalledOnce();
  expect(saveToMediaLibrary).toHaveBeenCalledWith(uri, "image/png", "first.png");
  expect(harness.alert).toHaveBeenCalledWith("Could not save image", "Library full");
  expect(saveImage().disabled).toBe(false);
});

it.each([true, false])(
  "keeps the gallery stable while a sibling is still resolving (progressive: %s)",
  async (progressiveGallery) => {
    const slow = Promise.withResolvers<string>();
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) =>
      resource.url.endsWith("slow.png") ? slow.promise : "https://signed.test/a.png",
    );
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [image("https://github.com/slow.png"), selected],
      progressiveGallery,
    );

    if (progressiveGallery) {
      expect(harness.previews.at(-1)).toMatchObject({
        kind: "image",
        selectedIndex: 1,
        images: [
          expect.not.objectContaining({ uri: expect.anything() }),
          { uri: "https://signed.test/a.png" },
        ],
      });
    } else {
      expect(harness.previews).toEqual([]);
    }
    await act(async () => slow.resolve("https://signed.test/slow.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      selectedIndex: 1,
      images: [{ uri: "https://signed.test/slow.png" }, { uri: "https://signed.test/a.png" }],
    });
    expect(harness.mounts).toBe(1);
  },
);

it.each([
  // The progressive viewer already gave the missing image a page; a viewer that waits opens without it.
  [
    true,
    1,
    [{ failed: true }, { uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }],
  ],
  [false, 0, [{ uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }]],
])(
  "opens the gallery when a sibling cannot be resolved (progressive: %s)",
  async (progressiveGallery, selectedIndex, images) => {
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
      if (resource.url.endsWith("missing.png")) throw new Error("not found");
      return `https://signed.test/${resource.url.split("/").pop()}`;
    });
    const selected = image("https://github.com/a.png");
    await using preview = await openGallery(
      selected,
      [image("https://github.com/missing.png"), selected, image("https://github.com/c.png")],
      progressiveGallery,
    );

    expect(preview.onRequestClose).not.toHaveBeenCalled();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.previews.at(-1)).toEqual({
      kind: "image",
      selectedIndex,
      images: images.map((page) => expect.objectContaining(page)),
    });
  },
);

it("draws on the image Android shows after a sibling that could not be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const onDraw = vi.fn<(item: FilePreviewItem) => void>();
  const selected = { ...image("https://github.com/c.png"), drawable: true };
  await using preview = await openGallery(
    selected,
    [{ ...image("https://github.com/missing.png"), drawable: true }, selected],
    false,
    onDraw,
  );

  await act(async () =>
    preview.container.querySelector<HTMLButtonElement>("[data-action=draw]")!.click(),
  );

  expect(onDraw).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url: "https://github.com/c.png" },
    }),
  );
});

it("closes the preview when the selected image cannot be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const selected = image("https://github.com/missing.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/a.png"), selected],
    true,
  );

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

const previewSvgXml =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100%"><title>café ☕</title></svg>';
const previewSvgBase64 = Buffer.from(previewSvgXml).toString("base64");
it.each([
  `DATA:IMAGE/SVG+XML;BASE64,${previewSvgBase64}#demo`,
  `data:IMAGE/SVG+XML;charset=utf-8,${encodeURIComponent(previewSvgXml)}`,
])("passes a canonical inline SVG data URL to the Android viewer: %s", async (uri) => {
  const selected = { kind: "image", uri } as const;
  await using preview = await openGallery(selected, [selected], false);

  expect(preview.onRequestClose).not.toHaveBeenCalled();
  expect(harness.previews.at(-1)).toMatchObject({
    kind: "image",
    images: [{ uri: `data:image/svg+xml;base64,${previewSvgBase64}` }],
  });
});

it("loads host media directly when the server cannot fetch that host", async () => {
  const url = "https://source.tanstack.com/acme/app/assets/shot.png";
  harness.refreshAssetUrl.mockRejectedValue(new AssetSourceControlMediaUrlValidationError({}));
  const selected = image(url);
  await using preview = await openGallery(selected, [selected], false);

  expect(preview.onRequestClose).not.toHaveBeenCalled();
  expect(harness.previews.at(-1)).toMatchObject({ kind: "image", images: [{ uri: url }] });
});

it("names the checked path when the server cannot find the file", async () => {
  const resource = {
    _tag: "media-file" as const,
    threadId: ThreadId.make("thread"),
    path: "v2/extended/duo-color-3-extended-FINAL.png",
  };
  const checkedPath = "/repo/v2/extended/duo-color-3-extended-FINAL.png";
  harness.refreshAssetUrl.mockRejectedValue(
    new AssetWorkspaceAssetNotFoundError({ resource, checkedPath }),
  );
  const selected: FilePreviewItem = { kind: "image", environmentId, resource };
  await using preview = await openGallery(selected, [selected], false);

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledWith(
    "Could not open preview",
    expect.stringContaining(checkedPath),
  );
  expect(harness.alert.mock.calls[0]?.[1]).not.toMatch(/reconnect/i);
});

it.each([
  // Still on screen: a source the caller rebuilt is the presentation that is open.
  ["image", false, "rebuilt", 1],
  // The native viewer closed but its close has not reached the caller, which still holds the item.
  // A re-render keeps the caller's source; a re-tap hands over a new one for the same item.
  ["image", true, "unchanged", 1],
  ["image", true, "rebuilt", 2],
  // A PDF is still resolving, so its viewer never presented and nothing restarts it.
  ["pdf", true, "rebuilt", 1],
] as const)(
  "an open %s, native viewer finished: %s, source %s: starts %i time(s)",
  async (kind, finished, next, starts) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.presentationFinished = false;
    harness.refreshAssetUrl.mockReset();
    if (kind === "image") harness.refreshAssetUrl.mockResolvedValue("https://signed.test/a.png");
    else harness.refreshAssetUrl.mockReturnValue(new Promise(() => {}));
    const selected: FilePreviewItem = { ...image("https://github.com/a.png"), kind };
    const root = createRoot(document.createElement("div"));
    await using _root = { [Symbol.asyncDispose]: () => act(async () => root.unmount()) };
    const render = (source: FilePreviewSource) =>
      act(async () =>
        root.render(
          <FilePreviewSession
            source={source}
            onRequestClose={() => {}}
            progressiveGallery
            Viewer={Viewer}
          />,
        ),
      );
    const opened = { ...selected, gallery: [selected] };
    await render(opened);
    harness.presentationFinished = finished;
    await render(next === "unchanged" ? opened : { ...selected, gallery: [selected] });
    expect(harness.refreshAssetUrl).toHaveBeenCalledTimes(starts);
  },
);

it("does not carry a presented viewer over to a different item that is still resolving", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.presentationFinished = true;
  harness.refreshAssetUrl.mockReset();
  harness.refreshAssetUrl.mockImplementation((_environmentId, resource) =>
    resource.url.endsWith("a.png")
      ? Promise.resolve("https://signed.test/a.png")
      : new Promise(() => {}),
  );
  const shown = image("https://github.com/a.png");
  const resolving: FilePreviewItem = { ...image("https://github.com/b.pdf"), kind: "pdf" };
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: () => act(async () => root.unmount()) };
  const render = (item: FilePreviewItem) =>
    act(async () =>
      root.render(
        <FilePreviewSession
          source={{ ...item, gallery: [item] }}
          onRequestClose={() => {}}
          progressiveGallery
          Viewer={Viewer}
        />,
      ),
    );
  await render(shown);
  await render(resolving);
  await render(resolving);
  expect(
    harness.refreshAssetUrl.mock.calls.filter(([, r]) => r.url.endsWith("b.pdf")),
  ).toHaveLength(1);
});
