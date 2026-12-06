import type { UiNode } from "../expression.ts";
import { capNodeText, MAX_NODE_TEXT, type NodeView } from "../match.ts";
import { queryCss } from "./css.ts";
import { isElementVisible, parentElementOrShadowHost } from "./vendor/playwright/domUtils.ts";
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

export type Box = readonly [number, number, number, number];

/**
 * How a point in a frame's viewport maps into its own document's viewport: `parent = origin +
 * point × scale`. The scale is CSS `zoom` or a scale transform on the frame element.
 */
export interface FrameMap {
  readonly x: number;
  readonly y: number;
  readonly sx: number;
  readonly sy: number;
}

const IDENTITY: FrameMap = { x: 0, y: 0, sx: 1, sy: 1 };

/** Where a frame's content (its viewport's origin) sits in its own document's viewport. */
export const contentMap = (frame: Element): FrameMap => {
  const rect = frame.getBoundingClientRect();
  const { offsetWidth, offsetHeight } = frame as HTMLElement;
  // `getBoundingClientRect` is zoomed and transformed; offset sizes, `clientLeft` and the
  // computed padding are the frame's own, unscaled CSS pixels.
  const sx = offsetWidth > 0 && rect.width > 0 ? rect.width / offsetWidth : 1;
  const sy = offsetHeight > 0 && rect.height > 0 ? rect.height / offsetHeight : 1;
  const style = frame.ownerDocument.defaultView?.getComputedStyle(frame);
  return {
    x: rect.left + (frame.clientLeft + (Number.parseFloat(style?.paddingLeft ?? "") || 0)) * sx,
    y: rect.top + (frame.clientTop + (Number.parseFloat(style?.paddingTop ?? "") || 0)) * sy,
    sx,
    sy,
  };
};

/** `inner` then `outer`: a point in `inner`'s source space, in `outer`'s target space. */
const compose = (outer: FrameMap, inner: FrameMap): FrameMap => ({
  x: outer.x + inner.x * outer.sx,
  y: outer.y + inner.y * outer.sy,
  sx: inner.sx * outer.sx,
  sy: inner.sy * outer.sy,
});

export const mapBox = (map: FrameMap, [x, y, w, h]: Box): Box => [
  map.x + x * map.sx,
  map.y + y * map.sy,
  w * map.sx,
  h * map.sy,
];

/** How `element`'s document's viewport maps into the top document's, through its frames. */
export const topMap = (element: Element, top: Document): FrameMap => {
  let map = IDENTITY;
  for (let frame = frameOf(element.ownerDocument, top); frame !== null;) {
    map = compose(contentMap(frame), map);
    frame = frameOf(frame.ownerDocument, top);
  }
  return map;
};

const rectBox = (rect: DOMRect): Box => [rect.x, rect.y, rect.width, rect.height];

/** The element's box in the top document's viewport. */
export const topBox = (element: Element, top: Document): Box =>
  mapBox(topMap(element, top), rectBox(element.getBoundingClientRect()));

export const intersect = (a: Box, b: Box): Box => {
  const x = Math.max(a[0], b[0]);
  const y = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
};

export const isEmptyBox = (box: Box) => box[2] <= 0 || box[3] <= 0;

const viewportBox = (document: Document): Box => {
  const view = document.defaultView;
  return view === null ? [0, 0, 0, 0] : [0, 0, view.innerWidth, view.innerHeight];
};

type Placement = "flow" | "absolute" | "fixed";

const placementOf = (style: CSSStyleDeclaration): Placement =>
  style.position === "fixed" ? "fixed" : style.position === "absolute" ? "absolute" : "flow";

const CONTAINS_FIXED = /\b(transform|perspective|filter)\b/;

/** Whether `style`'s element is the containing block of a descendant placed `placement`. */
const contains = (style: CSSStyleDeclaration, placement: Placement): boolean => {
  if (placement === "flow") return true;
  const forFixed =
    style.transform !== "none" ||
    style.perspective !== "none" ||
    style.filter !== "none" ||
    /\b(layout|paint|strict|content)\b/.test(style.contain) ||
    CONTAINS_FIXED.test(style.willChange);
  return forFixed || (placement === "absolute" && style.position !== "static");
};

/** The flat-tree parent: a slotted element's slot, a shadow root's host. */
const flatParent = (element: Element): Element | undefined =>
  element.assignedSlot ?? parentElementOrShadowHost(element);

/**
 * The overflow clips over `element` in its own document's viewport: each ancestor on its
 * containing-block chain whose overflow is not visible clips it to its scrollport. The root's and
 * a propagated body's overflow belong to the viewport.
 */
const ancestorClip = (element: Element, box: Box): Box => {
  const view = element.ownerDocument.defaultView;
  if (view === null) return box;
  const root = element.ownerDocument.documentElement;
  const body = element.ownerDocument.body;
  const bodyPropagates = root !== null && view.getComputedStyle(root).overflow === "visible";
  let placement = placementOf(view.getComputedStyle(element));
  let clipped = box;
  for (let node = flatParent(element); node !== undefined; node = flatParent(node)) {
    if (node === root || (node === body && bodyPropagates)) break;
    const style = view.getComputedStyle(node);
    if (!contains(style, placement)) continue;
    if (style.overflowX !== "visible" || style.overflowY !== "visible") {
      const rect = node.getBoundingClientRect();
      clipped = intersect(clipped, [
        rect.x + node.clientLeft,
        rect.y + node.clientTop,
        node.clientWidth,
        node.clientHeight,
      ]);
    }
    placement = placementOf(style);
  }
  return clipped;
};

/**
 * The part of the element that shows, in the top document's viewport: its box cut by each
 * viewport on the way up and, with `clips`, by each overflow clip on the way up.
 */
export const visibleBox = (element: Element, top: Document, clips: boolean): Box => {
  const own = element.ownerDocument;
  let box = intersect(rectBox(element.getBoundingClientRect()), viewportBox(own));
  if (clips) box = ancestorClip(element, box);
  for (let frame = frameOf(own, top); frame !== null; frame = frameOf(frame.ownerDocument, top)) {
    box = intersect(mapBox(contentMap(frame), box), viewportBox(frame.ownerDocument));
    if (clips) box = ancestorClip(frame, box);
  }
  return box;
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
