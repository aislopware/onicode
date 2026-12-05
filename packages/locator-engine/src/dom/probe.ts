import type { RefusalCode, TextMatch } from "../expression.ts";
import { compileRegex } from "../text.ts";
import type { PageError } from "./observe.ts";
import type { HandleRegistry } from "./registry.ts";
import type { PageWindow } from "./view.ts";
import { parentElementOrShadowHost } from "./vendor/playwright/domUtils.ts";
import { getCheckedWithoutMixed } from "./vendor/playwright/roleUtils.ts";
import { describeElement, followLabel, isDisabled, isEditable } from "./view.ts";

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

/** Where to dispatch: the centre of the target's box after any scroll, in CSS pixels. */
export interface ProbeOk {
  readonly ok: true;
  readonly x: number;
  readonly y: number;
  readonly box: readonly [number, number, number, number];
}

export type ProbeResult = ProbeOk | ProbeRefusal | PageError;

const MOVE_TOLERANCE_PX = 1;

const boxOf = (element: Element): readonly [number, number, number, number] => {
  const rect = element.getBoundingClientRect();
  return [rect.x, rect.y, rect.width, rect.height];
};

const inViewport = (window: PageWindow, box: readonly [number, number, number, number]) => {
  const [x, y, w, h] = box;
  return (
    w > 0 && h > 0 && x + w > 0 && y + h > 0 && x < window.innerWidth && y < window.innerHeight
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
  const target = element instanceof HTMLLabelElement && element.control ? element.control : element;
  return target instanceof HTMLInputElement && target.type === "file" ? target : undefined;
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
    return { ok: true, x: 0, y: 0, box: boxOf(input) };
  }
  if (!inViewport(window, boxOf(element)))
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (action === "scrollIntoView" || action === "scrollUntilVisible") {
    const box = boxOf(element);
    return { ok: true, x: box[0] + box[2] / 2, y: box[1] + box[3] / 2, box };
  }
  const before = boxOf(element);
  await twoFrames(window);
  if (!element.isConnected) return { refusal: "NODE_STALE" };
  const after = boxOf(element);
  if (before.some((value, index) => Math.abs(value - (after[index] ?? 0)) > MOVE_TOLERANCE_PX))
    return { refusal: "MOVING" };
  if (!NO_DISABLED_CHECK.has(action) && isDisabled(element)) return { refusal: "DISABLED" };
  if ((action === "fill" || action === "pressSequentially") && !isEditable(element))
    return { refusal: "NOT_EDITABLE" };
  const [x, y, w, h] = after;
  if (w <= 0 || h <= 0)
    return { refusal: "OUTSIDE_VIEWPORT", detail: "the target has an empty box" };
  const cx = x + w / 2;
  const cy = y + h / 2;
  if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight)
    return { refusal: "OUTSIDE_VIEWPORT" };
  const hit = hitAt(window.document, cx, cy);
  if (!isComposedDescendant(element, hit))
    return { refusal: "COVERED", ...(hit === undefined ? {} : { by: describeElement(hit) }) };
  return { ok: true, x: cx, y: cy, box: after };
};

export type ReadWhat = "textContent" | "innerText" | "inputValue" | "boundingBox" | "checked";

export type ReadResult = { readonly value: unknown } | ProbeRefusal | PageError;

export const read = (registry: HandleRegistry, handle: string, what: ReadWhat): ReadResult => {
  const element = registry.resolve(handle);
  if (element === undefined) return { refusal: "NODE_STALE" };
  switch (what) {
    case "textContent":
      return { value: element.textContent ?? "" };
    case "innerText":
      return {
        value: element instanceof HTMLElement ? element.innerText : (element.textContent ?? ""),
      };
    case "inputValue": {
      const target = followLabel(element);
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      )
        return { value: target.value };
      return {
        error: {
          code: "BAD_ARGUMENT",
          detail: `${describeElement(element)} is not an <input>, <textarea> or <select>`,
        },
      };
    }
    case "boundingBox": {
      const rect = element.getBoundingClientRect();
      return { value: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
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
  window: PageWindow,
  registry: HandleRegistry,
  handle: string,
  values: ReadonlyArray<TextMatch>,
): ReadResult => {
  const element = registry.resolve(handle);
  if (element === undefined) return { refusal: "NODE_STALE" };
  const select = followLabel(element);
  if (!(select instanceof HTMLSelectElement))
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
  select.dispatchEvent(new window.Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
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
