import type { UiNode } from "../expression.ts";
import { capNodeText, MAX_NODE_TEXT, type NodeView } from "../match.ts";
import { isElementVisible } from "./vendor/playwright/domUtils.ts";
import {
  beginAriaCaches,
  endAriaCaches,
  getAriaChecked,
  getAriaDisabled,
  getAriaExpanded,
  getAriaLevel,
  getAriaPressed,
  getAriaRole,
  getAriaSelected,
  getElementAccessibleNameText,
  getReadonly,
  isElementHiddenForAria,
  kAriaCheckedRoles,
  kAriaExpandedRoles,
  kAriaLevelRoles,
  kAriaPressedRoles,
  kAriaSelectedRoles,
} from "./vendor/playwright/roleUtils.ts";
import {
  type ElementText,
  elementText,
  getElementLabels,
  shouldSkipForTextMatching,
} from "./vendor/playwright/selectorUtils.ts";
import { sortInDOMOrder } from "./vendor/playwright/sortInDOMOrder.ts";
import { normalizeWhiteSpace } from "./vendor/playwright/stringUtils.ts";

type QueryRoot = Document | Element | ShadowRoot;

/** The isolated world's global, with its DOM constructors. */
export type PageWindow = Window & typeof globalThis;

/** Playwright's `_queryCSS` order: light matches first, then each open shadow root, recursively. */
const queryDeep = (root: QueryRoot, selector: string, out: Array<Element>) => {
  for (const element of root.querySelectorAll(selector)) out.push(element);
  if ("shadowRoot" in root && root.shadowRoot) queryDeep(root.shadowRoot, selector, out);
  for (const element of root.querySelectorAll("*")) {
    if (element.shadowRoot) queryDeep(element.shadowRoot, selector, out);
  }
};

const elementsUnder = (root: QueryRoot): Array<Element> => {
  const out: Array<Element> = [];
  const light: Array<Element> = [];
  for (const element of root.querySelectorAll("*")) {
    out.push(element);
    light.push(element);
  }
  if ("shadowRoot" in root && root.shadowRoot) out.push(...elementsUnder(root.shadowRoot));
  for (const element of light) {
    if (element.shadowRoot) out.push(...elementsUnder(element.shadowRoot));
  }
  return out;
};

/** Playwright's `retarget(node, "follow-label")`, used for state reads as its actions do. */
export const followLabel = (element: Element): Element => {
  let target = element;
  if (!target.matches("input, textarea, select") && !(target as HTMLElement).isContentEditable) {
    target = target.closest("button, [role=button], [role=checkbox], [role=radio]") ?? target;
  }
  if (
    !target.matches(
      "a, input, textarea, button, select, option, optgroup, [role=link], [role=button], [role=checkbox], [role=radio]",
    ) &&
    !(target as HTMLElement).isContentEditable
  ) {
    const label = target.closest("label");
    if (label?.control) target = label.control;
  }
  return target;
};

export const isEditable = (element: Element): boolean => {
  const target = followLabel(element);
  return !getAriaDisabled(target) && getReadonly(target) === false;
};

export const isDisabled = (element: Element): boolean => getAriaDisabled(followLabel(element));

const valueOf = (element: Element): string | undefined => {
  const target = followLabel(element);
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
    return target.value;
  return undefined;
};

export interface DomView extends NodeView<Element> {
  readonly toUiNode: (element: Element, handle: string | undefined) => UiNode;
}

/**
 * Runs `f` over a DOM view of `document`. The view's caches (styles, roles, names, text) live
 * only for this synchronous pass, as Playwright's `begin/endAriaCaches` do.
 */
export const withDomView = <A>(document: Document, f: (view: DomView) => A): A => {
  const textCache = new Map<Element | ShadowRoot, ElementText>();
  const textOf = (node: Element | ShadowRoot) => elementText(textCache, node);
  const view: DomView = {
    elements: (scope) => elementsUnder(scope ?? document),
    contains: (ancestor, node) => ancestor.contains(node),
    sortInDocumentOrder: (nodes) => sortInDOMOrder(nodes),
    role: (node) => getAriaRole(node) ?? "",
    hiddenForAria: (node) => isElementHiddenForAria(node),
    accessibleName: (node, includeHidden) => getElementAccessibleNameText(node, includeHidden),
    checked: (node) => getAriaChecked(node),
    pressed: (node) => getAriaPressed(node),
    selected: (node) => getAriaSelected(node),
    expanded: (node) => getAriaExpanded(node),
    level: (node) => getAriaLevel(node),
    disabled: (node) => getAriaDisabled(node),
    text: (node) => textOf(node),
    skipForText: (node) => Boolean(shouldSkipForTextMatching(node)),
    textChildren: function* (node) {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1) yield textOf(child as Element);
      }
      if (node.shadowRoot) yield textOf(node.shadowRoot);
    },
    labels: (node) => getElementLabels(textCache, node),
    attribute: (node, name) => node.getAttribute(name),
    css: (scope, selector) => {
      const out: Array<Element> = [];
      queryDeep(scope ?? document, selector, out);
      return out;
    },
    visible: (node) => isElementVisible(node),
    toUiNode: (element, handle) => {
      const role = getAriaRole(element) ?? "";
      const target = followLabel(element);
      const disabled = getAriaDisabled(target);
      const rect = element.getBoundingClientRect();
      const value = valueOf(element);
      const checked =
        (kAriaCheckedRoles as ReadonlyArray<string>).includes(role) ||
        target instanceof HTMLInputElement
          ? checkedOf(target, role)
          : undefined;
      const node: UiNode = {
        ...(handle === undefined ? {} : { h: handle }),
        role: role as UiNode["role"],
        name: capNodeText(
          normalizeWhiteSpace(getElementAccessibleNameText(element, false)),
          MAX_NODE_TEXT,
        ),
        text: capNodeText(textOf(element).normalized, MAX_NODE_TEXT),
        ...(value === undefined ? {} : { value: capNodeText(value, MAX_NODE_TEXT) }),
        ...(checked === undefined ? {} : { checked }),
        ...((kAriaSelectedRoles as ReadonlyArray<string>).includes(role)
          ? { selected: getAriaSelected(element) }
          : {}),
        ...stateOf(kAriaExpandedRoles, role, () => getAriaExpanded(element), "expanded"),
        ...((kAriaPressedRoles as ReadonlyArray<string>).includes(role)
          ? { pressed: getAriaPressed(element) }
          : {}),
        ...((kAriaLevelRoles as ReadonlyArray<string>).includes(role)
          ? { level: getAriaLevel(element) }
          : {}),
        disabled,
        visible: isElementVisible(element),
        editable: !disabled && getReadonly(target) === false,
        box: [
          Math.round(rect.x),
          Math.round(rect.y),
          Math.round(rect.width),
          Math.round(rect.height),
        ],
      };
      return node;
    },
  };
  beginAriaCaches();
  try {
    return f(view);
  } finally {
    endAriaCaches();
  }
};

const checkedOf = (target: Element, role: string): boolean | "mixed" | undefined => {
  if ((kAriaCheckedRoles as ReadonlyArray<string>).includes(role)) return getAriaChecked(target);
  if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio"))
    return target.indeterminate ? "mixed" : target.checked;
  return undefined;
};

const stateOf = <K extends string, V>(
  roles: ReadonlyArray<string>,
  role: string,
  read: () => V | undefined,
  key: K,
): Partial<Record<K, V>> => {
  if (!roles.includes(role)) return {};
  const value = read();
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>);
};

/** The element's description for a `COVERED` refusal: `tag#id.class [label]`. */
export const describeElement = (element: Element): string => {
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${element.id}` : "";
  const classes = [...element.classList]
    .slice(0, 3)
    .map((name) => `.${name}`)
    .join("");
  const label = normalizeWhiteSpace(
    element.getAttribute("aria-label") ?? (element.textContent ?? "").slice(0, 200),
  ).slice(0, 40);
  return `${tag}${id}${classes}${label ? ` [${label}]` : ""}`;
};
