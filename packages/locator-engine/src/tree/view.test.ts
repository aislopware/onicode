import { describe, expect, it } from "vite-plus/test";

import type { StepsExpr } from "../expression.ts";
import { evaluate } from "../match.ts";
import { locateInTree, makeTreeView, type TreeNode } from "./view.ts";

const base = { disabled: false, visible: true, editable: false } as const;

// window > [row 1 > (label "Name", button "Save"), row 2 > (label "Total", textbox "Total")]
const nodes: ReadonlyArray<TreeNode> = [
  { ...base, h: "w", parent: -1, role: "group", name: "", ownText: "" },
  { ...base, h: "r1", parent: 0, role: "row", name: "", ownText: "" },
  { ...base, h: "l1", parent: 1, role: "", name: "", ownText: "Name" },
  { ...base, h: "b1", parent: 1, role: "button", name: "Save", ownText: "Save" },
  { ...base, h: "r2", parent: 0, role: "row", name: "", ownText: "" },
  { ...base, h: "l2", parent: 4, role: "", name: "", ownText: "Total" },
  {
    ...base,
    h: "t2",
    parent: 4,
    role: "textbox",
    name: "Total",
    ownText: "",
    value: "42",
    editable: true,
    testId: "total",
  },
];

const view = makeTreeView(nodes);
const handles = (expr: StepsExpr) => evaluate(view, expr).map((index) => nodes[index]?.h);

describe("tree view matching", () => {
  it("matches text on the innermost node whose own text matches (the self rule)", () => {
    expect(handles({ steps: [{ k: "text", m: { s: "save" } }] })).toEqual(["b1"]);
    expect(handles({ steps: [{ k: "text", m: { s: "Name Save" } }] })).toEqual(["r1"]);
  });

  it("scopes has to each candidate and keeps document order for or", () => {
    expect(
      handles({
        steps: [
          { k: "role", role: "row" },
          { k: "filter", has: { steps: [{ k: "role", role: "button", name: { s: "Save" } }] } },
        ],
      }),
    ).toEqual(["r1"]);
    expect(
      handles({
        steps: [
          { k: "role", role: "textbox" },
          { k: "or", other: { steps: [{ k: "role", role: "button" }] } },
        ],
      }),
    ).toEqual(["b1", "t2"]);
    expect(
      handles({
        steps: [
          { k: "role", role: "row" },
          { k: "nth", n: -1 },
        ],
      }),
    ).toEqual(["r2"]);
  });

  it("labels form controls by name and finds test ids exactly", () => {
    expect(handles({ steps: [{ k: "label", m: { s: "total" } }] })).toEqual(["t2"]);
    expect(handles({ steps: [{ k: "testId", m: { s: "total" } }] })).toEqual(["t2"]);
    expect(handles({ steps: [{ k: "testId", m: { s: "tot" } }] })).toEqual([]);
  });

  it("refuses browser-only locators on a tree", () => {
    expect(
      locateInTree(view, { steps: [{ k: "css", selector: "button" }] }, { surface: "device" }),
    ).toEqual({ invalid: '"css" locators work in the browser only' });
  });
});
