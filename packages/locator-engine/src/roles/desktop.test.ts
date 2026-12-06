import { describe, expect, it } from "vite-plus/test";

import type { AriaRole, StepsExpr } from "../expression.ts";
import { evaluate } from "../match.ts";
import { makeTreeView, type TreeNode } from "../tree/view.ts";
import snapshots from "./__fixtures__/cua-snapshots.json" with { type: "json" };
import { joinTrees, projectCuaWindow, type CuaElement, type CuaWindowRead } from "./desktop.ts";

const read = (snapshotId: string): CuaWindowRead => {
  const found = snapshots.find((snapshot) => snapshot.snapshot_id === snapshotId);
  if (found === undefined) throw new Error(`no fixture ${snapshotId}`);
  return found;
};

const macos = (snapshotId: string, scope: "window" | "menubar" = "window") =>
  projectCuaWindow(read(snapshotId), { platform: "macos", scope });

const matches = (nodes: ReadonlyArray<TreeNode>, expr: StepsExpr) =>
  evaluate(makeTreeView(nodes), expr).map((index) => nodes[index]);

const role = (name: AriaRole, accessibleName?: string): StepsExpr => ({
  steps: [
    {
      k: "role",
      role: name,
      ...(accessibleName === undefined ? {} : { name: { s: accessibleName } }),
    },
  ],
});

describe("desktop role tables", () => {
  it("maps TextEdit's controls and names the window buttons", () => {
    const nodes = macos("s00000006");
    expect(matches(nodes, role("button", "text color"))).toMatchObject([
      { h: "s00000006:22", name: "text color" },
    ]);
    expect(matches(nodes, role("button", "font size"))).toMatchObject([{ h: "s00000006:27" }]);
    expect(matches(nodes, role("combobox", "font size"))).toMatchObject([
      { value: "12", editable: true },
    ]);
    expect(matches(nodes, role("button", "Close"))).toMatchObject([{ h: "s00000006:34" }]);
    expect(matches(nodes, role("button", "Full Screen"))).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ role: "", name: "Untitled", parent: -1 });
  });

  it("scopes Brave to its window or its menu bar", () => {
    const window = macos("s00000012");
    const menuBar = macos("s00000012", "menubar");
    expect(matches(window, role("menuitem", "Edit"))).toHaveLength(0);
    expect(matches(menuBar, role("menuitem", "Edit"))).toHaveLength(1);
    // A closed menu's items have no frame: hidden, so getByRole skips them.
    expect(matches(menuBar, role("menuitem", "Copy"))).toHaveLength(0);
    expect(matches(window, role("tab"))).toHaveLength(1);
    expect(matches(window, role("textbox"))).toHaveLength(2);
    expect(
      matches(window, {
        steps: [
          { k: "role", role: "document" },
          { k: "role", role: "textbox" },
        ],
      }),
    ).toHaveLength(1);
    expect(matches(window, role("combobox", "Tab search"))).toHaveLength(1);
  });

  it("hangs an observation under the row whose frame holds it", () => {
    const nodes = macos("s00000012");
    const observed = nodes.find((node) => node.h === undefined);
    expect(observed).toMatchObject({ role: "group", ownText: "[redacted] - Brave", parent: 0 });
  });

  it("reads static text from its value, not its description", () => {
    // Calculator's display, as cua 0.73.0 reads it: `label` is AXDescription, `value` the text shown.
    const frame = { x: 510, y: 514, w: 230, h: 408 };
    const nodes = projectCuaWindow(
      {
        elements: [{ element_index: 0, depth: 0, role: "AXWindow", label: "Calculator", frame }],
        observations: [
          {
            depth: 2,
            parent_index: 0,
            role: "AXStaticText",
            label: "Edit field",
            value: "84",
            frame: { x: 692, y: 603, w: 38, h: 36 },
          },
        ],
      },
      { platform: "macos", scope: "window" },
    );
    expect(matches(nodes, { steps: [{ k: "text", m: { s: "84" }, exact: true }] })).toMatchObject([
      { name: "Edit field", ownText: "84" },
    ]);
  });

  it("hides a row scrolled out of the sheet it sits in", () => {
    const nodes = macos("s0000000b");
    expect(nodes[0]).toMatchObject({ role: "dialog", name: "open-panel" });
    expect(matches(nodes, role("textbox", "Workspace"))).toMatchObject([
      { visible: false, value: "Workspace" },
    ]);
  });

  it("joins window trees, each window a root", () => {
    const joined = joinTrees([macos("s00000006"), macos("s0000000b")]);
    const second = joined.findIndex((node, index) => index > 0 && node.parent === -1);
    expect(joined[second]).toMatchObject({ role: "dialog" });
    expect(joined.slice(second + 1).every((node) => node.parent >= second)).toBe(true);
    expect(matches(joined, role("textbox", "Workspace"))).toHaveLength(1);
  });

  it("reads a checkable's state from its value; selected only without one, and as a tab's own", () => {
    // cua puts `selected: false` on every macOS row (see the fixtures); AXValue is a checkbox's state.
    const row = (
      index: number,
      fields: Pick<CuaElement, "role" | "label" | "selected"> & Partial<CuaElement>,
    ): CuaElement => ({
      element_index: index,
      element_token: `s1:${index}`,
      depth: 1,
      parent_index: 0,
      enabled: true,
      frame: { x: 0, y: index * 20, w: 100, h: 20 },
      ...fields,
    });
    const nodes = projectCuaWindow(
      {
        elements: [
          { element_index: 0, depth: 0, role: "AXWindow", frame: { x: 0, y: 0, w: 400, h: 400 } },
          row(1, { role: "AXCheckBox", label: "Wrap", selected: false, value: "1" }),
          row(2, { role: "AXCheckBox", label: "Ruler", selected: true, value: "0" }),
          row(3, {
            role: "AXCheckBox",
            subrole: "AXSwitch",
            label: "Sync",
            selected: false,
            value: "1",
          }),
          row(4, { role: "AXRadioButton", label: "Plain", selected: false, value: "1" }),
          row(5, { role: "AXCheckBox", label: "Legacy", selected: true }),
          row(6, {
            role: "AXRadioButton",
            subrole: "AXTabButton",
            label: "Tab",
            selected: true,
            value: "1",
          }),
        ],
      },
      { platform: "macos", scope: "window" },
    );
    expect(nodes.slice(1)).toMatchObject([
      { role: "checkbox", name: "Wrap", checked: true },
      { role: "checkbox", name: "Ruler", checked: false },
      { role: "switch", name: "Sync", checked: true },
      { role: "radio", name: "Plain", checked: true },
      { role: "checkbox", name: "Legacy", checked: true },
      { role: "tab", name: "Tab", selected: true },
    ]);
    expect(
      matches(nodes, { steps: [{ k: "role", role: "checkbox", checked: true }] }),
    ).toHaveLength(2);
  });

  it("maps Windows and Linux rows by their tables", () => {
    const windows = projectCuaWindow(
      {
        elements: [
          { element_index: 0, depth: 0, role: "Window", label: "Notepad" },
          { element_index: 1, depth: 1, parent_index: 0, role: "Window", label: "Save as" },
          { element_index: 2, depth: 2, parent_index: 1, role: "Button", label: "Save" },
          { element_index: 3, depth: 1, parent_index: 0, role: "Edit", value: "hi" },
        ],
      },
      { platform: "windows", scope: "window" },
    );
    expect(windows.map((node) => node.role)).toEqual(["", "dialog", "button", "textbox"]);
    const linux = projectCuaWindow(
      {
        elements: [
          { element_index: 0, depth: 0, role: "frame", label: "Calculator" },
          { element_index: 1, depth: 1, parent_index: 0, role: "push button", label: "7" },
          { element_index: 2, depth: 1, parent_index: 0, role: "check menu item", value: "1" },
        ],
      },
      { platform: "linux", scope: "window" },
    );
    expect(linux).toMatchObject([
      { role: "" },
      { role: "button", name: "7" },
      { role: "menuitemcheckbox", checked: true },
    ]);
  });
});
