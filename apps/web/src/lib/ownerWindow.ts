import { createContext, use } from "react";

/**
 * The window that shows this part of the app. A thread pop-out is drawn by this page into another
 * window, so there the globals `window` and `document` name the wrong one for sizes, selection,
 * focus and listeners.
 */
export const OwnerWindowContext = createContext<Window | null>(null);

export const useOwnerWindow = (): Window => use(OwnerWindowContext) ?? window;

/** The document an event happened in: a thread pop-out's, or this page's. */
export function eventDocument(event: Event): Document {
  const { target } = event;
  if (target === null) return document;
  if ("ownerDocument" in target) return (target as Node).ownerDocument ?? (target as Document);
  return "document" in target ? (target as Window).document : document;
}

/** `instanceof Node` for a node of either window. */
export function isNodeOfAnyWindow(target: EventTarget | null): target is Node {
  return target !== null && "nodeType" in target && typeof target.nodeType === "number";
}

/**
 * `instanceof Element` for an element of either window. Markup parsed from HTML in a thread
 * pop-out, such as a highlighted code block, is made by the pop-out's window.
 */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

/** `instanceof HTMLElement` for an element of either window. */
export function isHtmlElementOfAnyWindow(target: EventTarget | null): target is HTMLElement {
  if (!isElementOfAnyWindow(target)) return false;
  const view = target.ownerDocument.defaultView;
  return target instanceof HTMLElement || (view !== null && target instanceof view.HTMLElement);
}

/** `instanceof HTMLInputElement` for an element of either window. */
export function isHtmlInputElementOfAnyWindow(
  target: EventTarget | null,
): target is HTMLInputElement {
  if (!isElementOfAnyWindow(target)) return false;
  const view = target.ownerDocument.defaultView;
  return (
    target instanceof HTMLInputElement || (view !== null && target instanceof view.HTMLInputElement)
  );
}

/** `instanceof HTMLTextAreaElement` for an element of either window. */
export function isHtmlTextAreaElementOfAnyWindow(
  target: EventTarget | null,
): target is HTMLTextAreaElement {
  if (!isElementOfAnyWindow(target)) return false;
  const view = target.ownerDocument.defaultView;
  return (
    target instanceof HTMLTextAreaElement ||
    (view !== null && target instanceof view.HTMLTextAreaElement)
  );
}

/** `instanceof HTMLButtonElement` for an element of either window. */
export function isHtmlButtonElementOfAnyWindow(
  target: EventTarget | null,
): target is HTMLButtonElement {
  if (!isElementOfAnyWindow(target)) return false;
  const view = target.ownerDocument.defaultView;
  return (
    target instanceof HTMLButtonElement ||
    (view !== null && target instanceof view.HTMLButtonElement)
  );
}

/** `instanceof SVGPathElement` for an element of either window. */
export function isSvgPathElementOfAnyWindow(target: EventTarget | null): target is SVGPathElement {
  if (!isElementOfAnyWindow(target)) return false;
  const view = target.ownerDocument.defaultView;
  return (
    target instanceof SVGPathElement || (view !== null && target instanceof view.SVGPathElement)
  );
}
