import { expect, it } from "vite-plus/test";

import "../index.css";
import { syncDocumentPinchZoomAttribute } from "./pinchZoom";

it("releases overscroll containment on #root, #root descendants, and body-portaled overlays while pinch-zoomed", () => {
  const existingRoot = document.getElementById("root");
  const root = existingRoot ?? document.createElement("div");
  if (!existingRoot) {
    root.id = "root";
    document.body.append(root);
  }

  const rootScroller = document.createElement("div");
  rootScroller.className = "overflow-y-auto overscroll-contain";
  root.append(rootScroller);

  const rootPlainScroller = document.createElement("div");
  rootPlainScroller.className = "overflow-y-auto";
  root.append(rootPlainScroller);

  // Base UI dialogs, popovers, menus, selects, and toasts portal directly onto document.body.
  const portalHost = document.createElement("div");
  portalHost.dataset.baseUiPortal = "";
  const portalScroller = document.createElement("div");
  portalScroller.className = "overflow-y-auto overscroll-contain";
  portalHost.append(portalScroller);
  const portalPlainScroller = document.createElement("div");
  portalPlainScroller.className = "overflow-y-auto";
  portalHost.append(portalPlainScroller);
  document.body.append(portalHost);

  using _cleanup = {
    [Symbol.dispose]: () => {
      document.documentElement.removeAttribute("data-pinch-zoomed");
      document.documentElement.classList.remove("electron-mac");
      rootScroller.remove();
      rootPlainScroller.remove();
      portalHost.remove();
      if (!existingRoot) root.remove();
    },
  };

  for (const electronMac of [false, true]) {
    document.documentElement.classList.toggle("electron-mac", electronMac);
    document.documentElement.removeAttribute("data-pinch-zoomed");

    // At scale 1, containment stays active everywhere (including .electron-mac base rules).
    expect(getComputedStyle(root).overscrollBehaviorY).toBe("none");
    expect(getComputedStyle(rootScroller).overscrollBehaviorY).toBe("contain");
    expect(getComputedStyle(portalScroller).overscrollBehaviorY).toBe("contain");
    expect(getComputedStyle(rootPlainScroller).overscrollBehaviorY).toBe(
      electronMac ? "contain" : "auto",
    );
    expect(getComputedStyle(portalPlainScroller).overscrollBehaviorY).toBe(
      electronMac ? "contain" : "auto",
    );

    // While pinch-zoomed, containment is released on #root, its descendants, and body portals.
    document.documentElement.setAttribute("data-pinch-zoomed", "");
    expect(getComputedStyle(root).overscrollBehaviorY).toBe("auto");
    expect(getComputedStyle(rootScroller).overscrollBehaviorY).toBe("auto");
    expect(getComputedStyle(rootPlainScroller).overscrollBehaviorY).toBe("auto");
    expect(getComputedStyle(portalScroller).overscrollBehaviorY).toBe("auto");
    expect(getComputedStyle(portalScroller).overscrollBehaviorX).toBe("auto");
    expect(getComputedStyle(portalPlainScroller).overscrollBehaviorY).toBe("auto");
  }
});

it("syncs data-pinch-zoomed on documentElement from visualViewport scale changes", () => {
  const listeners = new Set<() => void>();
  let scale = 1;
  const fakeViewport = {
    get scale() {
      return scale;
    },
    addEventListener(type: string, listener: () => void) {
      if (type === "resize") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "resize") listeners.delete(listener);
    },
  };
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: fakeViewport,
  });

  let stop: (() => void) | undefined;
  using _cleanup = {
    [Symbol.dispose]: () => {
      stop?.();
      document.documentElement.removeAttribute("data-pinch-zoomed");
      if (original) {
        Object.defineProperty(window, "visualViewport", original);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    },
  };
  stop = syncDocumentPinchZoomAttribute();

  expect(document.documentElement.hasAttribute("data-pinch-zoomed")).toBe(false);

  scale = 1.5;
  for (const listener of listeners) listener();
  expect(document.documentElement.hasAttribute("data-pinch-zoomed")).toBe(true);

  scale = 1;
  for (const listener of listeners) listener();
  expect(document.documentElement.hasAttribute("data-pinch-zoomed")).toBe(false);
});
