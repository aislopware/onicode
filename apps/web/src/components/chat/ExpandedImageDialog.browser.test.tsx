import type { SnapShotSource } from "@onicode/contracts";
import { lazy, Suspense, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import { act, asyncDisposeWithTest, disposeWithTest, render } from "../../../test/render";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { ZoomableImage } from "./ZoomableImage";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const snapShotSource: SnapShotSource = {
  kind: "snap-shot",
  capturedAt: "2026-01-01T00:00:00.000Z",
  appName: "Finder",
  windowTitle: "Downloads",
};

describe("ExpandedImageDialog", () => {
  it("cancels unfinished images when advancing and closing the gallery", async () => {
    const session = cdp();
    // Await the CDP events themselves: on a busy runner they arrive later than waitFor's 1s.
    const pausedRequests = [
      Promise.withResolvers<string | undefined>(),
      Promise.withResolvers<string | undefined>(),
    ];
    let pausedCount = 0;
    const paused = (event: { networkId?: string }) => {
      pausedRequests[pausedCount++]?.resolve(event.networkId);
    };
    const cancellations = new Map<string, PromiseWithResolvers<void>>();
    const cancellation = (requestId: string) => {
      const pending = cancellations.get(requestId) ?? Promise.withResolvers<void>();
      cancellations.set(requestId, pending);
      return pending;
    };
    const failed = (event: { requestId: string; canceled?: boolean }) => {
      if (event.canceled) cancellation(event.requestId).resolve();
    };
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/gallery-pending-*.png" }] });
      const first = { src: "/gallery-pending-one.png", name: "one.png" };
      const images = [first, { src: "/gallery-pending-two.png", name: "two.png" }];
      // A discarded render must not keep the first slide's request alive.
      const Pending = lazy(() => Promise.withResolvers<never>().promise);
      await using screen = await render(
        <Suspense fallback={null}>
          <ZoomableImage
            {...first}
            bounds={{ width: 800, height: 600 }}
            naturalSize={{ width: 0, height: 0 }}
            onNaturalSize={vi.fn()}
            zoom={1}
            onZoomChange={vi.fn()}
            onError={vi.fn()}
          />
          <Pending />
        </Suspense>,
        // The gallery handles slide navigation without reading or changing the route.
        { router: false },
      );
      await screen.rerender(
        <ExpandedImageDialog preview={{ images, index: 0 }} onClose={vi.fn()} />,
      );
      const firstRequest = await pausedRequests[0]!.promise;
      expect(firstRequest).toBeDefined();
      expect(pausedCount).toBe(1);
      await userEvent.click(page.getByRole("button", { name: "Next media" }));
      await cancellation(firstRequest!).promise;
      const secondRequest = await pausedRequests[1]!.promise;
      expect(secondRequest).toBeDefined();
      await screen.unmount();
      await cancellation(secondRequest!).promise;
      expect(pausedCount).toBe(2);
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });

  it("hides Draw on image when the image fails to load", async () => {
    const file = new File(["not an image"], "shot.png", { type: "image/png" });
    const edit = { file, name: "shot.png", mimeType: "image/png", save: vi.fn() };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: "data:image/png;base64,AAAA", name: "shot.png", mimeType: "image/png", edit },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      { router: false },
    );

    await expect.element(screen.getByText(/could not be loaded|Image unavailable/)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Draw on image" }))
      .not.toBeInTheDocument();
  });

  it("Close is the first Tab stop and its context menu is not the media's", async () => {
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src: PIXEL, name: "shot.png", source: snapShotSource }], index: 0 }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );
    const close = screen.getByRole("button", { name: "Close image preview" });
    await expect.element(close).toHaveFocus();
    const dialog = screen.getByRole("dialog").element();
    expect(dialog.querySelector("a[href], button, [tabindex='0']")).toBe(close.element());
    const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    close.element().dispatchEvent(contextMenu);
    expect(contextMenu.defaultPrevented).toBe(false);

    await userEvent.keyboard("{Tab}");
    await expect
      .element(screen.getByRole("button", { name: "No accessibility data" }))
      .toHaveFocus();
    await userEvent.keyboard("{Tab}");
    const viewer = screen.getByRole("region", { name: "shot.png, zoomable image" }).element();
    expect(document.activeElement?.contains(viewer)).toBe(true);
  });

  it("keeps Close clear of Next for a short wide image in a gallery", async () => {
    await page.viewport(1280, 800);
    const wide = `data:image/svg+xml,${encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="40"><rect width="1600" height="40"/></svg>',
    )}`;
    const onClose = vi.fn();
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: wide, name: "wide.svg" },
            { src: PIXEL, name: "shot.png" },
          ],
          index: 0,
        }}
        onClose={onClose}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );
    const close = screen.getByRole("button", { name: "Close image preview" });
    const previous = screen.getByRole("button", { name: "Previous media" });
    const next = screen.getByRole("button", { name: "Next media" });
    await expect.element(next).toBeVisible();
    const image = screen.getByRole("img", { name: "wide.svg" }).element() as HTMLElement;
    await vi.waitFor(() => expect(image.style.width).not.toBe(""));
    await vi.waitFor(() => {
      const a = close.element().getBoundingClientRect();
      const b = next.element().getBoundingClientRect();
      expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(
        true,
      );
    });
    const order = close.element().compareDocumentPosition(previous.element());
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(close);
    expect(onClose).toHaveBeenCalled();
  });

  it.each(["header", "footer"])("a click on the empty %s closes the viewer", async (row) => {
    const onClose = vi.fn();
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src: PIXEL, name: "shot.png" }], index: 0 }}
        onClose={onClose}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );
    const close = screen.getByRole("button", { name: "Close image preview" });
    const toolbar = screen.getByRole("toolbar", { name: "Media controls" });
    await expect.element(toolbar).toBeVisible();
    const anchor = (row === "header" ? close : toolbar).element().getBoundingClientRect();
    const target = document.elementFromPoint(anchor.left - 30, anchor.top + anchor.height / 2);
    if (!(target instanceof HTMLElement)) throw new Error("Nothing beside the controls");
    target.click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("reads and reaches the actual size of a capture past the zoom ceiling, and refits a replaced image", async () => {
    const tall = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="40000"><rect width="1000" height="40000" fill="${color}"/></svg>`,
      )}`;
    const dialog = (src: string) => (
      <ExpandedImageDialog
        preview={{ images: [{ src, name: "tall.svg" }], index: 0 }}
        onClose={() => {}}
      />
    );
    // The dialog renders no links and reads no route.
    await using screen = await render(dialog(tall("red")), { router: false });

    await userEvent.click(screen.getByRole("button", { name: "Actual size" }));
    await expect.element(screen.getByText("100%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("100% zoom")).toBeInTheDocument();

    await screen.rerender(dialog(tall("blue")));
    await expect.element(screen.getByRole("button", { name: "Actual size" })).toBeEnabled();
  });

  it("draws on a fitted image, with its tools clear of the header", async () => {
    await page.viewport(1440, 900);
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 1000;
    const src = canvas.toDataURL("image/png");
    const name = `${"a-long-screenshot-name-".repeat(4)}.png`;
    const file = new File([await (await fetch(src)).blob()], name, { type: "image/png" });
    const image = {
      src,
      name,
      mimeType: "image/png",
      edit: { file, name, mimeType: "image/png", save: vi.fn(async () => null) },
    };
    await using screen = await render(
      <ExpandedImageDialog preview={{ images: [image, image], index: 0 }} onClose={vi.fn()} />,
      // The dialog renders no links and reads no route.
      { router: false },
    );
    const scale = screen.getByRole("toolbar", { name: "Media controls" }).getByText(/%$/);
    await expect.element(scale).toBeVisible();
    const fitted = scale.element().textContent ?? "";
    await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await expect.element(scale).not.toHaveTextContent(fitted);

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    await expect.element(screen.getByRole("button", { name: "Done" })).toBeVisible();
    await expect.element(scale).toHaveTextContent(fitted);
    const tools = screen
      .getByRole("group", { name: "Drawing tool" })
      .element()
      .closest(".absolute");
    if (!tools) throw new Error("No drawing toolbar");
    const toolsRect = tools.getBoundingClientRect();
    const close = screen.getByRole("button", { name: "Cancel drawing" }).element();
    const caption = screen.getByText("1 / 2").element().parentElement;
    if (!caption) throw new Error("No caption");
    for (const element of [close, caption]) {
      const rect = element.getBoundingClientRect();
      const overlaps =
        rect.left < toolsRect.right &&
        toolsRect.left < rect.right &&
        rect.top < toolsRect.bottom &&
        toolsRect.top < rect.bottom;
      expect(overlaps && getComputedStyle(element).visibility === "visible").toBe(false);
    }
  });

  it("Enter saves after using the canvas following a toolbar click", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    const save = vi.fn(async (saved: File) => ({ src, file: saved }));
    const edit = { file, name: "shot.png", mimeType: "image/png", save };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src, name: "shot.png", mimeType: "image/png", edit }], index: 0 }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + x,
        y: frame.top + y,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    const strokeCount = () => overlay.element().querySelectorAll(":scope > path").length;
    const drawStroke = async (yOffset: number) => {
      const before = strokeCount();
      const box = overlay.element().getBoundingClientRect();
      await mouse("mousePressed", box.left + 10, box.top + yOffset);
      await mouse("mouseMoved", box.left + 40, box.top + yOffset);
      await mouse("mouseReleased", box.left + 40, box.top + yOffset);
      await vi.waitFor(() => expect(strokeCount()).toBe(before + 1));
    };
    const erase = screen.getByRole("button", { name: "Erase a stroke (E)" });
    const done = screen.getByRole("button", { name: "Done" });

    for (const yOffset of [12, 36]) await drawStroke(yOffset);

    await userEvent.click(erase);
    await expect.element(erase).toHaveFocus();
    const box = overlay.element().getBoundingClientRect();
    await mouse("mousePressed", box.left + 25, box.top + 36);
    await mouse("mouseReleased", box.left + 25, box.top + 36);
    await vi.waitFor(() => expect(strokeCount()).toBe(1));
    await expect.element(done).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    await expect.element(done).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Draw on image" })).toHaveFocus();
  });

  it.each([
    { from: "header", to: "image", closes: false },
    { from: "image", to: "header", closes: false },
    { from: "stage", to: "image", closes: false },
    { from: "image", to: "stage", closes: false },
    { from: "header", to: "header", closes: true },
    { from: "stage", to: "stage", closes: true },
    // The empty area spans several elements; crossing between them is still a plain click.
    { from: "stage", to: "header", closes: true },
  ] as const)(
    "a press dragged from the $from to the $to closes the preview: $closes",
    async ({ from, to, closes }) => {
      await page.viewport(1280, 800);
      const onClose = vi.fn();
      await using screen = await render(
        <ExpandedImageDialog
          preview={{ images: [{ src: PIXEL, name: "shot.png" }], index: 0 }}
          onClose={onClose}
        />,
        // The dialog renders no links and reads no route.
        { router: false },
      );
      const image = screen.getByRole("img", { name: "shot.png", exact: true });
      await expect.element(image).toBeVisible();
      const closeBox = screen
        .getByRole("button", { name: "Close image preview" })
        .element()
        .getBoundingClientRect();
      const imageBox = image.element().getBoundingClientRect();
      const points = {
        // Beside Close, and beside the fitted image: both empty, so a plain click closes.
        header: { x: closeBox.left - 30, y: closeBox.top + closeBox.height / 2 },
        stage: { x: imageBox.left - 8, y: imageBox.top + imageBox.height / 2 },
        image: { x: imageBox.left + imageBox.width / 2, y: imageBox.top + imageBox.height / 2 },
      };
      for (const area of ["header", "stage"] as const) {
        const element = document.elementFromPoint(points[area].x, points[area].y);
        expect(element?.hasAttribute("data-media-backdrop"), area).toBe(true);
      }
      const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: frame.left + x,
          y: frame.top + y,
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      await mouse("mousePressed", points[from].x, points[from].y);
      await mouse("mouseMoved", points[to].x, points[to].y);
      await mouse("mouseReleased", points[to].x, points[to].y);

      if (closes) await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      else {
        await expect.element(image).toBeVisible();
        expect(onClose).not.toHaveBeenCalled();
      }
    },
  );

  it("picking a color swatch while typing a text label recolors the preview and saved image", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 240;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Expected a 2d canvas context");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    let savedFile: File | null = null;
    const save = vi.fn(async (saved: File) => {
      savedFile = saved;
      return { src, file: saved };
    });
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            {
              src,
              name: "shot.png",
              mimeType: "image/png",
              edit: { file, name: "shot.png", mimeType: "image/png", save },
            },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    await userEvent.click(screen.getByRole("button", { name: "Add a text label (T)" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const box = overlay.element().getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });

    const input = screen.getByRole("textbox", { name: "Text label" });
    await userEvent.type(input, "Bug");
    await userEvent.click(screen.getByRole("radio", { name: "Red" }));
    await userEvent.type(input, " here");
    await vi.waitFor(() => {
      const label = overlay.element().querySelector("text");
      expect(label?.textContent).toBe("Bug here");
      expect(label?.getAttribute("fill")).toBe("#ef4444");
      expect(label?.getAttribute("stroke")).toBe("rgba(0,0,0,0.6)");
    });

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    if (!savedFile) throw new Error("Expected flattened image file");

    const bitmap = await createImageBitmap(savedFile);
    using _bitmap = { [Symbol.dispose]: () => bitmap.close() };
    const decoded = document.createElement("canvas");
    decoded.width = bitmap.width;
    decoded.height = bitmap.height;
    const decodedContext = decoded.getContext("2d");
    if (!decodedContext) throw new Error("Expected a 2d canvas context");
    decodedContext.drawImage(bitmap, 0, 0);
    const { data } = decodedContext.getImageData(0, 0, decoded.width, decoded.height);
    let redPixels = 0;
    let bluePixels = 0;
    for (let index = 0; index < data.length; index += 4) {
      const r = data[index]!;
      const g = data[index + 1]!;
      const b = data[index + 2]!;
      if (r > 180 && g < 120 && b < 120) redPixels += 1;
      else if (b > 150 && r < 120) bluePixels += 1;
    }
    expect(redPixels).toBeGreaterThan(0);
    expect(bluePixels).toBe(0);
  });

  it("sizes side gutters from the pop-out window width rather than the main window width", async () => {
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await using _restoreViewport = asyncDisposeWithTest(() =>
      page.viewport(originalViewport.width, originalViewport.height),
    );

    const frame = document.createElement("iframe");
    frame.style.cssText =
      "position: fixed; left: 0; top: 0; width: 500px; height: 600px; border: 0";
    document.body.append(frame);
    using _frame = disposeWithTest(() => frame.remove());
    const popout = frame.contentWindow as Window & typeof globalThis;
    for (const style of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
      popout.document.head.append(popout.document.importNode(style, true));
    }
    const popups = document.createElement("div");
    popout.document.body.append(popups);

    // Main window is wide (>= 640px), pop-out is narrow (< 640px) -> gutter must be 0.
    await page.viewport(1200, 800);
    await using _screen = await render(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popups}>
          <ExpandedImageDialog
            preview={{
              images: [
                { src: PIXEL, name: "shot.png" },
                { src: PIXEL, name: "shot-2.png" },
              ],
              index: 0,
            }}
            onClose={vi.fn()}
          />
        </PortalContainerContext>
      </OwnerWindowContext>,
      { router: false },
    );

    const readStage = () => {
      const stage = popout.document.querySelector<HTMLElement>('[style*="--media-width"]');
      expect(stage).not.toBeNull();
      const mediaWidth = Number.parseFloat(stage!.style.getPropertyValue("--media-width"));
      return { stage: stage!, mediaWidth };
    };

    await vi.waitFor(() => {
      const { stage, mediaWidth } = readStage();
      expect(popout.innerWidth).toBeLessThan(640);
      expect(window.innerWidth).toBeGreaterThanOrEqual(640);
      expect(stage.clientWidth).toBeGreaterThan(200);
      expect(mediaWidth).toBe(stage.clientWidth);
    });

    // Main window is narrow (< 640px), pop-out is wide (>= 640px) -> gutter must be 96.
    await page.viewport(500, 800);
    frame.style.width = "800px";
    await vi.waitFor(() => {
      const { stage, mediaWidth } = readStage();
      expect(popout.innerWidth).toBeGreaterThanOrEqual(640);
      expect(window.innerWidth).toBeLessThan(640);
      expect(stage.clientWidth).toBeGreaterThan(500);
      expect(mediaWidth).toBe(stage.clientWidth - 96);
    });
  });

  it("restores focus to the pop-out opener element instead of the main window's active element", async () => {
    const frame = document.createElement("iframe");
    frame.style.cssText =
      "position: fixed; left: 0; top: 0; width: 800px; height: 600px; border: 0";
    document.body.append(frame);
    using _frame = disposeWithTest(() => frame.remove());
    const popout = frame.contentWindow as Window & typeof globalThis;
    const popups = document.createElement("div");
    popout.document.body.append(popups);

    // Create a pop-out-realm button to verify cross-window HTMLElement focus restoration.
    const popoutOpener = popout.document.createElement("button");
    popoutOpener.type = "button";
    popoutOpener.textContent = "Pop-out opener";
    popout.document.body.append(popoutOpener);

    const mainOpener = document.createElement("button");
    mainOpener.type = "button";
    mainOpener.textContent = "Main opener";
    document.body.append(mainOpener);
    using _mainOpener = disposeWithTest(() => mainOpener.remove());

    mainOpener.focus();
    popoutOpener.focus();
    expect(document.activeElement).toBe(frame);
    expect(popout.document.activeElement).toBe(popoutOpener);

    function Harness() {
      const [open, setOpen] = useState(true);
      if (!open) return null;
      return (
        <OwnerWindowContext value={popout}>
          <PortalContainerContext value={popups}>
            <ExpandedImageDialog
              preview={{ images: [{ src: PIXEL, name: "shot.png" }], index: 0 }}
              onClose={() => setOpen(false)}
            />
          </PortalContainerContext>
        </OwnerWindowContext>
      );
    }

    await using _screen = await render(<Harness />, { router: false });

    const closeButton = await vi.waitFor(() => {
      const button = popout.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Close image preview"]',
      );
      expect(button).not.toBeNull();
      expect(popout.document.activeElement).toBe(button);
      return button!;
    });

    await act(async () => {
      closeButton.click();
    });

    await vi.waitFor(() => {
      expect(popout.document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(popout.document.activeElement).toBe(popoutOpener);
  });

  it("handles annotation shortcuts, label Escape, arrow erase, Undo, and Enter inside a thread pop-out", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");

    const frame = document.createElement("iframe");
    frame.style.cssText =
      "position: fixed; left: 0; top: 0; width: 900px; height: 700px; border: 0";
    document.body.append(frame);
    using _frame = disposeWithTest(() => frame.remove());
    const popout = frame.contentWindow as Window & typeof globalThis;
    for (const style of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
      popout.document.head.append(popout.document.importNode(style, true));
    }
    const popups = popout.document.createElement("div");
    popout.document.body.append(popups);

    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 300;
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "popout-shot.png", {
      type: "image/png",
    });
    const save = vi.fn(async (editedFile: File) => ({ src, file: editedFile }));
    const onClose = vi.fn();

    await using _screen = await render(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popups}>
          <ExpandedImageDialog
            preview={{
              images: [
                {
                  src,
                  name: "popout-shot.png",
                  mimeType: "image/png",
                  edit: { file, name: "popout-shot.png", mimeType: "image/png", save },
                },
              ],
              index: 0,
            }}
            onClose={onClose}
          />
        </PortalContainerContext>
      </OwnerWindowContext>,
      { router: false },
    );

    const drawButton = await vi.waitFor(() => {
      const button = popout.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Draw on image"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      drawButton.click();
    });

    const overlaySvg = await vi.waitFor(() => {
      const svg = popout.document.querySelector<SVGSVGElement>(
        'svg[aria-label="Draw on popout-shot.png"]',
      );
      expect(svg).not.toBeNull();
      return svg!;
    });
    const toolButton = (label: string) =>
      popout.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const dispatchPopoutKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
      target.dispatchEvent(
        new popout.KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          view: popout,
          ...init,
        }),
      );
    };

    // Main-window keydown must not switch tools in the pop-out overlay.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
      );
    });
    expect(toolButton("Draw freehand (D)").getAttribute("aria-pressed")).toBe("true");
    expect(toolButton("Draw an arrow (A)").getAttribute("aria-pressed")).toBe("false");

    // Pop-out keydown switches tools (A -> Arrow, T -> Text).
    await act(async () => {
      dispatchPopoutKey(overlaySvg, "a");
    });
    expect(toolButton("Draw an arrow (A)").getAttribute("aria-pressed")).toBe("true");

    // Draw an arrow in the pop-out SVG.
    const rect = overlaySvg.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(0);
    await act(async () => {
      overlaySvg.dispatchEvent(
        new popout.PointerEvent("pointerdown", {
          button: 0,
          pointerId: 1,
          clientX: rect.left + rect.width * 0.2,
          clientY: rect.top + rect.height * 0.2,
          bubbles: true,
          cancelable: true,
        }),
      );
      overlaySvg.dispatchEvent(
        new popout.PointerEvent("pointermove", {
          button: 0,
          pointerId: 1,
          clientX: rect.left + rect.width * 0.7,
          clientY: rect.top + rect.height * 0.7,
          bubbles: true,
          cancelable: true,
        }),
      );
      overlaySvg.dispatchEvent(
        new popout.PointerEvent("pointerup", {
          button: 0,
          pointerId: 1,
          clientX: rect.left + rect.width * 0.7,
          clientY: rect.top + rect.height * 0.7,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    const arrowPath = await vi.waitFor(() => {
      const path = overlaySvg.querySelector<SVGPathElement>("path[data-arrow]");
      expect(path).not.toBeNull();
      return path!;
    });
    expect(arrowPath instanceof popout.SVGPathElement).toBe(true);

    // Switch to Erase (`e`) and click the pop-out-realm SVGPathElement to erase the arrow.
    await act(async () => {
      dispatchPopoutKey(overlaySvg, "e");
    });
    expect(toolButton("Erase a stroke (E)").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      arrowPath.dispatchEvent(
        new popout.PointerEvent("pointerdown", {
          button: 0,
          pointerId: 2,
          clientX: rect.left + rect.width * 0.45,
          clientY: rect.top + rect.height * 0.45,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(overlaySvg.querySelector("path[data-arrow]")).toBeNull();

    // Mod+Z in the pop-out undoes the erase and restores the arrow.
    await act(async () => {
      dispatchPopoutKey(overlaySvg, "z", { ctrlKey: true });
    });
    expect(overlaySvg.querySelector("path[data-arrow]")).not.toBeNull();

    // Switch to Text (`t`), open the text input, verify typing `d` inside a pop-out-realm input
    // does not switch tools, and Escape cancels the label without closing the dialog.
    await act(async () => {
      dispatchPopoutKey(overlaySvg, "t");
    });
    expect(toolButton("Add a text label (T)").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      overlaySvg.dispatchEvent(
        new popout.PointerEvent("pointerdown", {
          button: 0,
          pointerId: 3,
          clientX: rect.left + rect.width * 0.3,
          clientY: rect.top + rect.height * 0.3,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const labelInput = popout.document.querySelector<HTMLInputElement>(
      'input[aria-label="Text label"]',
    );
    expect(labelInput).not.toBeNull();
    expect(labelInput instanceof popout.HTMLInputElement).toBe(true);

    await act(async () => {
      dispatchPopoutKey(labelInput!, "d");
    });
    expect(toolButton("Add a text label (T)").getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      dispatchPopoutKey(labelInput!, "Escape");
    });
    expect(popout.document.querySelector('input[aria-label="Text label"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Enter on a pop-out-realm button must NOT trigger Done/save.
    const drawToolButton = toolButton("Draw freehand (D)");
    expect(drawToolButton instanceof popout.HTMLButtonElement).toBe(true);
    await act(async () => {
      drawToolButton.focus();
      dispatchPopoutKey(drawToolButton, "Enter");
    });
    expect(save).not.toHaveBeenCalled();

    // Enter on a non-button pop-out target saves the drawing.
    await act(async () => {
      dispatchPopoutKey(overlaySvg, "Enter");
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  });
});
