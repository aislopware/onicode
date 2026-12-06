import { describe, expect, it } from "vite-plus/test";

import type { AriaRole, StepsExpr } from "../expression.ts";
import { evaluate } from "../match.ts";
import { makeTreeView, type TreeNode } from "../tree/view.ts";
import android from "./__fixtures__/android-onicode-pair.json" with { type: "json" };
import ios from "./__fixtures__/ios-onicode-chats.json" with { type: "json" };
import { projectDevice, type RawDeviceNode } from "./device.ts";

interface Snapshot {
  readonly nodes: ReadonlyArray<RawDeviceNode>;
  readonly viewport?: { readonly width: number; readonly height: number };
}

const project = (snapshot: Snapshot) =>
  projectDevice(
    snapshot.nodes,
    snapshot.viewport === undefined ? {} : { viewport: snapshot.viewport },
  ).nodes;

const matches = (nodes: ReadonlyArray<TreeNode>, expr: StepsExpr) =>
  evaluate(makeTreeView(nodes), expr).map((index) => nodes[index]);

const role = (name: AriaRole, accessibleName?: string): StepsExpr => ({
  steps: [
    {
      k: "role",
      role: name,
      ...(accessibleName === undefined ? {} : { name: { s: accessibleName }, exact: true }),
    },
  ],
});
const text = (s: string, exact = false): StepsExpr => ({ steps: [{ k: "text", m: { s }, exact }] });
const label = (s: string): StepsExpr => ({ steps: [{ k: "label", m: { s } }] });
const testId = (s: string): StepsExpr => ({ steps: [{ k: "testId", m: { s }, exact: true }] });

/** The same snapshot with every ref renamed and every sibling list reversed. */
const scramble = (snapshot: Snapshot): Snapshot => {
  const byParent = new Map<number | undefined, Array<RawDeviceNode>>();
  for (const node of snapshot.nodes)
    byParent.set(node.parentIndex, [...(byParent.get(node.parentIndex) ?? []), node]);
  const order: Array<RawDeviceNode> = [];
  const visit = (parent: number | undefined) => {
    for (const node of [...(byParent.get(parent) ?? [])].reverse()) {
      order.push(node);
      if (node.index !== undefined) visit(node.index);
    }
  };
  visit(undefined);
  return {
    ...snapshot,
    nodes: order.map(({ depth: _depth, ...node }, position) => ({ ...node, ref: `r${position}` })),
  };
};

const CASES: ReadonlyArray<readonly [string, StepsExpr]> = [
  ["tab Chats", role("tab", "Chats")],
  ["button Search", role("button", "Search")],
  ["button Open (name from content)", role("button", "Open")],
  ["button Filter by state", role("button", "Filter by state")],
  ["textbox", role("textbox")],
  ["label Address", label("Address")],
  ["label Code", label("Code")],
  ["text Chats exact", text("Chats", true)],
  ["text Chats", text("Chats")],
  ["testId workspace-tab-threads", testId("workspace-tab-threads")],
];

describe("device role normaliser", () => {
  it("projects the iOS chats screen", () => {
    const nodes = project(ios);
    const tab = matches(nodes, role("tab", "Chats"));
    expect(tab).toMatchObject([
      { role: "tab", name: "Chats", selected: true, testId: "workspace-tab-threads", h: "e11" },
    ]);
    expect(matches(nodes, role("tablist"))).toHaveLength(1);
    expect(matches(nodes, role("button", "Search"))).toHaveLength(1);
    expect(matches(nodes, role("navigation"))).toHaveLength(1);
    expect(matches(nodes, text("No projects found", true))).toMatchObject([
      { role: "", visible: true },
    ]);
  });

  it("projects the Android pair screen", () => {
    const nodes = project(android);
    expect(matches(nodes, label("Address"))).toMatchObject([
      {
        role: "textbox",
        name: "Address",
        value: "",
        placeholder: "192.168.1.100:3773",
        editable: true,
        ownText: "",
      },
    ]);
    expect(matches(nodes, label("Code"))).toMatchObject([
      { role: "textbox", placeholder: "Pairing code" },
    ]);
    // The chip's outer button has no label; its name comes from its content.
    expect(matches(nodes, role("button", "Open"))).toMatchObject([{ h: "e11" }]);
    expect(matches(nodes, role("button", "Add environment"))).toMatchObject([{ disabled: true }]);
    expect(matches(nodes, text("Chats", true))).toMatchObject([{ role: "" }]);
    expect(matches(nodes, role("img", "Onicode"))).toHaveLength(0);
    expect(matches(nodes, role("textbox"))).toHaveLength(2);
  });

  it("keeps every count but nth when refs are renamed and siblings reordered", () => {
    for (const snapshot of [ios, android]) {
      const before = project(snapshot);
      const after = project(scramble(snapshot));
      for (const [, expr] of CASES)
        expect(matches(after, expr).map((node) => node?.name)).toEqual(
          expect.arrayContaining(matches(before, expr).map((node) => node?.name)),
        );
      for (const [, expr] of CASES)
        expect(matches(after, expr)).toHaveLength(matches(before, expr).length);
    }
  });

  it("strips the package from an Android resource id and restores inherited labels", () => {
    const nodes = projectDevice([
      { index: 0, type: "android.widget.FrameLayout", identifier: "com.app:id/root" },
      {
        index: 1,
        parentIndex: 0,
        type: "android.widget.Button",
        label: "Log in",
        identifier: "com.app:id/login",
        rect: { x: 0, y: 0, width: 10, height: 10 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: "android.widget.TextView",
        inheritsLabel: true,
        inheritsIdentifier: true,
      },
    ]).nodes;
    expect(nodes).toMatchObject([
      { role: "group", testId: "root" },
      { role: "button", name: "Log in", testId: "login", visible: true },
      { role: "", ownText: "Log in", testId: "login", visible: false },
    ]);
  });

  it("reads React Native's iOS role spelling and leaves out Android system bars", () => {
    const nodes = projectDevice(
      [
        { index: 0, type: "Other", label: "Remember me", value: "checkbox, checked" },
        {
          index: 1,
          type: "android.widget.FrameLayout",
          bundleId: "com.android.systemui",
          rect: { x: 0, y: 0, width: 400, height: 20 },
        },
        { index: 2, parentIndex: 1, type: "android.widget.TextView", label: "12:00" },
        { index: 3, type: "android.view.View", label: "Status", systemBar: "status" },
      ],
      { viewport: { width: 400, height: 800 } },
    ).nodes;
    expect(nodes).toMatchObject([{ role: "checkbox", name: "Remember me", checked: true }]);
    expect(nodes).toHaveLength(1);
  });

  it("hides a node under the soft keyboard but not the keyboard or the focused field", () => {
    const rect = (y: number) => ({ x: 0, y, width: 400, height: 40 });
    const nodes = projectDevice(
      [
        { index: 0, type: "Button", label: "Send", rect: rect(700) },
        { index: 1, type: "TextField", label: "Message", focused: true, rect: rect(700) },
        { index: 2, type: "Keyboard", rect: { x: 0, y: 500, width: 400, height: 300 } },
        { index: 3, parentIndex: 2, type: "Key", label: "a", rect: rect(600) },
      ],
      { viewport: { width: 400, height: 800 } },
    ).nodes;
    expect(nodes.map((node) => [node.name, node.visible])).toEqual([
      ["Send", false],
      ["Message", true],
      ["", true],
      ["a", true],
    ]);
  });
});
