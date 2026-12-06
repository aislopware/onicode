// Ported from @e2e-dev/mobile 0.13.1 dist/nodes.js (Apache-2.0); see NOTICE.
import type { AriaRole, Box } from "../expression.ts";
import { makeTreeView, type TreeNode } from "../tree/view.ts";
import { ANDROID_ROLES, androidTestId } from "./android.ts";
import { IOS_ROLES, IOS_TAB_CONTAINERS } from "./ios.ts";

export interface DeviceRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DeviceSize {
  readonly width: number;
  readonly height: number;
}

/** The fields of agent-device's `RawSnapshotNode` the projection reads. */
export interface RawDeviceNode {
  readonly index?: number;
  readonly parentIndex?: number;
  readonly depth?: number;
  readonly ref?: string;
  readonly type?: string;
  readonly role?: string;
  readonly label?: string;
  readonly value?: string;
  readonly text?: string;
  readonly contentDescription?: string;
  readonly identifier?: string;
  readonly placeholder?: string;
  readonly rect?: DeviceRect;
  readonly enabled?: boolean;
  readonly selected?: boolean;
  readonly checked?: boolean;
  readonly focused?: boolean;
  readonly heading?: boolean;
  readonly roleDescription?: string;
  readonly editable?: boolean;
  readonly password?: boolean;
  readonly hintShowing?: boolean;
  readonly visibleToUser?: boolean;
  readonly bundleId?: string;
  readonly systemBar?: string;
  readonly keyboardOwned?: boolean;
  readonly inputMethodWindow?: boolean;
  readonly inheritsLabel?: boolean;
  readonly inheritsIdentifier?: boolean;
  readonly iosValueSemantics?: {
    readonly role?: string;
    readonly checked?: boolean | "mixed";
    readonly expanded?: boolean;
  };
}

/** agent-device's `SnapshotKeyboardBandFact`. */
export type KeyboardFact =
  | { readonly kind: "visible" | "derived"; readonly frame: DeviceRect }
  | { readonly kind: "visibility-only"; readonly visible: boolean }
  | { readonly kind: "tree-rejected" | "absent" | "unmeasurable" };

export interface DeviceProjectionOptions {
  /** The viewport agent-device published; otherwise read off the tree. */
  readonly viewport?: DeviceSize;
  readonly keyboard?: KeyboardFact;
  /** The driver handle for a node's ref, such as a ref pinned to its generation. */
  readonly handle?: (ref: string) => string;
}

const TEXT_INPUT_ROLES = new Set<string>(["textbox", "searchbox", "combobox"]);
const SECURE_KINDS = new Set(["secure-text-field", "securetextfield", "password-field"]);
const CHECKABLE_ROLES = new Set<string>(["switch", "checkbox"]);
const CHECKED_VALUES = new Set(["1", "on", "true", "checked", "selected"]);
const UNCHECKED_VALUES = new Set(["0", "off", "false", "unchecked"]);
const KEYBOARD_KINDS = new Set(["keyboard", "key"]);
const SCREEN_KINDS = new Set(["application", "app", "window"]);
const NAME_FROM_CONTENT = new Set<string>(["button", "tab", "link", "menuitem"]);

/**
 * The role descriptions React Native writes for roles the platform has no class or trait for: into
 * an iOS `Other`'s value, and as Android's `roleDescription`.
 */
const REACT_NATIVE_ROLES: Readonly<Record<string, AriaRole>> = {
  alert: "alert",
  checkbox: "checkbox",
  "combo box": "combobox",
  menu: "menu",
  "menu bar": "menubar",
  "menu item": "menuitem",
  "progress bar": "progressbar",
  "radio button": "radio",
  "radio group": "radiogroup",
  "scroll bar": "scrollbar",
  "spin button": "spinbutton",
  switch: "switch",
  tab: "tab",
  "tab list": "tablist",
  timer: "timer",
  "tool bar": "toolbar",
};
const REACT_NATIVE_ROLE_SET = new Set<string>(Object.values(REACT_NATIVE_ROLES));
const isReactNativeRole = (role: string | undefined): role is AriaRole =>
  role !== undefined && REACT_NATIVE_ROLE_SET.has(role);

const REACT_NATIVE_STATE_WORDS: Readonly<
  Record<string, { readonly checked?: boolean; readonly expanded?: boolean }>
> = {
  checked: { checked: true },
  unchecked: { checked: false },
  expanded: { expanded: true },
  collapsed: { expanded: false },
};
const REACT_NATIVE_LOOSE_STATE_WORDS = new Set(["mixed", "busy"]);

interface SpelledValue {
  readonly role: AriaRole;
  readonly checked?: boolean;
  readonly expanded?: boolean;
  readonly value: string | undefined;
}

/** React Native's iOS `Other` value `checkbox, unchecked[, value]`: its role, states and the rest. */
const reactNativeValue = (value: string | undefined): SpelledValue | undefined => {
  if (value === undefined) return undefined;
  const parts = value.split(", ");
  const role = REACT_NATIVE_ROLES[parts[0]?.toLowerCase() ?? ""];
  if (role === undefined) return undefined;
  const states: { checked?: boolean; expanded?: boolean } = {};
  const rest: Array<string> = [];
  let position = 1;
  for (; position < parts.length; position += 1) {
    const word = parts[position] ?? "";
    const state = REACT_NATIVE_STATE_WORDS[word.toLowerCase()];
    if (state !== undefined) {
      Object.assign(states, state);
      continue;
    }
    if (REACT_NATIVE_LOOSE_STATE_WORDS.has(word.toLowerCase())) {
      rest.push(word);
      continue;
    }
    break;
  }
  rest.push(...parts.slice(position));
  return { role, ...states, value: rest.length === 0 ? undefined : rest.join(", ") };
};

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/** `NavigationBar`, `XCUIElementTypeNavigationBar` and `android.widget.NavigationBar` alike. */
const normalizeKind = (type: string): string =>
  type
    .slice(type.lastIndexOf(".") + 1)
    .replace(/^XCUIElementType(?=[A-Z])/, "")
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll(/[\s_]+/g, "-")
    .toLowerCase();

const kindOf = (node: RawDeviceNode): string => normalizeKind(node.type ?? node.role ?? "");
const isAndroidClass = (type: string | undefined): boolean => type?.includes(".") === true;

/** Parent positions: `parentIndex` when it names an earlier node, else nesting by `depth`. */
const parentPositions = (raw: ReadonlyArray<RawDeviceNode>): Array<number | undefined> => {
  const byIndex = new Map<number, number>();
  raw.forEach((node, position) => {
    if (node.index !== undefined) byIndex.set(node.index, position);
  });
  const lastAtDepth: Array<number> = [];
  return raw.map((node, position) => {
    let parent: number | undefined;
    if (node.parentIndex !== undefined && node.parentIndex >= 0) {
      const resolved = byIndex.get(node.parentIndex);
      if (resolved !== undefined && resolved < position) parent = resolved;
    }
    if (parent === undefined && node.depth !== undefined && node.depth > 0)
      parent = lastAtDepth[node.depth - 1];
    if (node.depth !== undefined) {
      lastAtDepth[node.depth] = position;
      lastAtDepth.length = node.depth + 1;
    }
    return parent;
  });
};

const isKeyboardElement = (node: RawDeviceNode): boolean =>
  KEYBOARD_KINDS.has(kindOf(node)) || node.identifier === "SystemInputAssistantView";

const drawnKeyboardRects = (raw: ReadonlyArray<RawDeviceNode>): Array<DeviceRect> =>
  raw.flatMap((node) =>
    node.rect !== undefined &&
    node.rect.width > 0 &&
    node.rect.height > 0 &&
    node.visibleToUser !== false &&
    isKeyboardElement(node)
      ? [node.rect]
      : [],
  );

/** The band the soft keyboard covers: the producer's frame, else the keyboard elements' extent. */
const keyboardBand = (
  raw: ReadonlyArray<RawDeviceNode>,
  fact: KeyboardFact | undefined,
  viewport: DeviceSize | undefined,
): DeviceRect | undefined => {
  if (fact?.kind === "visible" || fact?.kind === "derived") return fact.frame;
  if (
    fact?.kind === "absent" ||
    fact?.kind === "tree-rejected" ||
    (fact?.kind === "visibility-only" && !fact.visible)
  )
    return undefined;
  const boards = drawnKeyboardRects(raw);
  if (boards.length === 0) return undefined;
  const left = Math.min(...boards.map((rect) => rect.x));
  const right = Math.max(...boards.map((rect) => rect.x + rect.width));
  const top = Math.min(...boards.map((rect) => rect.y));
  const bottom = Math.max(viewport?.height ?? 0, ...boards.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
};

const underKeyboard = (rect: DeviceRect | undefined, band: DeviceRect | undefined): boolean => {
  if (rect === undefined || band === undefined) return false;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return x >= band.x && x <= band.x + band.width && y >= band.y && y <= band.y + band.height;
};

/** The largest application or window node's size, else the extent of every rect. */
const viewportOf = (raw: ReadonlyArray<RawDeviceNode>): DeviceSize | undefined => {
  let screen: DeviceSize | undefined;
  for (const node of raw) {
    if (!SCREEN_KINDS.has(kindOf(node)) || node.rect === undefined) continue;
    const { width, height } = node.rect;
    if (width <= 0 || height <= 0) continue;
    if (screen === undefined || width * height > screen.width * screen.height)
      screen = { width, height };
  }
  if (screen !== undefined) return screen;
  let width = 0;
  let height = 0;
  for (const node of raw) {
    if (node.rect === undefined) continue;
    width = Math.max(width, node.rect.x + node.rect.width);
    height = Math.max(height, node.rect.y + node.rect.height);
  }
  return width > 0 && height > 0 ? { width, height } : undefined;
};

const SYSTEM_UI_PACKAGE = "com.android.systemui";
const STATUS_ICON_KINDS = new Set([
  "text-view",
  "image-view",
  "frame-layout",
  "linear-layout",
  "view",
  "view-group",
]);

/**
 * An Android status or navigation bar a producer older than agent-device's `systemBar` fact
 * reports: a `com.android.systemui` node hugging the top or bottom edge, or a narrow one built
 * only of display classes inside the edge band (status icons as top-level nodes).
 */
const isSystemBar = (
  node: RawDeviceNode,
  screen: DeviceSize | undefined,
  displayOnly: () => boolean,
): boolean => {
  if (node.bundleId !== SYSTEM_UI_PACKAGE || node.rect === undefined || screen === undefined)
    return false;
  const { y, width, height } = node.rect;
  const band = screen.height * 0.08;
  const inEdgeBand = y + height <= band || y >= screen.height - band;
  if (inEdgeBand && width < screen.width * 0.5 && displayOnly()) return true;
  if (height >= screen.height * 0.25 || width < screen.width * 0.9) return false;
  return y <= 0 || y + height >= screen.height;
};

/**
 * Projects one agent-device snapshot onto a pre-order `TreeNode[]` (§3.5). System bars are left
 * out with their children. A node whose centre the soft keyboard draws over is not visible, unless
 * it is the keyboard's own, the focused field, or has a visible child.
 */
export const projectDevice = (
  raw: ReadonlyArray<RawDeviceNode>,
  options: DeviceProjectionOptions = {},
): { readonly nodes: ReadonlyArray<TreeNode>; readonly viewport: DeviceSize | undefined } => {
  const viewport = options.viewport ?? viewportOf(raw);
  const parents = parentPositions(raw);
  const node = (position: number): RawDeviceNode => raw[position] ?? {};
  const children = new Map<number, Array<number>>();
  const roots: Array<number> = [];
  parents.forEach((parent, position) => {
    if (parent === undefined) roots.push(position);
    else children.set(parent, [...(children.get(parent) ?? []), position]);
  });
  const kidsOf = (position: number) => children.get(position) ?? [];

  // agent-device's CLI dedup drops a label or identifier equal to the nearest ancestor's.
  const inherited = (position: number, key: "label" | "identifier"): string | undefined => {
    for (let at: number | undefined = position; at !== undefined; at = parents[at]) {
      const source = node(at);
      if (source[key] !== undefined) return source[key];
      if ((key === "label" ? source.inheritsLabel : source.inheritsIdentifier) !== true)
        return undefined;
    }
    return undefined;
  };

  const describesLink = (source: RawDeviceNode) => source.roleDescription?.toLowerCase() === "link";
  // Before React Native 0.84 a `Text` with `role="link"` holds a virtual `Button` child for its
  // link span, named by the span's text: the button is the link, the text keeps its class role.
  const echoes = new Map<number, number>();
  raw.forEach((source, position) => {
    const parent = parents[position];
    if (parent === undefined || !describesLink(source) || kindOf(source) !== "button") return;
    const text = node(parent);
    const name = nonEmpty(source.contentDescription) ?? nonEmpty(source.label);
    if (name !== undefined && describesLink(text) && nonEmpty(text.label) === name)
      echoes.set(position, parent);
  });
  const echoedTexts = new Set(echoes.values());

  const band = keyboardBand(raw, options.keyboard, viewport);
  // The keyboard's window, and its dock and suggestion bar: later siblings inside the band.
  const keyboardSide = new Set<number>();
  if (band !== undefined)
    raw.forEach((source, position) => {
      if (kindOf(source) !== "keyboard") return;
      const parent = parents[position];
      for (const sibling of parent === undefined ? roots : kidsOf(parent)) {
        const rect = node(sibling).rect;
        if (sibling > position && rect !== undefined && rect.y >= band.y) keyboardSide.add(sibling);
      }
      for (let ancestor = parent; ancestor !== undefined; ancestor = parents[ancestor]) {
        if (kindOf(node(ancestor)) === "window") {
          keyboardSide.add(ancestor);
          break;
        }
      }
    });

  const containerKind = (parent: number | undefined): string | undefined => {
    let at = parent;
    while (at !== undefined && kindOf(node(at)) === "other") at = parents[at];
    return at === undefined ? undefined : kindOf(node(at));
  };

  /** The role the platform class gives; `undefined` for a kind no table lists. */
  const classRole = (
    kind: string,
    android: boolean,
    parent: number | undefined,
  ): AriaRole | "" | undefined => {
    if (kind === "") return undefined;
    if (android) return ANDROID_ROLES[kind] ?? (kind.endsWith("layout") ? "group" : undefined);
    if (kind === "button" && IOS_TAB_CONTAINERS.has(containerKind(parent) ?? "")) return "tab";
    return IOS_ROLES[kind];
  };

  /** The role an app declared beside the class: a heading flag or React Native's description. */
  const declaredRole = (source: RawDeviceNode, position: number): AriaRole | undefined => {
    if (source.heading === true) return "heading";
    if (source.roleDescription === undefined) return undefined;
    if (describesLink(source)) return echoedTexts.has(position) ? undefined : "link";
    return REACT_NATIVE_ROLES[source.roleDescription.toLowerCase()];
  };

  /** Compose Multiplatform folds an empty iOS field's placeholder into its label, over one text. */
  const foldedPlaceholder = (source: RawDeviceNode, kids: ReadonlyArray<number>) => {
    const [child] = kids;
    if (kids.length !== 1 || child === undefined || kidsOf(child).length > 0) return undefined;
    const text = node(child);
    const placeholder = nonEmpty(text.label);
    const label = source.label;
    if (kindOf(text) !== "static-text" || placeholder === undefined || label === undefined)
      return undefined;
    if (!label.endsWith(`, ${placeholder}`) || label.length === placeholder.length + 2)
      return undefined;
    return { label: label.slice(0, -(placeholder.length + 2)), placeholder, child };
  };

  const displayOnly = (position: number): boolean => {
    const source = node(position);
    if (source.editable === true || !STATUS_ICON_KINDS.has(normalizeKind(source.type ?? "")))
      return false;
    return kidsOf(position).every(displayOnly);
  };

  type Mutable<T> = { -readonly [K in keyof T]: T[K] };
  const out: Array<Mutable<TreeNode>> = [];
  const handle = options.handle ?? ((ref: string) => ref);

  /** Emits the subtree at `position`; answers whether it is concealed from the user. */
  const build = (position: number, parentOut: number, parentOnKeyboard: boolean): boolean => {
    const source = node(position);
    const kind = kindOf(source);
    const android = isAndroidClass(source.type);
    const onKeyboard =
      parentOnKeyboard ||
      keyboardSide.has(position) ||
      source.keyboardOwned === true ||
      source.inputMethodWindow === true ||
      isKeyboardElement(source);
    const spelled = android || kind !== "other" ? undefined : reactNativeValue(source.value);
    const semantics = source.iosValueSemantics;
    const kids = kidsOf(position);
    const declared =
      spelled?.role ??
      (isReactNativeRole(semantics?.role) ? semantics.role : undefined) ??
      declaredRole(source, position) ??
      classRole(kind, android, parents[position]);
    const role: AriaRole | "" =
      source.editable === true && !TEXT_INPUT_ROLES.has(declared ?? "")
        ? "textbox"
        : (declared ?? (kids.length > 0 ? "group" : ""));
    const editable = source.editable === true || TEXT_INPUT_ROLES.has(role);
    const hint =
      source.hintShowing === true ||
      (!android &&
        editable &&
        nonEmpty(source.placeholder?.trim()) !== undefined &&
        source.value?.trim() === source.placeholder?.trim());
    const value = hint ? "" : spelled === undefined ? source.value : spelled.value;
    const secure = SECURE_KINDS.has(kind) || source.password === true;
    const loweredValue = value?.trim().toLowerCase() ?? "";
    const checked =
      semantics?.checked ??
      spelled?.checked ??
      source.checked ??
      (CHECKABLE_ROLES.has(role) && CHECKED_VALUES.has(loweredValue)
        ? true
        : CHECKABLE_ROLES.has(role) && UNCHECKED_VALUES.has(loweredValue)
          ? false
          : undefined);
    const expanded = semantics?.expanded ?? spelled?.expanded;
    const blank =
      editable &&
      !secure &&
      (value === undefined || value === "") &&
      nonEmpty(source.placeholder) === undefined;
    const folded = !android && blank ? foldedPlaceholder(source, kids) : undefined;
    const label = folded?.label ?? nonEmpty(inherited(position, "label"));
    const identifier = nonEmpty(inherited(position, "identifier"));
    const placeholder = folded?.placeholder ?? nonEmpty(source.placeholder);
    const shownValue = secure ? undefined : nonEmpty(value);
    // Android's `text` is set when it differs from the label: `""` when the label is a description.
    const shown = android && source.text !== undefined ? nonEmpty(source.text) : label;
    const echoedText = echoes.get(position);
    const index = out.length;
    const entry: Mutable<TreeNode> = {
      ...(source.ref === undefined ? {} : { h: handle(source.ref.replace(/^@/, "")) }),
      parent: parentOut,
      role,
      name: nonEmpty(source.contentDescription) ?? label ?? "",
      ownText: editable ? "" : (shown ?? shownValue ?? ""),
      ...(secure
        ? {}
        : editable
          ? { value: value ?? "" }
          : shownValue === undefined || (android && shownValue === source.label)
            ? {}
            : { value: shownValue }),
      ...(placeholder === undefined ? {} : { placeholder }),
      ...(identifier === undefined
        ? {}
        : { testId: android ? androidTestId(identifier) : identifier }),
      ...(checked === undefined ? {} : { checked }),
      ...(source.selected === true ? { selected: true } : {}),
      ...(expanded === undefined ? {} : { expanded }),
      disabled:
        source.enabled === false ||
        (echoedText !== undefined && node(echoedText).enabled === false),
      visible: false,
      editable,
      ...(source.visibleToUser === false ? { hidden: true } : {}),
      ...(source.rect === undefined
        ? {}
        : {
            box: [
              source.rect.x,
              source.rect.y,
              source.rect.width,
              source.rect.height,
            ] satisfies Box,
          }),
    };
    out.push(entry);
    let everyChildConcealed = true;
    for (const kid of kids) {
      if (kid === folded?.child || node(kid).systemBar !== undefined) continue;
      if (!build(kid, index, onKeyboard)) everyChildConcealed = false;
    }
    const covered =
      !onKeyboard &&
      source.focused !== true &&
      underKeyboard(source.rect, band) &&
      everyChildConcealed;
    entry.visible =
      source.rect !== undefined &&
      source.rect.width > 0 &&
      source.rect.height > 0 &&
      source.visibleToUser !== false &&
      !covered;
    return source.visibleToUser === false || covered;
  };

  for (const root of roots) {
    const source = node(root);
    if (source.systemBar !== undefined) continue;
    if (isSystemBar(source, viewport, () => displayOnly(root))) continue;
    build(root, -1, false);
  }

  const view = makeTreeView(out);
  const nodes = out.map((entry, index) =>
    entry.name === "" && NAME_FROM_CONTENT.has(entry.role)
      ? { ...entry, name: view.text(index).normalized }
      : entry,
  );
  return { nodes, viewport };
};
