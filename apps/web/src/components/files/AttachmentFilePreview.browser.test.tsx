import DocumentPages, { sanitizeDocumentHtml } from "./DocumentPages";
import { act, fakeTimers, render, stubGlobal, type Screen } from "../../../test/render";
import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

// Prepare the real worker before tests; Vite's worker transform adds a large inline source map.
const { refresh, assetUrlState, pdfOpens, pdfWorkerUrl } = await vi.hoisted(async () => {
  const { default: source } = await import("pdfjs-dist/build/pdf.worker.min.mjs?raw");
  return {
    refresh: vi.fn<() => Promise<string | null>>(),
    assetUrlState: vi.fn<() => import("~/assets/assetUrls").AssetUrlState>(),
    pdfOpens: [] as Array<(task: import("pdfjs-dist").PDFDocumentLoadingTask) => void>,
    pdfWorkerUrl: URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
  };
});

vi.mock(import("pdfjs-dist/build/pdf.worker.min.mjs?url"), () => ({
  default: pdfWorkerUrl,
}));

// Like the real hook, the callback is a new function whenever its resource object is.
const refreshers = new WeakMap<object, () => Promise<string | null>>();
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: (_environmentId, resource) => {
    if (!resource) return refresh;
    let callback = refreshers.get(resource);
    if (!callback) refreshers.set(resource, (callback = () => refresh()));
    return callback;
  },
  useAssetUrlState: assetUrlState,
}));
// Hands each document pdf.js opens to the PDF test, which awaits its load instead of a poll window.
vi.mock(import("./pdfDocument"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openPdf: (bytes) => {
      const task = actual.openPdf(bytes);
      pdfOpens.shift()?.(task);
      return task;
    },
  };
});
// The real source view highlights through a worker pool; the text it receives is what matters here.
// Never load the original: its highlighter graph can outlast waitFor on a cold CI browser.
vi.mock(import("./ReadOnlySourcePreview"), () => ({
  default: ({ text, wordWrap }: { text: string; wordWrap?: boolean }) => (
    <pre data-word-wrap={String(wordWrap)}>{text}</pre>
  ),
}));

// The Word engine compiles about 30 MB of WebAssembly in a fresh worker per document, which took
// 10-17 s per test on loaded CI runners. These tests cover fetching, preparation and remounts, so
// the stand-in shows the prepared body's text instead of laying it out.
vi.mock(import("./office/WordDocument"), async () => {
  const { use } = await import("react");
  const { zipEntries } = await import("../../../test/zip");
  const texts = new WeakMap<ArrayBuffer, Promise<string>>();
  const read = async (bytes: ArrayBuffer) =>
    zipEntries(bytes)
      .text("word/document.xml")!
      .replace(/<[^>]+>/g, " ");
  return {
    default: ({ bytes }: { bytes: ArrayBuffer }) => {
      let text = texts.get(bytes);
      if (!text) texts.set(bytes, (text = read(bytes)));
      return <pre>{use(text)}</pre>;
    },
  };
});

import { AttachmentFilePreview } from "./AttachmentFilePreview";
import LargeTextViewer from "./LargeTextViewer";
import NotebookPreview from "./NotebookPreview";
import { I18nProvider } from "~/i18n/I18nProvider";
import VirtualTablePreview from "./VirtualTablePreview";
import { MermaidFilePreview } from "./MermaidFilePreview";
import { testLocale } from "../../../test/locale";
import { zipFixture } from "../../../test/zip";
import BinaryViewer from "./BinaryViewer";
import demoDmgUrl from "../../../test/fixtures/disk-images/demo.dmg?url";
import type { TextPreviewResult } from "./largeTextProtocol";
import type { ReactElement } from "react";
import type { OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol";
import { ToastProvider } from "~/components/ui/toast";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";

// Real worker imports and WASM initialization can exceed waitFor's default second
// when the full browser project runs concurrently on CI.
describe("bounded binary previews", () => {
  it("names archive folders whose paths have leading slashes, repeated slashes or ./", async () => {
    const bytes = new Uint8Array(4608);
    const write = (offset: number, value: string) =>
      bytes.set(new TextEncoder().encode(value), offset);
    const member = (offset: number, name: string, content: string, type = "0") => {
      write(offset, name);
      write(offset + 124, content.length.toString(8).padStart(11, "0") + "\0");
      bytes.fill(32, offset + 148, offset + 156);
      write(offset + 156, type);
      write(
        offset + 148,
        bytes
          .subarray(offset, offset + 512)
          .reduce((sum, byte) => sum + byte, 0)
          .toString(8)
          .padStart(6, "0") + "\0 ",
      );
      write(offset + 512, content);
    };
    member(0, "/a//hello.txt", "nested hello");
    member(1024, "a/hello.txt", "plain hello");
    // `tar cf x.tar .` names every member from "./"; `tar cf x.tar a/./dot.txt` keeps the inner one.
    member(2048, "./a/./dot.ipynb", "dot hello");
    // ...and starts with a directory member for the root itself, named ".".
    member(3072, ".", "", "5");
    member(3584, "a/notes.rtf", "{\\rtf1 rtf hello}");
    const src = URL.createObjectURL(new Blob([bytes]));
    try {
      await using screen = await render(<BinaryViewer src={src} name="paths.tar" kind="archive" />);
      const buttons = () => [
        ...screen.container.querySelectorAll<HTMLButtonElement>("tbody button"),
      ];
      const rows = () => buttons().map((button) => button.textContent);
      const back = () =>
        screen.container.querySelector<HTMLButtonElement>('[aria-label="Back to archive"]')!;
      const preview = () => screen.container.querySelector("pre")?.textContent;
      await vi.waitFor(() => expect(rows()).toEqual(["a"]), 10_000);
      await act(() => buttons()[0]!.click());
      await vi.waitFor(() =>
        expect(rows()).toEqual(["dot.ipynb", "hello.txt", "hello.txt", "notes.rtf"]),
      );
      await act(() => buttons()[1]!.click());
      await vi.waitFor(() => expect(preview()).toContain("nested hello"), 10_000);
      await act(() => back().click());
      await act(() => buttons()[2]!.click());
      await vi.waitFor(() => expect(preview()).toContain("plain hello"), 10_000);
      await act(() => back().click());
      await act(() => buttons()[0]!.click());
      await vi.waitFor(() => expect(preview()).toContain("dot hello"), 10_000);
      await act(() => back().click());
      await act(() => buttons()[3]!.click());
      await vi.waitFor(() => expect(preview()).toContain("rtf hello"), 10_000);
      await act(() => back().click());
      await vi.waitFor(() =>
        expect(rows()).toEqual(["dot.ipynb", "hello.txt", "hello.txt", "notes.rtf"]),
      );
      const parent = () =>
        screen.container.querySelector<HTMLButtonElement>('[aria-label="Parent folder"]')!;
      await act(() => parent().click());
      expect(parent().disabled).toBe(true);
      expect(rows()).toEqual(["a"]);
    } finally {
      URL.revokeObjectURL(src);
    }
  });

  it("lays out right-to-left archive entry names right to left", async () => {
    const src = URL.createObjectURL(
      new Blob([
        new Uint8Array(
          zipFixture({
            "דוח שנתי מפורט לשנה הקודמת.txt": "שלום",
            "readme.txt": "hello",
          }),
        ),
      ]),
    );
    try {
      await using screen = await render(<BinaryViewer src={src} name="docs.zip" kind="archive" />);
      const names = () => [
        ...screen.container.querySelectorAll<HTMLSpanElement>("tbody button > span"),
      ];
      await vi.waitFor(() => expect(names()).toHaveLength(2), 10_000);
      const hebrew = names().find((name) => name.textContent?.startsWith("דוח"))!;
      expect(hebrew.getAttribute("dir")).toBe("rtl");
      await act(() => hebrew.closest("button")!.click());
      await vi.waitFor(() =>
        expect(screen.container.querySelector("pre")?.textContent).toBe("שלום"),
      );
      const heading = [...screen.container.querySelectorAll("span")].find(
        (span) => span.textContent === "דוח שנתי מפורט לשנה הקודמת.txt",
      );
      expect(heading?.getAttribute("dir")).toBe("rtl");
    } finally {
      URL.revokeObjectURL(src);
    }
  });

  it("cancels an in-flight disk image member read when leaving it", async () => {
    const transform = async (bytes: Uint8Array<ArrayBuffer>, stream: GenericTransformStream) =>
      new Uint8Array(
        await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer(),
      );
    const toBase64 = (bytes: Uint8Array) =>
      btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    const demo = new Uint8Array(await (await fetch(demoDmgUrl)).arrayBuffer());
    const rawFiles = await transform(
      demo.slice(5774, 5774 + 235),
      new DecompressionStream("deflate"),
    );
    // Split demo.dmg's shared data chunk so Info.plist and Demo occupy separate uncached ranges.
    const fileChunks = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        transform(
          rawFiles.slice(index * 4096, (index + 1) * 4096),
          new CompressionStream("deflate"),
        ),
      ),
    );
    const parts = [demo.subarray(6402, 6402 + 5511), ...fileChunks];
    const offsets: number[] = [];
    let offset = 0;
    for (const part of parts) {
      offsets.push(offset);
      offset += part.length;
    }
    const chunks = [
      [0x80000005, 0, 2010, offsets[0]!, parts[0]!.length],
      [0, 2010, 1686, 0, 0],
      ...fileChunks.map(
        (chunk, index) =>
          [0x80000005, 3696 + index * 8, 8, offsets[index + 1]!, chunk.length] as const,
      ),
      [0xffffffff, 3728, 0, 0, 0],
    ] as const;
    const table = new Uint8Array(204 + chunks.length * 40);
    const tableView = new DataView(table.buffer);
    table.set(new TextEncoder().encode("mish"));
    tableView.setUint32(4, 1);
    tableView.setBigUint64(16, 3728n);
    tableView.setUint32(200, chunks.length);
    chunks.forEach(([type, start, count, chunkOffset, length], index) => {
      const at = 204 + index * 40;
      tableView.setUint32(at, type);
      tableView.setBigUint64(at + 8, BigInt(start));
      tableView.setBigUint64(at + 16, BigInt(count));
      tableView.setBigUint64(at + 24, BigInt(chunkOffset));
      tableView.setBigUint64(at + 32, BigInt(length));
    });
    const plist = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>resource-fork</key><dict><key>blkx</key><array><dict><key>CFName</key><string>disk image (Apple_HFS : 0)</string><key>Data</key><data>${toBase64(table)}</data></dict></array></dict></dict></plist>`,
    );
    const trailer = new Uint8Array(512);
    const trailerView = new DataView(trailer.buffer);
    trailer.set(new TextEncoder().encode("koly"));
    trailerView.setUint32(4, 4);
    trailerView.setUint32(8, 512);
    trailerView.setBigUint64(32, BigInt(offset));
    trailerView.setBigUint64(216, BigInt(offset));
    trailerView.setBigUint64(224, BigInt(plist.length));
    trailerView.setBigUint64(492, 3728n);
    const image = new Uint8Array(offset + plist.length + trailer.length);
    let cursor = 0;
    for (const part of [...parts, plist, trailer]) {
      image.set(part, cursor);
      cursor += part.length;
    }
    const infoRange = `bytes=${offsets[2]!}-${offsets[2]! + fileChunks[1]!.length - 1}`;

    const session = cdp();
    let heldNetworkId: string | undefined;
    const failed = vi.fn();
    const onAttached = (event: { sessionId: string }) => {
      void session
        .send("Target.sendMessageToTarget", {
          sessionId: event.sessionId,
          message: JSON.stringify({ id: 1, method: "Network.enable" }),
        })
        .catch(() => undefined);
    };
    const onTargetMessage = (event: { message: string }) => {
      const parsed = JSON.parse(event.message) as { method?: string; params?: unknown };
      if (parsed.method === "Network.loadingFailed") failed(parsed.params);
    };
    const onPaused = (event: {
      requestId: string;
      networkId?: string;
      request: { headers: Record<string, string> };
    }) => {
      const range = event.request.headers.Range ?? event.request.headers.range ?? "";
      if (range === infoRange) {
        heldNetworkId = event.networkId;
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return;
      const start = match[1] ? Number(match[1]) : image.length - Number(match[2]);
      const end = match[1] && match[2] ? Number(match[2]) : image.length - 1;
      const slice = image.subarray(start, end + 1);
      void session
        .send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: 206,
          responseHeaders: [
            { name: "Content-Range", value: `bytes ${start}-${end}/${image.length}` },
            { name: "Content-Length", value: String(slice.length) },
          ],
          body: toBase64(slice),
        })
        .catch(() => undefined);
    };
    session.on("Target.attachedToTarget", onAttached);
    session.on("Target.receivedMessageFromTarget", onTargetMessage);
    session.on("Fetch.requestPaused", onPaused);
    try {
      await session.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: false,
      });
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/split-demo.dmg" }] });
      await using screen = await render(
        <BinaryViewer src="/split-demo.dmg" name="split-demo.dmg" kind="archive" />,
      );
      await vi.waitFor(
        () => expect(screen.getByRole("button", { name: "Demo.app" }).query()).not.toBeNull(),
        10_000,
      );
      await screen.getByRole("button", { name: "Demo.app" }).click();
      await screen.getByRole("button", { name: "Contents" }).click();
      await screen.getByRole("button", { name: "Info.plist" }).click();
      await vi.waitFor(() => expect(heldNetworkId).toBeDefined());
      await screen.getByRole("button", { name: "Back to archive" }).click();
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(
          expect.objectContaining({ requestId: heldNetworkId, canceled: true }),
        ),
      );
      await screen.getByRole("button", { name: "MacOS" }).click();
      await screen.getByRole("button", { name: "Demo" }).click();
      await vi.waitFor(
        () => expect(screen.container.querySelector("pre")?.textContent).toContain("#!/bin/sh"),
        10_000,
      );
    } finally {
      session.off("Target.attachedToTarget", onAttached);
      session.off("Target.receivedMessageFromTarget", onTargetMessage);
      session.off("Fetch.requestPaused", onPaused);
      await session.send("Fetch.disable");
      await session.send("Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: false,
      });
    }
  });

  it.each([320, 1280])(
    "shows generated SQLite columns and retains picker focus at %i px",
    async (width) => {
      await page.viewport(width, 800);
      const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
        import("sql.js"),
        import("sql.js/dist/sql-wasm.wasm?url"),
      ]);
      const SQL = await initSqlJs({
        locateFile: () => wasmUrl,
        useOldExtensionFunctions: false,
      });
      const database = new SQL.Database();
      database.run(
        "CREATE TABLE sqliteData (price INTEGER, quantity INTEGER, total INTEGER GENERATED ALWAYS AS (price * quantity) STORED, doubled INTEGER GENERATED ALWAYS AS (price * 2) VIRTUAL); INSERT INTO sqliteData(price, quantity) VALUES (7, 3); CREATE TABLE zzInventory (stock INTEGER); INSERT INTO zzInventory VALUES(42)",
      );
      const src = URL.createObjectURL(new Blob([new Uint8Array(database.export())]));
      database.close();
      try {
        await using screen = await render(
          <BinaryViewer src={src} name="orders.sqlite" kind="sqlite" />,
        );
        await vi.waitFor(
          () =>
            expect([...screen.container.querySelectorAll("th")].map((x) => x.textContent)).toEqual([
              "price",
              "quantity",
              "total",
              "doubled",
            ]),
          10_000,
        );
        expect([...screen.container.querySelectorAll("td")].map((x) => x.textContent)).toEqual([
          "7",
          "3",
          "21",
          "14",
        ]);
        const trigger = screen.container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!;
        await act(() => trigger.focus());
        await userEvent.keyboard("{Enter}");
        const inventory = page.getByRole("option", { name: "zzInventory (1 row)" });
        // Arrow keys pressed before the popup highlights the selected table are dropped.
        await expect
          .element(page.getByRole("option", { name: "sqliteData (1 row)" }))
          .toHaveAttribute("data-highlighted");
        await userEvent.keyboard("{ArrowDown}");
        await expect.element(inventory).toHaveAttribute("data-highlighted");
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() =>
          expect([...screen.container.querySelectorAll("td")].map((x) => x.textContent)).toEqual([
            "42",
          ]),
        );
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
        await userEvent.keyboard("{Enter}");
        await expect
          .element(page.getByRole("option", { name: "zzInventory (1 row)" }))
          .toBeVisible();
        await userEvent.keyboard("{Escape}");
      } finally {
        URL.revokeObjectURL(src);
      }
    },
  );

  it("previews a draft SVG from a data URL, like archive images", async () => {
    const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'], {
      type: "image/svg+xml",
    });
    await using screen = await render(
      <AttachmentFilePreview
        name="logo.svg"
        mimeType="image/svg+xml"
        sizeBytes={file.size}
        file={file}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/svg\+xml;base64,/,
      ),
    );
  });

  it("reads a draft SVG again when retry is clicked after a failed read", async () => {
    const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'], {
      type: "image/svg+xml",
    });
    const read = file.arrayBuffer.bind(file);
    const arrayBuffer = vi
      .fn<() => Promise<ArrayBuffer>>()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockImplementation(read);
    Object.defineProperty(file, "arrayBuffer", { value: arrayBuffer });
    await using screen = await render(
      <AttachmentFilePreview
        name="logo.svg"
        mimeType="image/svg+xml"
        sizeBytes={file.size}
        file={file}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
        "The attachment is unavailable.",
      ),
    );
    await screen.getByRole("button", { name: "Try again" }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/svg\+xml;base64,/,
      ),
    );
    expect(arrayBuffer).toHaveBeenCalledTimes(2);
  });
});

describe("large text preview recovery", () => {
  it("retains the workspace viewer across URL renewals and reloads revisions and manual refreshes", async () => {
    const { WorkspaceLargeTextPreview } = await import("./FilePreviewPanel");
    const original = URL.createObjectURL(new Blob(["original\n".repeat(1000)]));
    const changed = URL.createObjectURL(new Blob(["changed\n".repeat(1000)]));
    const workers: Worker[] = [];
    const indexed: Promise<void>[] = [];
    using _worker = stubGlobal(
      "Worker",
      class extends Worker {
        constructor(...args: ConstructorParameters<typeof Worker>) {
          super(...args);
          workers.push(this);
          indexed.push(
            new Promise((resolve) =>
              this.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
                if (event.data.type === "meta" && event.data.complete) resolve();
              }),
            ),
          );
        }
      },
    );
    const preview = (mutation: string, key = 0) => (
      <div style={{ display: "flex", flexDirection: "column", height: 400, width: 600 }}>
        <WorkspaceLargeTextPreview
          key={key}
          environmentId={EnvironmentId.make("test")}
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          absolutePath="/repo/large.txt"
          draftCwd={null}
          name="large.txt"
          delimiter={null}
          markdownCwd={null}
          copyContents={{ current: null }}
          preview=""
          previewPending={false}
          // Past the highlighted-source cap, so the worker-backed viewer under test renders.
          sizeBytes={128 * 1024 * 1024}
          workspaceMutationId={mutation}
          revealLine={null}
          revealRequestId={0}
          wordWrap
        />
      </div>
    );
    const state = (url: string, fileRevision?: string) =>
      assetUrlState.mockReturnValue({
        _tag: "Success",
        url,
        expiresAt: Date.now() + 3_600_000,
        ...(fileRevision === undefined ? {} : { fileRevision }),
      });
    refresh.mockResolvedValue(`${original}#renewed`);
    try {
      state(`${original}#initial`, "one");
      await using screen = await render(preview("first"));
      await vi.waitFor(() => expect(workers).toHaveLength(1));
      await vi.waitFor(() => expect(screen.container.textContent).toContain("original"));
      // A cold worker can take longer than waitFor allows to load and index on CI.
      await indexed[0];
      await vi.waitFor(() => expect(screen.container.textContent).toContain("1,000 lines"));
      const viewport = screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
      await act(() =>
        viewport.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 250, bubbles: true, cancelable: true }),
        ),
      );
      await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
      const scrollTop = viewport.scrollTop;
      state(`${original}#renewed`, "one");
      await screen.rerender(preview("unrelated-command"));
      expect(screen.container.querySelector('[tabindex="0"]')).toBe(viewport);
      expect(viewport.scrollTop).toBe(scrollTop);
      expect(workers).toHaveLength(1);
      state(`${changed}#updated`, "two");
      await screen.rerender(preview("file-edit"));
      // The prefetched first screen paints before the worker starts, so wait for the worker itself.
      await vi.waitFor(() => expect(workers).toHaveLength(2));
      await vi.waitFor(() => expect(screen.container.textContent).toContain("changed"));
      await screen.rerender(preview("file-edit", 1));
      await vi.waitFor(() => expect(workers).toHaveLength(3));
      await vi.waitFor(() => expect(screen.container.textContent).toContain("changed"));
      state(`${original}#legacy`);
      await screen.rerender(preview("legacy-edit", 1));
      await vi.waitFor(() => expect(workers).toHaveLength(4));
      await vi.waitFor(() => expect(screen.container.textContent).toContain("original"));
      assetUrlState.mockReturnValue({ _tag: "Failure" });
      await screen.rerender(preview("legacy-edit", 1));
      expect(screen.container.textContent).toContain("Unable to load file preview.");
      refresh.mockClear();
      refresh.mockImplementation(async () => {
        state(`${changed}#retried`);
        return changed;
      });
      await screen.getByRole("button", { name: "Try again" }).click();
      expect(refresh).toHaveBeenCalledOnce();
      await screen.rerender(preview("legacy-edit", 1));
      await vi.waitFor(() => expect(screen.container.textContent).toContain("changed"));
      expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      URL.revokeObjectURL(original);
      URL.revokeObjectURL(changed);
    }
  });

  it("stops inside a tall row a wheel notch reaches instead of skipping it", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name="tall.csv"
          count={100}
          columns={1}
          source
          wrap
          getRows={(page) =>
            Array.from({ length: 32 }, (_, i) =>
              // Row 86 is the last before the native tail of a 400px viewport.
              page * 32 + i === 1 || page * 32 + i === 86
                ? ["wrapped source text ".repeat(500)]
                : ["short"],
            )
          }
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    const row = () => screen.container.querySelector<HTMLElement>('[data-preview-row="1"]');
    await vi.waitFor(() => expect(row()?.offsetHeight).toBeGreaterThan(1000));
    const offset = () =>
      viewport().getBoundingClientRect().top - row()!.getBoundingClientRect().top;
    const height = row()!.offsetHeight;
    const wheel = (deltaY: number) =>
      act(() =>
        viewport().dispatchEvent(
          new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
        ),
      );
    const before = offset();
    await wheel(100);
    await vi.waitFor(() => expect(offset() - before).toBeCloseTo(100, 0));
    // Past the row, so it unmounts, and back up into it by its measured height.
    await wheel(height - 100 - before + 3 * 29);
    await vi.waitFor(() => expect(row()).toBeNull());
    await wheel(-(3 * 29 + 100));
    await vi.waitFor(() => expect(offset()).toBeCloseTo(height - 100, 0));
    // Two notches up out of the tail before a render leaves it both walk the tall row's height,
    // once a visit has measured it.
    const end = () =>
      act(() =>
        viewport().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
      );
    const tail = () => screen.container.querySelector<HTMLElement>('[data-preview-row="99"]');
    const tallAboveTail = () =>
      screen.container.querySelector<HTMLElement>('[data-preview-row="86"]');
    await end();
    await vi.waitFor(() => expect(tail()).not.toBeNull());
    await wheel(-300);
    await vi.waitFor(() => expect(tallAboveTail()?.offsetHeight).toBeGreaterThan(1000));
    await end();
    await vi.waitFor(() => expect(tallAboveTail()).toBeNull());
    const tailTop = () => screen.container.querySelector<HTMLElement>('[data-preview-row="87"]')!;
    const above = tailTop().getBoundingClientRect().top - viewport().getBoundingClientRect().top;
    await act(() => {
      for (const deltaY of [-100, -100]) {
        viewport().dispatchEvent(
          new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
        );
      }
    });
    await vi.waitFor(() =>
      expect(
        tallAboveTail()!.getBoundingClientRect().bottom - viewport().getBoundingClientRect().top,
      ).toBeCloseTo(above + 200, 0),
    );
  });

  it("measures more huge offscreen cells than React's nested-update limit across frames", async () => {
    // 65 cells shown at 2,000 characters fill one 128K-character measuring batch, so every row
    // needs its own pass.
    const huge = "word ".repeat(26_000);
    const rows = Array.from({ length: 60 }, (_, index) => [
      `r${index}`,
      "",
      "",
      ...Array.from({ length: 65 }, () => huge),
    ]);
    // Laying out these cells takes seconds; this test is about how the passes are scheduled.
    const layout = HTMLElement.prototype.getBoundingClientRect;
    using _layout = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.firstChild?.nodeValue?.startsWith("word word")
          ? new DOMRect(0, 0, 128, 4_000)
          : layout.call(this);
      });
    // 128px columns in a 300px viewport keep column 3 offscreen; 1800px tall fits all 60 rows, so
    // they mount together as the native tail.
    await using screen = await render(
      <div style={{ display: "flex", height: 1800, width: 300 }}>
        <VirtualTablePreview
          name="huge-cells.csv"
          count={rows.length}
          columns={68}
          // Two 32-row pages.
          getRows={(page) => rows.slice(page * 32, page * 32 + 32)}
        />
      </div>,
    );
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-preview-row="${index}"]`);

    await vi.waitFor(() => expect(row(59)?.getBoundingClientRect().height).toBeGreaterThan(1_000), {
      timeout: 10_000,
    });
    expect(screen.container.querySelector('[role="table"]')).not.toBeNull();
  });

  it.each([
    { style: { height: 400 }, boundary: true },
    // Zoom leaves the real scroll bottom a fraction of a pixel short of the track's end.
    { style: { height: 400.5, zoom: 1.1 }, boundary: false },
  ])(
    "lines up tall rows and reaches the bottom with one End press: %o",
    async ({ style, boundary }) => {
      const lines = (count: number) => Array.from({ length: count }, (_, i) => `L${i}`).join("\n");
      const tall: Record<number, string> = {
        1: lines(20),
        8: lines(100),
        10: lines(100),
        54: lines(100),
      };
      const header = ["a", "b", "c", "d"];
      const rows = [
        header,
        ...Array.from({ length: 54 }, (_, i) => [`r${i + 1}`, "", "", tall[i + 1] ?? ""]),
      ];
      await using screen = await render(
        <div style={{ display: "flex", width: 300, ...style }}>
          <VirtualTablePreview
            name="tall-tail.csv"
            count={rows.length}
            columns={4}
            header={header}
            getRows={(page) => rows.slice(page * 32, page * 32 + 32)}
          />
        </div>,
      );
      const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
      const row = (index: number) =>
        screen.container.querySelector<HTMLElement>(`[data-preview-row="${index}"]`);
      await vi.waitFor(() => expect(row(1)?.offsetHeight).toBeGreaterThan(200));
      if (boundary) {
        // Row 8 starts 7 rows into a track scaled by 1193 / 1189, at 203.68px; 203px lands just
        // short of it, which must still line up row 8 with the top.
        await act(() => {
          viewport().scrollTop = 203;
          viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        await vi.waitFor(() =>
          expect(
            Math.abs(row(8)!.getBoundingClientRect().top - viewport().getBoundingClientRect().top),
          ).toBeLessThan(2),
        );
      }
      await act(() =>
        viewport().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
      );
      await vi.waitFor(() =>
        expect(
          Math.abs(
            row(54)!.getBoundingClientRect().bottom - viewport().getBoundingClientRect().bottom,
          ),
        ).toBeLessThan(2),
      );
    },
  );

  it("neither mounts nor measures rows above or below a huge offscreen cell that fills the viewport", async () => {
    const huge = "word ".repeat(26_000);
    const rows = Array.from({ length: 100 }, (_, index) => [`r${index}`, "", "", huge]);
    using layouts = vi.spyOn(Element.prototype, "getBoundingClientRect");
    // 100 rows overflow the 400px viewport, so the top of the file is not the native tail.
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 300 }}>
        <VirtualTablePreview
          name="huge-cells.csv"
          count={rows.length}
          columns={4}
          getRows={(page) => rows.slice(page * 32, page * 32 + 32)}
        />
      </div>,
    );
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-preview-row="${index}"]`);
    const mountedRows = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("[data-preview-row]"),
        (node) => node.dataset.previewRow,
      );
    // Only the probe lays out the offscreen column's text.
    const probeLayouts = () =>
      layouts.mock.contexts.filter((node) => (node as Element).textContent?.startsWith("word "));

    await vi.waitFor(() => {
      expect(row(1)?.getBoundingClientRect().height).toBeGreaterThan(1_000);
      expect(mountedRows()).toEqual(["0", "1"]);
    });
    expect(probeLayouts()).toHaveLength(2);

    // A scrollbar drag to 1365px starts the viewport inside row 47, mid-way through rows 32-63.
    layouts.mockClear();
    const viewport = screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    await act(() => {
      viewport.scrollTop = 1365;
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(row(48)?.getBoundingClientRect().height).toBeGreaterThan(1_000);
      expect(mountedRows()).toEqual(["47", "48"]);
    });
    expect(probeLayouts()).toHaveLength(2);
  });

  it.each([
    { name: "huge-word.csv", source: false, shown: 2_000, kept: 2_000 },
    { name: "huge-line.txt", source: true, shown: 10_000, kept: 10_000 },
    // An emoji across the cut stays whole.
    { name: "emoji-at-cut.csv", source: false, shown: 2_000, kept: 1_999 },
  ])("never lays out more than $shown characters of $name's huge word", async (input) => {
    const huge =
      input.kept < input.shown
        ? "a".repeat(input.kept) + "😀" + "a".repeat(130_000 - input.kept - 2)
        : "a".repeat(130_000);
    // Every text node the preview adds, the column-sizing table and the probe included.
    let longest = 0;
    let longestSizing = 0;
    const read = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          const walker = document.createTreeWalker(added, NodeFilter.SHOW_TEXT);
          for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
            if (node.nodeType === Node.TEXT_NODE) {
              const length = node.nodeValue?.length ?? 0;
              longest = Math.max(longest, length);
              if (node.parentElement?.closest('table[aria-hidden="true"]')) {
                longestSizing = Math.max(longestSizing, length);
              }
            }
          }
        }
      }
    };
    const observer = new MutationObserver(read);
    observer.observe(document.body, { childList: true, subtree: true });
    using _observer = { [Symbol.dispose]: () => observer.disconnect() };
    const header = ["id", huge, "c", "d"];
    const rows = input.source
      ? [[huge], ["short"]]
      : [header, ["r1", huge, "", ""], ["r2", "", "", huge], ["r3", "", "", ""]];
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name={input.name}
          count={rows.length}
          columns={input.source ? 1 : 4}
          header={input.source ? undefined : header}
          source={input.source}
          wrap={input.source}
          getRows={() => rows}
        />
      </div>,
    );
    const cell = () =>
      screen.container.querySelector<HTMLElement>(
        input.source
          ? '[data-preview-row="0"] > div:last-child'
          : '[data-preview-row="1"] [aria-colindex="2"]',
      );
    const left = (130_000 - input.kept).toLocaleString("en-US");
    await vi.waitFor(() =>
      expect(cell()?.textContent).toBe(`${"a".repeat(input.kept)}… ${left} more characters`),
    );
    read(observer.takeRecords());
    // The probe measures the shown text and its "… N more characters" in one node.
    expect(longest).toBe(input.kept + `… ${left} more characters`.length);
    // Column widths stop growing long before 200 characters.
    expect(longestSizing).toBe(input.source ? 0 : 200);
  });

  it.each([
    // Both columns fit the 600px width, so rows lay out every cell on screen.
    { name: "long-cells.csv", long: "word ".repeat(400), columns: 2, source: false },
    { name: "long-lines.txt", long: "word ".repeat(1_000), columns: 1, source: true },
  ])("neither mounts nor lays out rows below a long $name row on screen", async (input) => {
    const rows = Array.from({ length: 100 }, (_, index) =>
      input.source ? [input.long] : [`r${index}`, input.long],
    );
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name={input.name}
          count={rows.length}
          columns={input.columns}
          source={input.source}
          wrap={input.source}
          getRows={(page) => rows.slice(page * 32, page * 32 + 32)}
        />
      </div>,
    );
    const long = input.long;
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-preview-row="${index}"]`);
    const mountedRows = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("[data-preview-row]"),
        (node) => node.dataset.previewRow,
      );
    await vi.waitFor(() => {
      expect(row(0)?.getBoundingClientRect().height).toBeGreaterThan(400);
      expect(mountedRows()).toEqual(["0", "1"]);
    });

    const viewport = screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    await act(() => {
      viewport.scrollTop = 1365;
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await vi.waitFor(() => expect(mountedRows()).toEqual(["47", "48"]));
    expect(row(47)!.textContent).toContain(long);
  });

  it("reveals a line just before the native tail of a compressed multi-million-line track", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 800, width: 600 }}>
        <VirtualTablePreview
          name="huge.log"
          count={5_000_000}
          columns={1}
          source
          revealLine={4_999_973}
          revealRequestId={1}
          getRows={(page) => Array.from({ length: 32 }, (_, i) => ["line-" + (page * 32 + i + 1)])}
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector<HTMLElement>('[data-preview-reveal="true"]');
      expect(row?.textContent).toContain("line-4999973");
      expect(row!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        viewport().getBoundingClientRect().top - 1,
      );
      expect(row!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        viewport().getBoundingClientRect().bottom + 1,
      );
    });
  });

  it("shows the last line of a compressed track after End under zoom", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 783.5, width: 600, zoom: 1.1 }}>
        <VirtualTablePreview
          name="huge.log"
          count={5_000_000}
          columns={1}
          source
          getRows={(page) => Array.from({ length: 32 }, (_, i) => ["line-" + (page * 32 + i + 1)])}
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    await act(() =>
      viewport().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    await vi.waitFor(() => {
      const last = screen.container.querySelector<HTMLElement>('[data-preview-row="4999999"]');
      expect(last?.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        viewport().getBoundingClientRect().bottom + 1,
      );
      expect(last!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        viewport().getBoundingClientRect().top,
      );
    });
  });

  it("lets go of End at the bottom and wheels up from the native tail by the wheel's pixels", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name="huge.log"
          count={5_000_000}
          columns={1}
          source
          getRows={(page) => Array.from({ length: 32 }, (_, i) => ["line-" + (page * 32 + i + 1)])}
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    const firstRow = () =>
      Number(screen.container.querySelector<HTMLElement>("[data-preview-row]")!.dataset.previewRow);
    await act(() =>
      viewport().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-preview-row="4999999"]')).not.toBeNull(),
    );
    // 13 rows of 29px leave the last one 25px above the bottom of the 400px viewport.
    const bottom = viewport().scrollHeight - viewport().clientHeight;
    await act(() => {
      viewport().scrollTop = bottom - 1;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(viewport().scrollTop).toBe(bottom - 1);

    const wheel = (deltaY: number) =>
      viewport().dispatchEvent(
        new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
      );
    // 2,000px of 29px rows above the tail's first row, 4,999,987, in two events before a render.
    await act(() => {
      wheel(-1_000);
      wheel(-1_000);
    });
    await vi.waitFor(() => {
      expect(firstRow()).toBeGreaterThanOrEqual(4_999_987 - 72);
      expect(firstRow()).toBeLessThanOrEqual(4_999_987 - 66);
    });
    await act(() => wheel(2_100));
    await vi.waitFor(() => expect(firstRow()).toBe(4_999_987));
  });

  it("wheels from the scaled track back into a tall native tail by the wheel's pixels", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name="huge.log"
          count={5_000_000}
          columns={1}
          source
          wrap
          getRows={(page) =>
            Array.from({ length: 32 }, (_, i) =>
              page * 32 + i >= 4_999_987 ? ["x ".repeat(200)] : ["line-" + (page * 32 + i + 1)],
            )
          }
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    await act(() =>
      viewport().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-preview-row="4999999"]')).not.toBeNull(),
    );
    const bottom = viewport().scrollHeight - viewport().clientHeight;
    await act(() => {
      viewport().scrollTop = bottom - 1;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    // The tail's 13 wrapped rows start 2px below the end of the scaled track.
    const distance = bottom - (8_000_000 - viewport().clientHeight - 2) + 580;
    const wheel = (deltaY: number) =>
      viewport().dispatchEvent(
        new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
      );
    await act(() => wheel(-distance));
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-preview-row="4999967"]')).not.toBeNull(),
    );
    await act(() => wheel(distance));
    await vi.waitFor(() =>
      expect(Math.abs(viewport().scrollTop - (bottom - 1))).toBeLessThanOrEqual(2),
    );
  });

  it("covers the viewport top a pixel before the native tail", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 400, width: 600 }}>
        <VirtualTablePreview
          name="short.log"
          count={100}
          columns={1}
          source
          getRows={(page) => Array.from({ length: 32 }, (_, i) => ["line-" + (page * 32 + i + 1)])}
        />
      </div>,
    );
    const viewport = () => screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
    // The scaled track ends 2px before the scroll bottom, where the native tail is pinned; stop
    // one pixel short of it.
    const trackEnd = 100 * 29 - viewport().clientHeight - 2;
    await act(() => {
      viewport().scrollTop = trackEnd - 1;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await vi.waitFor(() => {
      const rows = screen.container.querySelectorAll<HTMLElement>("[data-preview-row]");
      expect(rows[0]!.getBoundingClientRect().top).toBeLessThanOrEqual(
        viewport().getBoundingClientRect().top,
      );
    });
  });

  it("formats line, row and column counts in the app language, not the browser's", async () => {
    using locale = await testLocale("de");
    await using log = await render(
      <I18nProvider>
        <LargeTextViewer name="log.txt" text={"line\n".repeat(1234)} delimiter={null} />
      </I18nProvider>,
      { locale: false },
    );
    const header = Array.from({ length: 1024 }, (_, i) => `c${i}`).join(",");
    await using csv = await render(
      <I18nProvider>
        <LargeTextViewer name="data.csv" text={`${header}\n${"x\n".repeat(1234)}`} delimiter="," />
      </I18nProvider>,
      { locale: false },
    );
    const status = (screen: Screen) =>
      screen.container.querySelector('[role="status"]')?.textContent ?? "";
    await vi.waitFor(() => {
      expect(status(log)).toMatch(/^1\.234 Zeilen/);
      expect(status(csv)).toMatch(/^1\.234 Zeilen · 1\.024 Spalten/);
    }, 10_000);
    // German and English group differently, so a host-locale regression fails one of the two.
    await locale.setLanguage("en");
    await vi.waitFor(() => {
      expect(status(log)).toMatch(/^1,234 lines/);
      expect(status(csv)).toMatch(/^1,234 rows · 1,024 columns/);
    }, 10_000);
  });
});
describe("standalone Mermaid previews", () => {
  it.each([
    'A@{ "img": "//attacker.invalid/pixel.png" }',
    'A@{ "im\\u0067": "/pixel.png" }',
    "A@{ label: &key img, *key: '/pixel.png' }",
    'A["<img src=//attacker.invalid/pixel.png>"]',
  ])("rejects resource syntax before Mermaid lays out %s", async (node) => {
    using imageSource = vi
      .spyOn(HTMLImageElement.prototype, "src", "set")
      .mockImplementation(() => {});
    await using screen = await render(<MermaidFilePreview text={`flowchart LR\n${node}`} />);
    // The first case loads the Mermaid viewer chunk, which can take over a second on a slow runner.
    await vi.waitFor(
      () =>
        expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
          "Show Mermaid source",
        ),
      { timeout: 10_000 },
    );
    expect(imageSource).not.toHaveBeenCalled();
    expect(screen.container.querySelector("svg")).toBeNull();
  });
});

describe("document output sanitization", () => {
  it("preserves table content and raster data while removing scripts and network resources", () => {
    const wrapped = "data:image/png;base64,iVBORw0K\nGgo=\n";
    const html = sanitizeDocumentHtml(
      `<script>alert(1)</script><style>@import "https://example.com/style.css";</style><iframe src="https://example.com"></iframe><img src="https://example.com/tracker.png" onerror="alert(1)"><img src="data:image/svg+xml;base64,PHN2Zz4=\n"><img src="data:image/png;base64,iVBORw0KGgo\u00a0="><img src="data:image/png;base64,iVBORw0KGgo="><img src="${wrapped}"><table><tr><td>Research</td></tr></table><ol start="5" reversed="" type="i"><li value="4">Step</li></ol><ul data-odf-unmarked><li>Note</li></ul><a href="https://example.com">Results</a>`,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("td")?.textContent).toBe("Research");
    expect(doc.querySelector("ol")?.outerHTML).toBe(
      '<ol start="5" reversed="" type="i"><li value="4">Step</li></ol>',
    );
    expect(doc.querySelector("ul[data-odf-unmarked] > li")?.textContent).toBe("Note");
    expect([...doc.images].map((image) => image.getAttribute("src"))).toEqual([
      "data:image/png;base64,iVBORw0KGgo=",
      wrapped.trim(),
    ]);
    expect(doc.querySelector("script,style,iframe,a,[onerror]")).toBeNull();
    expect(html).not.toContain("https://");
  });
});

it("numbers a decimal ODT list in decimal inside a Roman-numbered item", async () => {
  await using screen = await render(
    <DocumentPages
      html={`<ol type="i"><li data-odf-prefix="(" data-odf-suffix=")" data-odf-format="i"><p>Outer</p><ol><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="1"><p>Inner</p></li></ol></li></ol>`}
      name="Lists"
      output
    />,
  );
  const frame = screen.container.querySelector("iframe")!;
  const item = (format: string) =>
    frame.contentDocument?.querySelector(`li[data-odf-format="${format}"]`);
  await vi.waitFor(() => expect(item("1")).toBeTruthy());
  const counter = (format: string) =>
    frame.contentWindow!.getComputedStyle(item(format)!).getPropertyValue("--odf-counter");
  expect(counter("i")).toBe("lower-roman");
  expect(counter("1")).toBe("decimal");
});

it("grows a wide output by the horizontal scrollbar its frame paints", async () => {
  const cells = "<td>wide column</td>".repeat(60);
  await using screen = await render(
    <div style={{ width: 900 }}>
      <DocumentPages html={`<table><tr>${cells}</tr></table>`} name="Output" output />
    </div>,
  );
  const frame = screen.container.querySelector("iframe")!;
  const body = () => frame.contentDocument!.body;
  const height = (scrollbar: number) =>
    `${Math.ceil(body().getBoundingClientRect().height) + scrollbar}px`;
  await vi.waitFor(() => expect(body().querySelector("table")).not.toBeNull());
  await vi.waitFor(() => expect(frame.style.height).toBe(height(0)));
  // Headless Chromium hides scrollbars; stand in for a classic one taking 10px of the frame.
  const view = frame.contentWindow!;
  Object.defineProperty(frame.contentDocument!.documentElement, "clientHeight", {
    get: () => view.innerHeight - 10,
  });
  // Wider than the body's 860px cap, so only the root element resizes.
  frame.parentElement!.style.width = "1000px";
  await vi.waitFor(() => expect(frame.style.height).toBe(height(10)));
});

it("cancels a sent video's pending download when its preview closes", async () => {
  const session = cdp();
  const paused = vi.fn<(event: { networkId?: string }) => void>();
  const failed = vi.fn();
  session.on("Fetch.requestPaused", paused);
  session.on("Network.loadingFailed", failed);
  await session.send("Network.enable");
  refresh.mockReset().mockResolvedValue("/pending-attachment.mp4");
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-attachment.mp4" }] });
    await using screen = await render(
      <AttachmentFilePreview
        name="clip.mp4"
        mimeType="video/mp4"
        sizeBytes={1_000_000}
        asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "clip" }}
      />,
    );
    await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
    const requestId = paused.mock.calls[0]![0].networkId;
    expect(requestId).toBeDefined();
    await screen.unmount();
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
    );
  } finally {
    session.off("Fetch.requestPaused", paused);
    session.off("Network.loadingFailed", failed);
    await session.send("Fetch.disable");
    await session.send("Network.disable");
  }
});

it("keeps an attachment URL when the parent passes a fresh asset object for the same attachment", async () => {
  const url = URL.createObjectURL(new Blob(["%PDF-1.4"], { type: "application/pdf" }));
  refresh.mockReset().mockResolvedValue(url);
  const preview = () => (
    <AttachmentFilePreview
      name="report.pdf"
      mimeType="application/pdf"
      sizeBytes={8}
      asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "report" }}
    />
  );
  try {
    await using screen = await render(preview());
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // FilePreviewPanel rebuilds `asset` when an agent command completes.
    await screen.rerender(preview());
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    URL.revokeObjectURL(url);
  }
});

it.each(["draft", "thread"] as const)(
  "reads an unknown-size %s workspace file instead of treating it as empty",
  async (source) => {
    refresh.mockResolvedValue("https://example.test/binary.txt");
    using _fetch = stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid\0text")),
    );
    await using screen = await render(
      <AttachmentFilePreview
        name="binary.txt"
        mimeType="application/octet-stream"
        sizeBytes={0}
        asset={{
          environmentId: EnvironmentId.make("test"),
          resource:
            source === "draft"
              ? { _tag: "draft-workspace-file", cwd: "/repo", path: "/repo/binary.txt" }
              : { _tag: "media-file", threadId: ThreadId.make("test"), path: "/repo/binary.txt" },
        }}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(
        "This file contains binary data and cannot be shown as text.",
      ),
    );
    expect(fetch).toHaveBeenCalled();
    expect(screen.container.textContent).not.toContain("This file is empty.");
  },
);

it("lays a long right-to-left attachment name out right to left in the header", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية مع ملاحظات الفريق.txt";
  const file = new Blob(["hello\n"], { type: "text/plain" });
  await using screen = await render(
    <div style={{ display: "flex", width: 360 }}>
      <AttachmentFilePreview name={name} mimeType="text/plain" sizeBytes={file.size} file={file} />
    </div>,
  );
  const title = screen.container.querySelector<HTMLElement>('[aria-current="page"]')!;
  expect(title.textContent).toBe(name);
  // The name is cut, so its direction decides which end stays visible.
  expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
  expect(getComputedStyle(title).direction).toBe("rtl");
});

it("refreshes authorization and retries a failed streamed attachment", async () => {
  const bad = URL.createObjectURL(new Blob(["invalid\0text"]));
  const good = URL.createObjectURL(new Blob(["recovered text\n"]));
  refresh
    .mockReset()
    .mockRejectedValueOnce(new Error("The attachment is unavailable."))
    .mockResolvedValueOnce(bad)
    .mockResolvedValue(good);
  try {
    await using screen = await render(
      <AttachmentFilePreview
        name="retry.txt"
        mimeType="text/plain"
        sizeBytes={2_000_000}
        asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "retry" }}
      />,
    );
    await expect
      .element(screen.getByText("The attachment is unavailable.", { exact: true }))
      .toBeVisible();
    expect(screen.container.querySelector('button[aria-label="Copy contents"]')).toBeNull();

    await screen.getByRole("button", { name: "Try again" }).click();
    // A cold large-text worker can take longer than waitFor's default to boot on CI.
    await vi.waitFor(
      () => expect(screen.container.textContent).toContain("This file contains binary data."),
      { timeout: 10_000 },
    );
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
    );
    await vi.waitFor(() => expect(screen.container.textContent).toContain("recovered text"));
    await expect.element(screen.getByRole("button", { name: "Copy contents" })).toBeVisible();
    expect(refresh).toHaveBeenCalledTimes(3);
  } finally {
    URL.revokeObjectURL(bad);
    URL.revokeObjectURL(good);
  }
});

it("reports a denied clipboard write when copying an attached file's contents", async () => {
  const file = new File(["attached notes\n"], "notes.txt", { type: "text/plain" });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <AttachmentFilePreview
        name="notes.txt"
        mimeType="text/plain"
        sizeBytes={file.size}
        file={file}
      />
    </ToastProvider>,
  );
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
  await screen.getByRole("button", { name: "Copy contents" }).click();
  await expect.element(page.getByText("Could not copy file")).toBeVisible();
  expect(write).toHaveBeenCalledWith("attached notes\n");
  expect(screen.getByRole("button", { name: "Copied" }).query()).toBeNull();
});

it("copies every indexed line rather than the mounted preview rows", async () => {
  const text = Array.from({ length: 10_000 }, (_, i) => `line-${i}`).join("\n");
  const copyContents = { current: null as (() => Promise<string>) | null };
  await using screen = await render(
    <LargeTextViewer name="whole.txt" text={text} delimiter={null} copyContents={copyContents} />,
  );
  await vi.waitFor(() => expect(screen.container.textContent).toContain("line-0"));
  // Copy rejects until the worker finishes indexing, which a cold worker can delay past waitFor's default on CI.
  await vi.waitFor(async () => expect(await copyContents.current!()).toBe(text), {
    timeout: 10_000,
  });
  const first = copyContents.current!();
  await expect(copyContents.current!()).rejects.toThrow("Another copy is in progress.");
  expect(await first).toBe(text);
  expect(await copyContents.current!()).toBe(text);
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it.each([
  ["one.csv", "text/csv", "name\nAda\n", "1 row · 1 column ·"],
  ["two.csv", "text/csv", "name,count\nAda,1\nGrace,2\n", "2 rows · 2 columns ·"],
  ["one.tsv", "text/tab-separated-values", "name\nAda\n", "1 row · 1 column ·"],
  ["one.txt", "text/plain", "a".repeat(1024 * 1024) + "\n", "1 line ·"],
  ["two.txt", "text/plain", ("a".repeat(512 * 1024) + "\n").repeat(2), "2 lines ·"],
] as const)("labels the counts of %s in the status line", async (name, mimeType, text, label) => {
  const file = new Blob([text], { type: mimeType });
  await using screen = await render(
    <AttachmentFilePreview name={name} mimeType={mimeType} sizeBytes={file.size} file={file} />,
  );
  const status = () => screen.container.querySelector('[role="status"]')?.textContent ?? "";
  // A cold large-text worker can take longer than waitFor's default to boot on CI.
  await vi.waitFor(() => expect(status()).toMatch(/ [KM]?B$/), { timeout: 10_000 });
  expect(status()).toContain(label);
});

it.each(["archive", "sqlite"] as const)(
  "reauthorizes and retries a failed %s attachment",
  async (kind) => {
    const bad = URL.createObjectURL(new Blob(["invalid"]));
    let bytes: Uint8Array<ArrayBuffer>;
    if (kind === "archive") bytes = new Uint8Array(zipFixture({ "recovered.txt": "ok" }));
    else {
      const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
        import("sql.js"),
        import("sql.js/dist/sql-wasm.wasm?url"),
      ]);
      const SQL = await initSqlJs({
        locateFile: () => wasmUrl,
        useOldExtensionFunctions: false,
      });
      const database = new SQL.Database();
      database.run(
        "CREATE TABLE recovered (value TEXT); INSERT INTO recovered VALUES('retry succeeded')",
      );
      bytes = new Uint8Array(database.export());
      database.close();
    }
    const good = URL.createObjectURL(new Blob([bytes]));
    refresh.mockReset().mockResolvedValueOnce(bad).mockResolvedValue(good);
    try {
      await using screen = await render(
        <AttachmentFilePreview
          name={kind === "archive" ? "retry.zip" : "retry.sqlite"}
          mimeType="application/octet-stream"
          sizeBytes={bytes.length}
          asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "retry" }}
        />,
      );
      await vi.waitFor(
        () => expect(screen.container.querySelector('[role="alert"] button')).not.toBeNull(),
        10_000,
      );
      await act(() =>
        screen.container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
      );
      await vi.waitFor(
        () =>
          expect(screen.container.textContent).toContain(
            kind === "archive" ? "recovered.txt" : "retry succeeded",
          ),
        10_000,
      );
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      URL.revokeObjectURL(bad);
      URL.revokeObjectURL(good);
    }
  },
);

it("toggles a Mermaid attachment between diagram and source through the lazy preview", async () => {
  const text = "flowchart LR\nA --> B";
  const file = new Blob([text], { type: "text/vnd.mermaid" });
  await using screen = await render(
    <AttachmentFilePreview
      name="diagram.mmd"
      mimeType={file.type}
      sizeBytes={file.size}
      file={file}
    />,
  );
  // The first laid-out diagram loads Mermaid's layout chunks, which can take over a second on a slow runner.
  await vi.waitFor(
    () => expect(screen.container.querySelector("[data-markdown-mermaid] svg path")).not.toBeNull(),
    { timeout: 10_000 },
  );
  await screen.getByRole("button", { name: "Expand diagram" }).click();
  await vi.waitFor(() => {
    const image = document.querySelector<HTMLImageElement>('[role="dialog"] img');
    expect(image?.alt).toBe("Mermaid diagram");
    expect(image?.naturalWidth).toBeGreaterThan(0);
  });
  await page.getByRole("button", { name: "Close image preview" }).click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await screen.getByRole("button", { name: "Show Mermaid source" }).click();
  await vi.waitFor(() => expect(screen.container.querySelector("pre")?.textContent).toBe(text));
  await screen.getByRole("button", { name: "Show rendered diagram" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-markdown-mermaid] svg path")).not.toBeNull(),
  );
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it("finds text in a rendered Markdown attachment while focus is on the panel header", async () => {
  const file = new Blob(
    ["# Notes\n\nThe **quarter**master signs.\n\nA second quartermaster waits.\n"],
    { type: "text/markdown" },
  );
  await using screen = await render(
    <div data-preview-panel-mode="inline">
      <AttachmentFilePreview
        name="notes.md"
        mimeType={file.type}
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
  await expect.element(screen.getByText("A second quartermaster waits.")).toBeVisible();
  // Where focus is after "Show rendered markdown": on the header, outside the rendered text.
  (screen.getByRole("button", { name: "Show markdown source" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
  const find = screen.getByRole("searchbox", { name: "Find in file" });
  await expect.element(find).toHaveFocus();
  // The first match starts in bold text and ends outside it.
  await userEvent.keyboard("quartermaster");
  await expect.element(screen.getByRole("status")).toHaveTextContent("1/2");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("2/2");
  // The match styles in index.css apply only under this marker.
  const marked = () => document.querySelector("[data-file-find-highlights]");
  expect(marked()?.textContent).toContain("A second quartermaster waits.");
  // Finding again from a step button must not make that soon-unmounted button the return target.
  await userEvent.click(screen.getByRole("button", { name: "Next match" }));
  await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(find).not.toBeInTheDocument();
  expect(marked()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Show markdown source" })).toHaveFocus();
});

it("pages a rendered Markdown attachment with Space and Shift+Space instead of typing into the composer", async () => {
  const file = new Blob(
    [Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\nText.\n`).join("\n")],
    { type: "text/markdown" },
  );
  const typed: string[] = [];
  const redirect = (event: KeyboardEvent) => {
    if (!shouldTypeToFocusComposer(event)) return;
    event.preventDefault();
    typed.push(event.key);
  };
  await using screen = await render(
    <div data-preview-panel-mode="inline" className="flex h-[400px]">
      <AttachmentFilePreview
        name="long.md"
        mimeType={file.type}
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
  window.addEventListener("keydown", redirect, true);
  using _redirect = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
  };
  await expect.element(screen.getByText("Section 1", { exact: true })).toBeVisible();
  const scroller = screen.container
    .querySelector<HTMLElement>("[data-markdown-find-row]")!
    .closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await userEvent.click(screen.getByText("Section 1", { exact: true }));
  // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
  const settled = new Promise((resolve) =>
    scroller.addEventListener("scrollend", resolve, { once: true }),
  );
  await userEvent.keyboard(" ");
  expect(typed).toEqual([]);
  await settled;
  const paged = scroller.scrollTop;
  expect(paged).toBeGreaterThan(0);
  await userEvent.keyboard("{Shift>} {/Shift}");
  await vi.waitFor(() => expect(scroller.scrollTop).toBeLessThan(paged));
  // Only the paging keys stay with the preview; other text still goes to the composer.
  await userEvent.keyboard("a");
  expect(typed).toEqual(["a"]);
});

it("keeps a workspace PDF open across URL renewals and reloads it when the file changes", async () => {
  assetUrlState.mockReset();
  pdfOpens.length = 0;
  const { WorkspaceBrowserPreview } = await import("./FilePreviewPanel");
  const original = URL.createObjectURL(planningPdf());
  const edited = URL.createObjectURL(
    planningPdf(["Quarterly outlook", "Delivery milestones", "Updated budget"]),
  );
  const preview = (mutation: string) => (
    <div className="flex h-[600px] w-[320px]">
      <WorkspaceBrowserPreview
        environmentId={EnvironmentId.make("test")}
        threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
        draft={false}
        workspaceRoot="/repo"
        absolutePath="/repo/planning.pdf"
        title="Planning PDF"
        workspaceMutationId={mutation}
      />
    </div>
  );
  const pdfRegion = (screen: Screen) =>
    screen.container.querySelector('[role="region"][aria-label="Planning PDF"]');
  assetUrlState.mockReturnValue({
    _tag: "Success",
    url: `${original}#initial`,
    expiresAt: Date.now() + 3_600_000,
    fileRevision: "one",
  });
  try {
    const loaded = nextPdfLoad();
    await using screen = await render(preview("first"));
    await loaded;
    const opened = pdfRegion(screen);
    expect(opened).not.toBeNull();

    // An agent command renews the signed URL but leaves the file alone.
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${original}#renewed`,
      expiresAt: Date.now() + 3_600_000,
      fileRevision: "one",
    });
    await screen.rerender(preview("second"));
    expect(assetUrlState).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "second");
    expect(pdfRegion(screen)).toBe(opened);

    const reloaded = nextPdfLoad();
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${edited}#edited`,
      expiresAt: Date.now() + 3_600_000,
      fileRevision: "two",
    });
    await screen.rerender(preview("third"));
    await reloaded;
    expect(pdfRegion(screen)).not.toBe(opened);

    // Servers without revisions hold the preview back until a fresh grant arrives.
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${edited}#stale`,
      expiresAt: Date.now() + 3_600_000,
      waiting: true,
    });
    await screen.rerender(preview("fourth"));
    expect(pdfRegion(screen)).toBeNull();
    const restored = nextPdfLoad();
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${original}#restored`,
      expiresAt: Date.now() + 3_600_000,
    });
    await screen.rerender(preview("fourth"));
    await restored;
    expect(pdfRegion(screen)).not.toBeNull();
  } finally {
    URL.revokeObjectURL(original);
    URL.revokeObjectURL(edited);
  }
});

it("keeps an unchanged workspace HTML page loaded across commands and renews its grant", async () => {
  const { WorkspaceBrowserPreview } = await import("./FilePreviewPanel");
  const preview = (mutation: string) => (
    <WorkspaceBrowserPreview
      environmentId={EnvironmentId.make("test")}
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      draft={false}
      workspaceRoot="/repo"
      absolutePath="/repo/report.html"
      title="Report"
      workspaceMutationId={mutation}
    />
  );
  const minted = (url: string, fileRevision: string, expiresAt: number) =>
    assetUrlState.mockReturnValue({ _tag: "Success", url, expiresAt, fileRevision });
  const shownSrc = (screen: Screen) =>
    screen.container.querySelector("iframe")?.getAttribute("src");
  refresh.mockReset();
  using _timers = fakeTimers();
  vi.setSystemTime(0);
  const expiresAt = 60 * 60_000;
  minted("data:text/html,original", "one", expiresAt);
  await using screen = await render(preview("first"));
  const opened = screen.container.querySelector("iframe");
  expect(shownSrc(screen)).toMatch(/^data:text\/html,original/);

  // Agent commands re-mint the URL; the page and everything it loaded are unchanged.
  minted("data:text/html,renewed", "one", expiresAt + 30 * 60_000);
  await screen.rerender(preview("second"));
  await screen.rerender(preview("third"));
  expect(screen.container.querySelector("iframe")).toBe(opened);
  expect(shownSrc(screen)).toMatch(/^data:text\/html,original/);
  expect(refresh).not.toHaveBeenCalled();

  // Its grant is about to expire, so the page moves to the URL minted since.
  await act(() => vi.advanceTimersByTime(59 * 60_000));
  expect(shownSrc(screen)).toMatch(/^data:text\/html,renewed/);
  expect(refresh).not.toHaveBeenCalled();

  // With no command since, the page asks for a fresh URL itself. A failed ask keeps the page
  // and asks again, as does one answered with the URL the page already has.
  refresh.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
  await act(() => vi.advanceTimersByTime(30 * 60_000));
  expect(refresh).toHaveBeenCalledTimes(1);
  const renewing = screen.container.querySelector("iframe");
  assetUrlState.mockReturnValue({ _tag: "Failure" });
  await screen.rerender(preview("third"));
  expect(screen.container.querySelector("iframe")).toBe(renewing);
  expect(shownSrc(screen)).toMatch(/^data:text\/html,renewed/);
  await act(() => vi.advanceTimersByTime(30_000));
  expect(refresh).toHaveBeenCalledTimes(2);
  minted("data:text/html,renewed", "one", expiresAt + 30 * 60_000);
  await screen.rerender(preview("third"));
  await act(() => vi.advanceTimersByTime(60_000));
  expect(refresh).toHaveBeenCalledTimes(3);
  minted("data:text/html,renewed-again", "one", expiresAt + 90 * 60_000);
  await screen.rerender(preview("third"));
  expect(shownSrc(screen)).toMatch(/^data:text\/html,renewed-again/);

  minted("data:text/html,edited", "two", expiresAt + 90 * 60_000);
  await screen.rerender(preview("fourth"));
  expect(shownSrc(screen)).toMatch(/^data:text\/html,edited/);

  // A failure a command caused, such as deleting the file, stays shown past the grant's renewal.
  assetUrlState.mockReturnValue({ _tag: "Failure" });
  await screen.rerender(preview("fifth"));
  await act(() => vi.advanceTimersByTime(60 * 60_000));
  expect(screen.container.querySelector("iframe")).toBeNull();
  expect(screen.getByText("This file is unavailable.")).toBeInTheDocument();
});

it("shows a manual refresh's failure while the loaded page's grant renews", async () => {
  const { WorkspaceBrowserPreview } = await import("./FilePreviewPanel");
  const preview = (refreshRevision: number) => (
    <WorkspaceBrowserPreview
      environmentId={EnvironmentId.make("test")}
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      draft={false}
      workspaceRoot="/repo"
      absolutePath="/repo/report.html"
      title="Report"
      workspaceMutationId="first"
      refreshRevision={refreshRevision}
    />
  );
  refresh.mockReset();
  using _timers = fakeTimers();
  vi.setSystemTime(0);
  assetUrlState.mockReturnValue({
    _tag: "Success",
    url: "data:text/html,original",
    expiresAt: 60 * 60_000,
    fileRevision: "one",
  });
  await using screen = await render(preview(0));
  refresh.mockRejectedValue(new Error("offline"));
  await act(() => vi.advanceTimersByTime(60 * 60_000));
  assetUrlState.mockReturnValue({ _tag: "Failure" });
  await screen.rerender(preview(0));
  expect(screen.container.querySelector("iframe")).not.toBeNull();

  // Refreshing the workspace files asks for the file again, so its failure is the file's.
  await screen.rerender(preview(1));
  expect(screen.container.querySelector("iframe")).toBeNull();
  expect(screen.getByText("This file is unavailable.")).toBeInTheDocument();
});

function planningPdf(
  titles = ["Quarterly outlook", "Delivery milestones", "Budget and risks"],
  firstHeight = 140,
  pageHeight = 792,
) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${titles.length} /Kids [${titles.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
  ];
  const font = 3 + titles.length * 2;
  for (const [index, title] of titles.entries()) {
    const text = `/GS1 gs BT /F1 24 Tf 30 ${index === 0 ? 70 : 700} Td ${index === 0 ? "(Quarter) Tj /F2 24 Tf (ly outlook) Tj" : `(${title}) Tj`} ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${index === 0 ? firstHeight : pageHeight}] /Rotate ${index === 2 ? 90 : 0} /Resources << /Font << /F1 ${font} 0 R /F2 ${font + 1} 0 R >> /ExtGState << /GS1 << /TR << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 2 >> >> >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    );
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  let source = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([source], { type: "application/pdf" });
}

// Resolves once pdf.js has parsed the next document and every page size the viewer reads.
function nextPdfLoad() {
  return new Promise<import("pdfjs-dist").PDFDocumentLoadingTask>((resolve) =>
    pdfOpens.push(resolve),
  ).then(async (task) => {
    const document = await task.promise;
    await Promise.all(
      Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)),
    );
  });
}

it("keeps a workspace PDF's page, offset and zoom when a new revision reloads it", async () => {
  assetUrlState.mockReset();
  pdfOpens.length = 0;
  const { WorkspaceBrowserPreview } = await import("./FilePreviewPanel");
  const original = URL.createObjectURL(planningPdf());
  // A taller first page moves page 2, so only a page-relative restore lands on the same spot.
  const updated = URL.createObjectURL(
    planningPdf(["Quarterly outlook", "Delivery milestones", "Updated budget"], 500),
  );
  const preview = (src: string, mutation: string, path = "/repo/planning.pdf") => {
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${src}#preview`,
      expiresAt: Date.now() + 3_600_000,
    });
    return (
      <div className="flex h-[600px] w-[320px]">
        <WorkspaceBrowserPreview
          environmentId={EnvironmentId.make("test")}
          threadRef={{
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make(original),
          }}
          draft={false}
          absolutePath={path}
          workspaceRoot="/repo"
          title="Planning PDF"
          workspaceMutationId={mutation}
        />
      </div>
    );
  };
  const reload = async (screen: Screen, element: ReactElement) => {
    const loaded = nextPdfLoad();
    await screen.rerender(element);
    await loaded;
  };
  try {
    const loaded = nextPdfLoad();
    await using screen = await render(preview(original, "one"));
    await loaded;
    await expect.element(screen.getByText("1 / 3 pages", { exact: true })).toBeVisible();
    using workers = vi.spyOn(window, "Worker");
    const region = () => screen.getByRole("region", { name: "Planning PDF" }).element();
    const offset = () =>
      region().getBoundingClientRect().top -
      region().querySelector('canvas[aria-label="Page 2"]')!.getBoundingClientRect().top;
    await screen.getByRole("button", { name: "Zoom in", exact: true }).click();
    await screen.getByRole("button", { name: "Next page", exact: true }).click();
    await expect.element(screen.getByText("2 / 3 pages", { exact: true })).toBeVisible();
    const zoom = screen.container.textContent!.match(/\d+%/)![0];
    const top = region().scrollTop + 100;
    await act(async () => {
      const scrolled = new Promise((resolve) =>
        region().addEventListener("scroll", resolve, { once: true }),
      );
      region().scrollTo({ top, left: 80 });
      await scrolled;
    });
    const savedOffset = offset();

    await reload(screen, preview(updated, "two"));
    await expect.element(screen.getByText("2 / 3 pages", { exact: true })).toBeVisible();
    expect(screen.container.textContent).toContain(zoom);
    expect(region().scrollLeft).toBe(80);
    expect(offset()).toBeCloseTo(savedOffset, 0);
    expect(workers).not.toHaveBeenCalled();

    await reload(screen, preview(updated, "two", "/repo/another.pdf"));
    await expect.element(screen.getByText("1 / 3 pages", { exact: true })).toBeVisible();
    expect(screen.container.textContent).toContain("Fit width");
    expect(region().scrollTop).toBe(0);
  } finally {
    URL.revokeObjectURL(original);
    URL.revokeObjectURL(updated);
  }
});

it("cuts notebook markdown and text outputs at long lines and at two lines' worth", async () => {
  const text = `opening words\n\n${"a".repeat(130_000)}\n\nclosing words`;
  const manyLines = `${"b".repeat(9)}\n`.repeat(25_000);
  await using screen = await render(
    <NotebookPreview
      notebook={{
        type: "notebook",
        language: "python",
        cells: [
          { kind: "markdown", source: text, outputs: [] },
          { kind: "code", source: "", outputs: [{ kind: "text", text }] },
          { kind: "markdown", source: manyLines, outputs: [] },
          { kind: "code", source: "", outputs: [{ kind: "text", text: manyLines }] },
        ],
      }}
    />,
  );
  await vi.waitFor(() => {
    const markdown = screen.getByRole("region", { name: "Cell 3" }).element().textContent;
    expect(markdown).toContain("… 230,000 more characters");
    expect(markdown?.length).toBeLessThan(21_000);
  });
  expect(
    screen.getByRole("region", { name: "Cell 4" }).element().querySelector("pre")?.textContent,
  ).toBe(`${manyLines.slice(0, 20_000)}… 230,000 more characters`);
  const shown = `${"a".repeat(10_000)}… 120,000 more characters`;
  await vi.waitFor(() => {
    const markdown = screen.getByRole("region", { name: "Cell 1" }).element().textContent;
    expect(markdown).toContain("opening words");
    expect(markdown).toContain(shown);
    expect(markdown).toContain("closing words");
  });
  expect(screen.container.querySelector("pre")?.textContent).toBe(
    `opening words\n\n${shown}\n\nclosing words`,
  );
});

function officeWorkerReply(
  worker: Worker,
  request: OfficeWorkerRequest,
  transfer: Transferable[] = [],
) {
  const response = new Promise<OfficeWorkerResult>((resolve) =>
    worker.addEventListener(
      "message",
      (event: MessageEvent<OfficeWorkerResult>) => resolve(event.data),
      { once: true },
    ),
  );
  worker.postMessage(request, transfer);
  return response;
}

it.each([
  "epub",
  "odt",
  "ipynb",
  "html",
  "encoded-html",
  "wrapped-jpeg-html",
  "wrapped-jpg-html",
  "unquoted",
] as const)("bounds %s image pixels before returning browser markup", async (kind) => {
  const isJpeg = kind.startsWith("wrapped-jp");
  const bare = kind === "unquoted";
  const isHtml = kind.endsWith("html") || bare;
  const canvas = new OffscreenCanvas(2, 3);
  canvas.getContext("2d");
  const blob = await canvas.convertToBlob({ type: isJpeg ? "image/jpeg" : "image/png" });
  for (const width of [2, 12000]) {
    const image = await blob.arrayBuffer();
    const view = new DataView(image);
    if (isJpeg) {
      let i = 2;
      while (view.getUint8(i + 1) !== 0xc0) i += 2 + view.getUint16(i + 2);
      view.setUint32(i + 5, ((width === 2 ? 3 : 12000) << 16) | width);
    } else {
      view.setUint32(16, width);
      view.setUint32(20, width === 2 ? 3 : 12000);
    }
    const archive: Record<string, string | Uint8Array> = {};
    archive["cover.png"] = new Uint8Array(image);
    if (kind === "epub") {
      archive["META-INF/container.xml"] =
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>';
      archive["book.opf"] =
        '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>';
      archive["chapter.xhtml"] =
        '<html><body><p>retained caption</p><img src="cover.png"/></body></html>';
    } else
      archive["content.xml"] =
        '<office:document><office:text><text:p>retained caption</text:p><draw:image xlink:href="cover.png"/></office:text></office:document>';
    let base64 = btoa(String.fromCharCode(...new Uint8Array(image, 0, bare ? 24 : undefined)));
    if (isJpeg) base64 = `${base64.replace(/.{76}/g, "$&\n")}\n`;
    const bytes =
      kind === "ipynb" || isHtml
        ? new TextEncoder().encode(
            JSON.stringify({
              nbformat: 4,
              cells: [
                {
                  cell_type: "code",
                  source: "plot()",
                  outputs: [
                    {
                      data: {
                        ...(isHtml
                          ? {
                              "text/html": `<table><tr><td>retained caption</td></tr></table>${bare ? `<p>"data:image/png;base64,${base64} chart</p>` : ""}<img src=${bare ? "" : '"'}${kind === "encoded-html" ? "&#100ata" : "data"}:image/${isJpeg ? (kind === "wrapped-jpg-html" ? "jpg" : "jpeg") : "png"};base64,${base64}${bare ? ` width=300 srcset="data:image/png;base64,${base64} 1.5x"` : '"'}>`,
                            }
                          : { "image/png": base64 }),
                        "text/plain": "retained caption",
                      },
                    },
                  ],
                },
              ],
            }),
          ).buffer
        : zipFixture(archive).buffer;
    const worker = new Worker(new URL("./officePreview.worker.ts", import.meta.url), {
      type: "module",
    });
    try {
      const result = await officeWorkerReply(
        worker,
        {
          type: "open",
          kind: kind === "epub" || kind === "odt" ? kind : "ipynb",
          bytes,
        },
        [bytes],
      );
      if (result.type === "notebook") {
        const output = result.cells[0]!.outputs[0]!;
        expect(output.kind).toBe(width === 2 ? (isHtml ? "html" : "image") : "text");
        if (output.kind === "html") {
          const rendered = new DOMParser().parseFromString(
            sanitizeDocumentHtml(output.text),
            "text/html",
          );
          expect(rendered.images).toHaveLength(1);
          expect(rendered.querySelector("td")!.textContent).toBe("retained caption");
        }
        if (width !== 2) expect(result.cells[0]!.outputs[0]!.text).toBe("retained caption");
      } else {
        let html: string;
        if (result.type === "epub") {
          const page = await officeWorkerReply(worker, {
            type: "epub-page",
            index: result.first,
          });
          if (page.type !== "epub-page" || !("html" in page.result))
            throw new Error("Expected EPUB chapter");
          html = page.result.html;
        } else {
          if (result.type !== "document") throw new Error("Expected document");
          html = result.pages[0]!.html;
        }
        expect(html.includes("<img")).toBe(width === 2);
        expect(html).toContain("retained caption");
      }
    } finally {
      worker.terminate();
    }
  }
});

it("plays audio attachments with non-canonical playable MIME types and still blocks declared AIFF", async () => {
  const m4a = new Blob([new Uint8Array(12)], { type: "audio/mp4a-latm" });
  await using screen = await render(
    <AttachmentFilePreview
      name="voice.m4a"
      mimeType="audio/mp4a-latm"
      sizeBytes={m4a.size}
      file={m4a}
    />,
  );
  await expect.element(screen.getByLabelText("voice.m4a")).toBeVisible();
  expect(screen.container.querySelector("audio")).not.toBeNull();

  const misnamedAiff = new Blob([new Uint8Array(12)], { type: "audio/aiff" });
  await screen.rerender(
    <AttachmentFilePreview
      name="misnamed.mp3"
      mimeType="audio/aiff"
      sizeBytes={misnamedAiff.size}
      file={misnamedAiff}
    />,
  );
  await expect.element(screen.getByText("No preview for this file")).toBeVisible();
  expect(screen.container.querySelector("audio")).toBeNull();
});
