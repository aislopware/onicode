import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

interface Point {
  readonly x: number;
  readonly y: number;
}

const centre = (box: { x: number; y: number; width: number; height: number }): Point => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});

// `mouse.move` jumps straight to its target and takes tens of milliseconds a call, which the
// safe polygon reads as a resting pointer. Queue the steps together so they arrive like a real glide.
async function glide(
  mouse: { move(x: number, y: number): Promise<unknown> },
  from: Point,
  to: Point,
  count: number,
) {
  await Promise.all(
    Array.from({ length: count }, (_, step) =>
      mouse.move(
        from.x + ((to.x - from.x) * (step + 1)) / count,
        from.y + ((to.y - from.y) * (step + 1)) / count,
      ),
    ),
  );
}

// Onicode desktop exposes `window.desktopBridge`, so right-click opens a native OS context menu
// rather than `[data-context-menu="true"]`; diagonal fallback submenu travel is covered in real
// Chromium by `apps/web/src/contextMenuFallback.keyboard.browser.test.ts`.
test(
  "Hover cards stay open when the pointer moves diagonally",
  WEB,
  async ({ onicode, app, browser }) => {
    const project = await onicode.project("demo");
    await onicode.thread({ project, title: "Alpha", messages: ["a"] });
    await onicode.thread({ project, title: "Bravo", messages: ["b"] });
    const charlie = await onicode.thread({ project, title: "Charlie", messages: ["c"] });
    await onicode.open(charlie);

    const row = browser.locator(`[data-sidebar-row$=":${charlie.threadId}"]`);
    await row.waitFor();
    const rowCentre = centre((await row.boundingBox())!);
    try {
      await browser.mouse.move(rowCentre.x, rowCentre.y);
      const card = browser.locator('[data-slot="tooltip-popup"]:has-text("Charlie")');
      await card.waitFor();
      const cardBox = (await card.boundingBox())!;
      // The straight line to the card's lower left leaves the row through Bravo, the row below.
      await glide(
        browser.mouse,
        rowCentre,
        { x: cardBox.x + 30, y: cardBox.y + cardBox.height - 8 },
        30,
      );
      await app.screenshot("hover-card-after-diagonal");
      await expect(card).toBeVisible();
    } finally {
      await browser.mouse.move(700, 600);
    }
  },
);
