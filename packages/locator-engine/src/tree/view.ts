import type { AriaRole, Box, FullObservation, StepsExpr, Surface, UiNode } from "../expression.ts";
import {
  capNodeText,
  evaluate,
  MAX_NODE_TEXT,
  MAX_OBSERVED_NODES,
  makeObservation,
  nearestNodes,
  type NodeView,
  validateExpr,
} from "../match.ts";
import { type ElementText, elementTextOf, normalizeWhiteSpace } from "../text.ts";

/**
 * One node of a normalised device or desktop tree (§3.5, §4.8), in pre-order, so array order is
 * document order. A role normaliser fills these from the driver's raw tree.
 */
export interface TreeNode {
  /** The driver's handle; absent for display-only nodes. */
  readonly h?: string;
  /** Index of the parent in the same array, `-1` for a root. */
  readonly parent: number;
  readonly role: AriaRole | "";
  /** The accessible name: the label, else content text for button, tab, link and menuitem. */
  readonly name: string;
  /** The node's own text: its label, else its value; `""` for textboxes, whose content is `value`. */
  readonly ownText: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly testId?: string;
  readonly checked?: boolean | "mixed";
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly pressed?: boolean | "mixed";
  readonly level?: number;
  readonly disabled: boolean;
  readonly visible: boolean;
  readonly editable: boolean;
  /** Hidden from the accessibility tree (skipped by `getByRole` unless `includeHidden`). */
  readonly hidden?: boolean;
  readonly box?: Box;
}

/** Roles whose `name` doubles as the label `getByLabel` matches (§1.4). */
const FORM_CONTROL_ROLES = new Set<string>([
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
]);

export interface TreeView extends NodeView<number> {
  readonly nodes: ReadonlyArray<TreeNode>;
  readonly toUiNode: (index: number) => UiNode;
}

/**
 * A `NodeView` over a pre-order `TreeNode[]`; nodes are addressed by index. Node text is its
 * children's text joined by a space when they have any, else its own text (§1.4).
 */
export const makeTreeView = (nodes: ReadonlyArray<TreeNode>): TreeView => {
  const children: Array<Array<number>> = nodes.map(() => []);
  const roots: Array<number> = [];
  nodes.forEach((node, index) => {
    if (node.parent >= 0 && node.parent < index) children[node.parent]?.push(index);
    else roots.push(index);
  });
  const textCache = new Map<number, ElementText>();
  const fullText = (index: number): string => {
    const kids = children[index] ?? [];
    const parts: Array<string> = [];
    for (const kid of kids) {
      const text = textOf(kid).normalized;
      if (text !== "") parts.push(text);
    }
    if (parts.length > 0) return parts.join(" ");
    return nodes[index]?.ownText ?? "";
  };
  const textOf = (index: number): ElementText => {
    let text = textCache.get(index);
    if (text === undefined) {
      text = elementTextOf(fullText(index));
      textCache.set(index, text);
    }
    return text;
  };
  const descendants = function* (index: number): Generator<number> {
    for (const kid of children[index] ?? []) {
      yield kid;
      yield* descendants(kid);
    }
  };
  const node = (index: number): TreeNode => {
    const found = nodes[index];
    if (found === undefined) throw new RangeError(`no tree node ${index}`);
    return found;
  };
  return {
    nodes,
    elements: function* (scope) {
      if (scope === null) {
        for (const root of roots) {
          yield root;
          yield* descendants(root);
        }
      } else yield* descendants(scope);
    },
    contains: (ancestor, index) => {
      for (let current = index; current >= 0; current = nodes[current]?.parent ?? -1) {
        if (current === ancestor) return true;
      }
      return false;
    },
    sortInDocumentOrder: (indices) => [...new Set(indices)].sort((a, b) => a - b),
    role: (index) => node(index).role,
    hiddenForAria: (index) => node(index).hidden === true,
    accessibleName: (index) => node(index).name,
    checked: (index) => node(index).checked ?? false,
    pressed: (index) => node(index).pressed ?? false,
    selected: (index) => node(index).selected ?? false,
    expanded: (index) => node(index).expanded,
    level: (index) => node(index).level ?? 0,
    disabled: (index) => node(index).disabled,
    text: textOf,
    skipForText: () => false,
    textChildren: function* (index) {
      for (const kid of children[index] ?? []) yield textOf(kid);
    },
    labels: (index) => {
      const found = node(index);
      return FORM_CONTROL_ROLES.has(found.role) && found.name !== ""
        ? [elementTextOf(found.name)]
        : [];
    },
    attribute: (index, name) => {
      const found = node(index);
      if (name === "placeholder") return found.placeholder ?? null;
      if (name === "data-testid") return found.testId ?? null;
      return null;
    },
    css: () => {
      throw new Error("CSS locators work in the browser only");
    },
    visible: (index) => node(index).visible,
    toUiNode: (index) => {
      const found = node(index);
      return {
        ...(found.h === undefined ? {} : { h: found.h }),
        role: found.role,
        name: capNodeText(normalizeWhiteSpace(found.name), MAX_NODE_TEXT),
        text: capNodeText(textOf(index).normalized, MAX_NODE_TEXT),
        ...(found.value === undefined ? {} : { value: capNodeText(found.value, MAX_NODE_TEXT) }),
        ...(found.checked === undefined ? {} : { checked: found.checked }),
        ...(found.selected === undefined ? {} : { selected: found.selected }),
        ...(found.expanded === undefined ? {} : { expanded: found.expanded }),
        ...(found.pressed === undefined ? {} : { pressed: found.pressed }),
        ...(found.level === undefined ? {} : { level: found.level }),
        disabled: found.disabled,
        visible: found.visible,
        editable: found.editable,
        ...(found.box === undefined ? {} : { box: found.box }),
      };
    },
  };
};

/**
 * One host-side `locate` over a tree: the first 50 matches as `UiNode`s, the uncapped count, and
 * `nearest` when asked and nothing matched. `invalid` carries a `bad_locator` reason.
 */
export const locateInTree = (
  view: TreeView,
  expr: StepsExpr,
  options: {
    readonly surface: Surface;
    readonly nearest?: boolean;
    readonly truncated?: true;
    readonly degraded?: string;
  },
): FullObservation | { readonly invalid: string } => {
  const invalid = validateExpr(expr, options.surface);
  if (invalid !== undefined) return { invalid };
  const matches = evaluate(view, expr);
  return makeObservation({
    total: matches.length,
    nodes: matches.slice(0, MAX_OBSERVED_NODES).map((index) => view.toUiNode(index)),
    ...(options.nearest === true && matches.length === 0
      ? { nearest: nearestNodes(view, expr) }
      : {}),
    ...(options.truncated === undefined ? {} : { truncated: options.truncated }),
    ...(options.degraded === undefined ? {} : { degraded: options.degraded }),
  });
};
