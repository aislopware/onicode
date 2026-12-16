import { ProviderDriverKind } from "@onicode/contracts";
import { expect, it } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

it("keeps two-letter provider instance badges on a single line inside wrap-anywhere containers", async () => {
  await using screen = await render(
    <div className="wrap-anywhere flex items-center gap-1.5 text-xs">
      <ProviderInstanceIcon
        driverKind={ProviderDriverKind.make("antigravity")}
        displayName="Antigravity nguyennamagy@"
        showBadge
        size="compact"
        indicatorBackground="var(--background)"
      />
      <span data-testid="handoff-model-label" className="min-w-0 wrap-anywhere font-medium">
        Gemini 4 Neon
      </span>
    </div>,
  );

  const badge = screen.container.querySelector<HTMLElement>(
    "[data-slot='provider-instance-badge']",
  );
  expect(badge).not.toBeNull();
  expect(badge!.textContent).toBe("AN");

  const textNode = badge!.firstChild!;
  const range = document.createRange();
  range.selectNodeContents(textNode);
  const lineRects = Array.from(range.getClientRects());
  expect(lineRects).toHaveLength(1);

  const badgeRect = badge!.getBoundingClientRect();
  const labelRect = screen.container
    .querySelector<HTMLElement>("[data-testid='handoff-model-label']")!
    .getBoundingClientRect();
  expect(badgeRect.height).toBeLessThanOrEqual(14);
  expect(badgeRect.right).toBeLessThanOrEqual(labelRect.left);
});
