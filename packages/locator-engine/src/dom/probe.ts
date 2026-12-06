import type { RefusalCode, TextMatch } from "../expression.ts";
import { compileRegex } from "../text.ts";
import type { PageError } from "./observe.ts";
import type { HandleRegistry } from "./registry.ts";
import type { PageWindow } from "./view.ts";
import { parentElementOrShadowHost } from "./vendor/playwright/domUtils.ts";
import { getCheckedWithoutMixed } from "./vendor/playwright/roleUtils.ts";
import {
  contentOrigin,
  describeElement,
  followLabel,
  frameOf,
  isDisabled,
  isEditable,
  isHtml,
  isHtmlElement,
  isLive,
  topBox,
} from "./view.ts";

export type ProbeAction =
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "pressSequentially"
  | "press"
  | "check"
  | "uncheck"
  | "selectOption"
  | "setInputFiles"
  | "scrollIntoView"
  | "scrollUntilVisible";

export interface ProbeRefusal {
  readonly refusal: RefusalCode;
  readonly detail?: string;
  readonly by?: string;
}

/**
 * Where to dispatch: the centre of the target's box after any scroll, in CSS pixels of the top
 * document's viewport (a target in a same-origin frame is offset by its frames).
 */
export interface ProbeOk {
  readonly ok: true;
  readonly x: number;
  readonly y: number;
  readonly box: readonly [number, number, number, number];
}

export type ProbeResult = ProbeOk | ProbeRefusal | PageError;

const MOVE_TOLERANCE_PX = 1;

type Box = readonly [number, number, number, number];

const intersects = (window: Window | null, [x, y, w, h]: Box) =>
  window !== null &&
  w > 0 &&
  h > 0 &&
  x + w > 0 &&
  y + h > 0 &&
  x < window.innerWidth &&
  y < window.innerHeight;

/** Whether the target's box shows in its own frame's viewport and in the top one. */
const inViewport = (window: PageWindow, element: Element) => {
  const rect = element.getBoundingClientRect();
  return (
    intersects(element.ownerDocument.defaultView, [rect.x, rect.y, rect.width, rect.height]) &&
    intersects(window, topBox(element, window.document))
  );
};

/** Two animation frames on a visible page; two macrotasks on a hidden one, which paints none. */
const twoFrames = (window: PageWindow): Promise<void> =>
  new Promise((resolve) => {
    if (window.document.visibilityState === "visible") {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
      return;
    }
    const channel = new window.MessageChannel();
    let ticks = 0;
    channel.port1.onmessage = () => {
      if (++ticks === 2) {
        channel.port1.close();
        resolve();
      } else channel.port2.postMessage(0);
    };
    channel.port2.postMessage(0);
  });

/** Deep `elementsFromPoint`, retargeted through open shadow roots. */
const hitAt = (document: Document, x: number, y: number): Element | undefined => {
  let root: Document | ShadowRoot = document;
  let hit: Element | undefined;
  for (;;) {
    const top: Element | undefined = root.elementsFromPoint(x, y)[0];
    if (top === undefined || top === hit) break;
    hit = top;
    if (!top.shadowRoot) break;
    root = top.shadowRoot;
  }
  return hit;
};

const isComposedDescendant = (target: Element, node: Element | undefined): boolean => {
  for (let current = node; current !== undefined; current = parentElementOrShadowHost(current)) {
    if (current === target) return true;
  }
  return false;
};

const fileInputOf = (element: Element): HTMLInputElement | undefined => {
  const target = isHtml(element, "label") && element.control ? element.control : element;
  return isHtml(target, "input") && target.type === "file" ? target : undefined;
};

/**
 * The hit test at the target's centre, `(x, y)` in its own document's viewport: the topmost
 * element there must be the target or inside it, and each frame on the way up must be the
 * topmost element at that point in its parent document. Answers the point in the top viewport.
 */
const hitTest = (
  window: PageWindow,
  element: Element,
  x: number,
  y: number,
): ProbeRefusal | { readonly x: number; readonly y: number } => {
  let target = element;
  let document = element.ownerDocument;
  for (;;) {
    const view = document.defaultView;
    if (view === null) return { refusal: "NODE_STALE" };
    if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight)
      return { refusal: "OUTSIDE_VIEWPORT" };
    const hit = hitAt(document, x, y);
    if (!isComposedDescendant(target, hit))
      return { refusal: "COVERED", ...(hit === undefined ? {} : { by: describeElement(hit) }) };
    if (document === window.document) return { x, y };
    const frame = frameOf(document, window.document);
    if (frame === null) return { refusal: "NODE_STALE" };
    const [dx, dy] = contentOrigin(frame);
    x += dx;
    y += dy;
    target = frame;
    document = frame.ownerDocument;
  }
};

const NO_DISABLED_CHECK = new Set<ProbeAction>([
  "hover",
  "setInputFiles",
  "scrollIntoView",
  "scrollUntilVisible",
]);

/**
 * §2.4 steps 1–5: resolve, scroll into view, stability, enabled/editable, hit test. A refusal
 * means nothing was dispatched. `setInputFiles` stops after step 1 and the label retarget; the
 * scroll actions after step 2.
 */
export const probe = async (
  window: PageWindow,
  registry: HandleRegistry,
  handle: string,
  action: ProbeAction,
): Promise<ProbeResult> => {
  const element = registry.resolve(handle);
  if (element === undefined) return { refusal: "NODE_STALE" };
  if (action === "setInputFiles") {
    const input = fileInputOf(element);
    if (input === undefined)
      return {
        error: {
          code: "BAD_ARGUMENT",
          detail: `${describeElement(element)} is not an <input type=file>`,
        },
      };
    return { ok: true, x: 0, y: 0, box: topBox(input, window.document) };
  }
  // Scrolling a target in a same-origin frame scrolls the frames above it too.
  if (!inViewport(window, element))
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (action === "scrollIntoView" || action === "scrollUntilVisible") {
    const box = topBox(element, window.document);
    return { ok: true, x: box[0] + box[2] / 2, y: box[1] + box[3] / 2, box };
  }
  const before = topBox(element, window.document);
  await twoFrames(window);
  if (!isLive(element, window.document)) return { refusal: "NODE_STALE" };
  const after = topBox(element, window.document);
  if (before.some((value, index) => Math.abs(value - (after[index] ?? 0)) > MOVE_TOLERANCE_PX))
    return { refusal: "MOVING" };
  if (!NO_DISABLED_CHECK.has(action) && isDisabled(element)) return { refusal: "DISABLED" };
  if ((action === "fill" || action === "pressSequentially") && !isEditable(element))
    return { refusal: "NOT_EDITABLE" };
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0)
    return { refusal: "OUTSIDE_VIEWPORT", detail: "the target has an empty box" };
  const hit = hitTest(window, element, rect.x + rect.width / 2, rect.y + rect.height / 2);
  if ("refusal" in hit) return hit;
  return { ok: true, x: hit.x, y: hit.y, box: after };
};

export type ReadWhat = "textContent" | "innerText" | "inputValue" | "boundingBox" | "checked";

export type ReadResult = { readonly value: unknown } | ProbeRefusal | PageError;

export const read = (
  window: PageWindow,
  registry: HandleRegistry,
  handle: string,
  what: ReadWhat,
): ReadResult => {
  const element = registry.resolve(handle);
  if (element === undefined) return { refusal: "NODE_STALE" };
  switch (what) {
    case "textContent":
      return { value: element.textContent ?? "" };
    case "innerText":
      return {
        value: isHtmlElement(element) ? element.innerText : (element.textContent ?? ""),
      };
    case "inputValue": {
      const target = followLabel(element);
      if (isHtml(target, "input") || isHtml(target, "textarea") || isHtml(target, "select"))
        return { value: target.value };
      return {
        error: {
          code: "BAD_ARGUMENT",
          detail: `${describeElement(element)} is not an <input>, <textarea> or <select>`,
        },
      };
    }
    case "boundingBox": {
      const [x, y, width, height] = topBox(element, window.document);
      return { value: { x, y, width, height } };
    }
    case "checked": {
      const checked = getCheckedWithoutMixed(followLabel(element));
      if (checked === "error")
        return {
          error: {
            code: "BAD_ARGUMENT",
            detail: `${describeElement(element)} is not a checkbox or radio button`,
          },
        };
      return { value: checked };
    }
  }
};

const optionMatches = (option: HTMLOptionElement, match: TextMatch): boolean => {
  if ("s" in match) return option.value === match.s || option.label === match.s;
  const re = compileRegex(match);
  re.lastIndex = 0;
  if (re.test(option.value)) return true;
  re.lastIndex = 0;
  return re.test(option.label);
};

/**
 * Sets `selected` on the matching options and dispatches `input` then `change`, as Playwright's
 * `selectOptions` does. Returns the selected values.
 */
export const selectOption = (
  registry: HandleRegistry,
  handle: string,
  values: ReadonlyArray<TextMatch>,
): ReadResult => {
  const element = registry.resolve(handle);
  if (element === undefined) return { refusal: "NODE_STALE" };
  const select = followLabel(element);
  if (!isHtml(select, "select"))
    return {
      error: { code: "BAD_ARGUMENT", detail: `${describeElement(element)} is not a <select>` },
    };
  if (!select.multiple && values.length > 1)
    return { error: { code: "BAD_ARGUMENT", detail: "the <select> takes one option" } };
  const options = [...select.options];
  const chosen = new Set<HTMLOptionElement>();
  for (const value of values) {
    const option = options.find(
      (candidate) => !chosen.has(candidate) && optionMatches(candidate, value),
    );
    if (option === undefined)
      return {
        error: {
          code: "BAD_ARGUMENT",
          detail: `no <option> matches ${"s" in value ? JSON.stringify(value.s) : `/${value.re}/${value.flags}`}`,
        },
      };
    if (option.disabled)
      return { refusal: "DISABLED", detail: "the matching <option> is disabled" };
    chosen.add(option);
  }
  if (select.multiple) {
    for (const option of options) option.selected = chosen.has(option);
  } else {
    const option = [...chosen][0];
    if (option === undefined) select.selectedIndex = -1;
    else option.selected = true;
  }
  // The select's own realm: a same-origin frame's listeners see events of their own realm.
  const EventC = (select.ownerDocument.defaultView ?? globalThis).Event;
  select.dispatchEvent(new EventC("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new EventC("change", { bubbles: true }));
  return { value: options.filter((option) => option.selected).map((option) => option.value) };
};

/** The element obu passes to CDP (`DOM.focus`, `DOM.setFileInputFiles`) as a remote object. */
export const targetElement = (
  registry: HandleRegistry,
  handle: string,
  purpose: "focus" | "files",
): Element | null => {
  const element = registry.resolve(handle);
  if (element === undefined) return null;
  return purpose === "files" ? (fileInputOf(element) ?? null) : element;
};
