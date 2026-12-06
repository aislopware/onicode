import type { UiNode } from "../expression.ts";
import { capNodeText, MAX_NODE_TEXT, type NodeView } from "../match.ts";
import { queryCss } from "./css.ts";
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

const HTML_NS = "http://www.w3.org/1999/xhtml";

// A same-origin frame's elements come from the frame's realm, where `instanceof` misses them.
export const isHtml = <K extends keyof HTMLElementTagNameMap>(
  element: Element,
  tag: K,
): element is HTMLElementTagNameMap[K] =>
  element.localName === tag && element.namespaceURI === HTML_NS;

export const isHtmlElement = (element: Element): element is HTMLElement =>
  element.namespaceURI === HTML_NS;

const isFrame = (element: Element): element is HTMLIFrameElement | HTMLFrameElement =>
  element.nodeName === "IFRAME" || element.nodeName === "FRAME";

/** The frame element showing `document`, below `top`; `null` for `top` and any document above. */
export const frameOf = (document: Document, top: Document): Element | null =>
  document === top ? null : (document.defaultView?.frameElement ?? null);

/** Where a frame's content (its viewport's origin) sits in its own document's viewport. */
export const contentOrigin = (frame: Element): readonly [number, number] => {
  const rect = frame.getBoundingClientRect();
  const style = frame.ownerDocument.defaultView?.getComputedStyle(frame);
  return [
    rect.left + frame.clientLeft + (Number.parseFloat(style?.paddingLeft ?? "") || 0),
    rect.top + frame.clientTop + (Number.parseFloat(style?.paddingTop ?? "") || 0),
  ];
};

/** How far `element`'s document's viewport sits from the top document's, through its frames. */
export const frameOffset = (element: Element, top: Document): readonly [number, number] => {
  let x = 0;
  let y = 0;
  for (let frame = frameOf(element.ownerDocument, top); frame !== null;) {
    const [fx, fy] = contentOrigin(frame);
    x += fx;
    y += fy;
    frame = frameOf(frame.ownerDocument, top);
  }
  return [x, y];
};

/** The element's box in the top document's viewport. */
export const topBox = (
  element: Element,
  top: Document,
): readonly [number, number, number, number] => {
  const rect = element.getBoundingClientRect();
  const [dx, dy] = frameOffset(element, top);
  return [rect.x + dx, rect.y + dy, rect.width, rect.height];
};

/** Playwright's `frameVisible`: every frame element above `element` is visible. */
const framesVisible = (element: Element, top: Document): boolean => {
  for (let frame = frameOf(element.ownerDocument, top); frame !== null;) {
    if (!isElementVisible(frame)) return false;
    frame = frameOf(frame.ownerDocument, top);
  }
  return true;
};

/**
 * Connected, in a document every frame above still shows: one a frame navigated away from, or
 * whose frame was removed, has no `defaultView`.
 */
export const isLive = (element: Element, top: Document): boolean => {
  if (!element.isConnected) return false;
  for (let document = element.ownerDocument; document !== top;) {
    const frame = document.defaultView?.frameElement;
    if (frame === null || frame === undefined) return false;
    document = frame.ownerDocument;
  }
  return true;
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
  if (isHtml(target, "input") || isHtml(target, "textarea") || isHtml(target, "select"))
    return target.value;
  return undefined;
};

export interface DomView extends NodeView<Element, Document> {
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
    css: (scope, selector) => queryCss(scope ?? document, selector),
    visible: (node) => isElementVisible(node),
    contentFrame: (node) => {
      if (!isFrame(node)) return { kind: "not-a-frame", tag: node.localName };
      if (node.contentWindow === null) return { kind: "detached" };
      const content = node.contentDocument;
      return content === null ? { kind: "cross-origin" } : { kind: "document", document: content };
    },
    toUiNode: (element, handle) => {
      const role = getAriaRole(element) ?? "";
      const target = followLabel(element);
      const disabled = getAriaDisabled(target);
      const [x, y, width, height] = topBox(element, document);
      const value = valueOf(element);
      const checked =
        (kAriaCheckedRoles as ReadonlyArray<string>).includes(role) || isHtml(target, "input")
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
        visible: isElementVisible(element) && framesVisible(element, document),
        editable: !disabled && getReadonly(target) === false,
        box: [Math.round(x), Math.round(y), Math.round(width), Math.round(height)],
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
  if (isHtml(target, "input") && (target.type === "checkbox" || target.type === "radio"))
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
