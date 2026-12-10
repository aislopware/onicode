import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const renderedViews = vi.hoisted(
  () => [] as Array<{ className: string; style: Record<string, unknown> }>,
);

vi.mock("react-native", () => ({
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => {
    renderedViews.push({ className: className ?? "", style: style ?? {} });
    return <>{children}</>;
  },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock("./AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));

import { TREE_PAD_Y, TreeRowBody } from "./TreeRow.shared";
import type { TreeRowProps } from "./TreeRow.types";

function renderConnectors(branch: TreeRowProps["branch"], stem: TreeRowProps["stem"] = null) {
  renderedViews.length = 0;
  renderToStaticMarkup(
    <TreeRowBody
      level={1}
      leading={<span />}
      title="Worker"
      branch={branch}
      stem={stem}
      controls={null}
    />,
  );
  return [...renderedViews];
}

describe("TreeRowBody connectors", () => {
  it("keeps the upper trunk active into an active branch while continuing muted below it", () => {
    const nodes = renderConnectors({ last: false, active: true, trunkActive: false });
    const elbow = nodes.find((node) => node.style.borderBottomLeftRadius !== undefined);
    expect(elbow).toBeDefined();
    expect(elbow?.className).toContain("border-adaptive-sky-500-a25-400-a25");
    expect(elbow?.style.top).toBe(-TREE_PAD_Y - 0.5);
    expect(elbow?.style.height).toBeUndefined();

    // No full-row muted trunk overlays the active upper run from -PAD_Y.
    const fullRowMutedTrunk = nodes.find(
      (node) =>
        node.className.includes("bg-dot-separator") &&
        node.style.top === -TREE_PAD_Y &&
        node.style.bottom === 0,
    );
    expect(fullRowMutedTrunk).toBeUndefined();

    // Lower continuation to inactive later siblings is muted (title-line stub + flex-1 lower band).
    const lowerMutedTrunk = nodes.filter((node) => node.className.includes("bg-dot-separator"));
    expect(lowerMutedTrunk).toHaveLength(2);
  });

  it("renders a full-row active trunk past a completed sibling when a later sibling is active", () => {
    const nodes = renderConnectors({ last: false, active: false, trunkActive: true });
    const elbow = nodes.find((node) => node.style.borderBottomLeftRadius !== undefined);
    expect(elbow?.className).toContain("border-dot-separator");
    expect(elbow?.style.height).toBe(6);

    const fullRowActiveTrunk = nodes.find(
      (node) =>
        node.className.includes("bg-adaptive-sky-500-a25-400-a25") &&
        node.style.top === -TREE_PAD_Y &&
        node.style.bottom === 0,
    );
    expect(fullRowActiveTrunk).toBeDefined();
  });

  it("renders both split lower trunk and stem side-by-side when an active parent has inactive later siblings", () => {
    const nodes = renderConnectors(
      { last: false, active: true, trunkActive: false },
      { active: true },
    );
    const flexBands = nodes.filter((node) => node.className === "flex-1");
    expect(flexBands).toHaveLength(1);
    const lowerMutedTrunk = nodes.filter((node) => node.className.includes("bg-dot-separator"));
    const stemSegments = nodes.filter((node) =>
      node.className.includes("bg-adaptive-sky-500-a25-400-a25"),
    );
    expect(lowerMutedTrunk).toHaveLength(2);
    expect(stemSegments).toHaveLength(2);
  });

  it("renders only the L-connector with no continuing trunk for the last child", () => {
    const nodes = renderConnectors({ last: true, active: true, trunkActive: false });
    const elbow = nodes.find((node) => node.style.borderBottomLeftRadius !== undefined);
    expect(elbow?.className).toContain("border-adaptive-sky-500-a25-400-a25");
    expect(elbow?.style.top).toBe(-TREE_PAD_Y - 0.5);

    const trunks = nodes.filter(
      (node) =>
        node.className.includes("bg-dot-separator") ||
        node.className.includes("bg-adaptive-sky-500-a25-400-a25"),
    );
    expect(trunks).toHaveLength(0);
  });
});
