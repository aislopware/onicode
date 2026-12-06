import type { AriaRole, Box } from "../expression.ts";
import { makeTreeView, type TreeNode } from "../tree/view.ts";
import { LINUX_ROLES } from "./linux.ts";
import { MACOS_ROLES } from "./macos.ts";
import { WINDOWS_ROLES } from "./windows.ts";

export interface CuaFrame {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** One row of cua-driver's `get_window_state({ tree_format: "elements" })`. */
export interface CuaElement {
  readonly element_index?: number;
  readonly element_token?: string;
  readonly depth: number;
  readonly parent_index?: number;
  readonly role: string;
  readonly subrole?: string;
  /** cua's merged label: title, else description, else value, else identifier. */
  readonly label?: string;
  readonly placeholder?: string;
  readonly value?: string;
  readonly enabled?: boolean;
  readonly selected?: boolean;
  readonly is_password?: boolean;
  readonly frame?: CuaFrame;
}

/** A display-only row: no token, so nothing can act on it. */
export interface CuaObservation {
  readonly role: string;
  readonly depth: number;
  readonly label?: string;
  readonly value?: string;
  readonly parent_index?: number;
  readonly frame?: CuaFrame;
}

export interface DesktopRoleTable {
  /** Pinned by real-app recordings; `computer.*` is offered only where it is (§4.8). */
  readonly final: boolean;
  readonly windowRoles: ReadonlySet<string>;
  readonly menuBarRoles: ReadonlySet<string>;
  readonly scrollRoles: ReadonlySet<string>;
  /** `undefined` for a role the table does not list. */
  readonly roleOf: (
    raw: { readonly role: string; readonly subrole?: string },
    context: { readonly parentRole: string | undefined; readonly underWindow: boolean },
  ) => AriaRole | "" | undefined;
  /** A name the platform leaves out, such as a window button's. */
  readonly nameOf: (raw: {
    readonly role: string;
    readonly subrole?: string;
  }) => string | undefined;
}

export type DesktopPlatform = "macos" | "windows" | "linux";

export const DESKTOP_ROLE_TABLES: Readonly<Record<DesktopPlatform, DesktopRoleTable>> = {
  macos: MACOS_ROLES,
  windows: WINDOWS_ROLES,
  linux: LINUX_ROLES,
};

const TEXT_INPUT_ROLES = new Set<string>(["textbox", "searchbox", "combobox"]);
const VALUE_ROLES = new Set<string>([...TEXT_INPUT_ROLES, "slider", "spinbutton"]);
const CHECKABLE_ROLES = new Set<string>([
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio",
]);
const NAME_FROM_CONTENT = new Set<string>(["button", "tab", "link", "menuitem"]);

const intersect = (a: CuaFrame, b: CuaFrame): CuaFrame | undefined => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : undefined;
};

const contains = (outer: CuaFrame, inner: CuaFrame) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

/** A checkable's value is its state; cua emits `selected: false` on every macOS row. */
const checkedOf = (row: CuaElement | CuaObservation): boolean | undefined => {
  if (row.value === "1" || row.value === "true" || row.value === "on") return true;
  if (row.value === "0" || row.value === "false" || row.value === "off") return false;
  if ("selected" in row && row.selected !== undefined) return row.selected;
  return undefined;
};

export interface CuaWindowRead {
  readonly elements: ReadonlyArray<CuaElement>;
  readonly observations?: ReadonlyArray<CuaObservation>;
}

/**
 * One window read as a pre-order `TreeNode[]` (§4.5, §4.8): the subtree of its first depth-0 row
 * of the scope's role. Observations hang under their parent row, else the smallest row one level
 * up whose frame holds theirs. A row with no frame (a closed menu's item) is hidden.
 */
export const projectCuaWindow = (
  read: CuaWindowRead,
  options: { readonly platform: DesktopPlatform; readonly scope: "window" | "menubar" },
): ReadonlyArray<TreeNode> => {
  const table = DESKTOP_ROLE_TABLES[options.platform];
  const scopeRoles = options.scope === "window" ? table.windowRoles : table.menuBarRoles;
  type Row =
    | { readonly observed: false; readonly row: CuaElement }
    | { readonly observed: true; readonly row: CuaObservation };
  const rows: Array<Row> = read.elements.map((row) => ({ observed: false, row }));
  const parents: Array<number | undefined> = [];
  const byIndex = new Map<number, number>();
  const lastAtDepth: Array<number> = [];
  read.elements.forEach((row, position) => {
    if (row.element_index !== undefined) byIndex.set(row.element_index, position);
    const named = row.parent_index === undefined ? undefined : byIndex.get(row.parent_index);
    parents.push(named ?? (row.depth > 0 ? lastAtDepth[row.depth - 1] : undefined));
    lastAtDepth[row.depth] = position;
    lastAtDepth.length = row.depth + 1;
  });
  const root = read.elements.findIndex(
    (row, position) => parents[position] === undefined && scopeRoles.has(row.role),
  );
  if (root < 0) return [];

  const inScope = (position: number) => {
    for (let at: number | undefined = position; at !== undefined; at = parents[at])
      if (at === root) return true;
    return false;
  };
  for (const observation of read.observations ?? []) {
    let parent =
      observation.parent_index === undefined ? undefined : byIndex.get(observation.parent_index);
    const frame = observation.frame;
    if (parent === undefined && frame !== undefined) {
      let area = Number.POSITIVE_INFINITY;
      read.elements.forEach((row, position) => {
        if (row.depth !== observation.depth - 1 || row.frame === undefined) return;
        if (!contains(row.frame, frame) || row.frame.w * row.frame.h >= area) return;
        area = row.frame.w * row.frame.h;
        parent = position;
      });
    }
    const at = parent ?? root;
    if (!inScope(at)) continue;
    rows.push({ row: observation, observed: true });
    parents.push(at);
  }

  const children = new Map<number, Array<number>>();
  parents.forEach((parent, position) => {
    if (parent !== undefined) children.set(parent, [...(children.get(parent) ?? []), position]);
  });

  type Mutable<T> = { -readonly [K in keyof T]: T[K] };
  const out: Array<Mutable<TreeNode>> = [];
  // `null`: an ancestor that clips is itself out of view.
  const visit = (
    position: number,
    parentOut: number,
    clip: CuaFrame | null | undefined,
    underWindow: boolean,
  ) => {
    const entry = rows[position];
    if (entry === undefined) return;
    const { row } = entry;
    const element = entry.observed ? undefined : entry.row;
    const parentPosition = parents[position];
    const kids = children.get(position) ?? [];
    const mapped = table.roleOf(row, {
      parentRole: parentPosition === undefined ? undefined : rows[parentPosition]?.row.role,
      underWindow,
    });
    const role: AriaRole | "" = mapped ?? (kids.length > 0 ? "group" : "");
    const secure = element?.is_password === true || row.role === "AXSecureTextField";
    const editable = TEXT_INPUT_ROLES.has(role);
    const checked = CHECKABLE_ROLES.has(role) ? checkedOf(row) : undefined;
    const label = row.label === "" ? undefined : row.label;
    const frame = row.frame;
    const visibleFrame =
      frame === undefined || frame.w <= 0 || frame.h <= 0 || clip === null
        ? undefined
        : clip === undefined
          ? frame
          : intersect(frame, clip);
    const index = out.length;
    out.push({
      ...(element?.element_token === undefined ? {} : { h: element.element_token }),
      parent: parentOut,
      role,
      name: label ?? table.nameOf(row) ?? "",
      // Static text shows its value; cua's merged label prefers its description ("Edit field").
      ownText: editable
        ? ""
        : mapped === "" && row.value !== undefined && row.value !== ""
          ? row.value
          : (label ?? row.value ?? ""),
      ...(VALUE_ROLES.has(role) && !secure ? { value: row.value ?? "" } : {}),
      ...(element?.placeholder === undefined ? {} : { placeholder: element.placeholder }),
      ...(checked === undefined ? {} : { checked }),
      ...(element?.selected === true && checked === undefined ? { selected: true } : {}),
      disabled: element?.enabled === false,
      visible: visibleFrame !== undefined,
      editable,
      ...(frame === undefined ? { hidden: true } : {}),
      ...(frame === undefined ? {} : { box: [frame.x, frame.y, frame.w, frame.h] satisfies Box }),
    });
    const scrolls = table.scrollRoles.has(row.role);
    const nextClip = position === root || scrolls ? (visibleFrame ?? null) : clip;
    const isWindow = table.windowRoles.has(row.role);
    for (const kid of kids) visit(kid, index, nextClip, underWindow || isWindow);
  };
  visit(root, -1, undefined, false);

  const view = makeTreeView(out);
  return out.map((entry, index) =>
    entry.name === "" && NAME_FROM_CONTENT.has(entry.role)
      ? { ...entry, name: view.text(index).normalized }
      : entry,
  );
};

/** Joins window trees (main window, sheets, a modal) into one, each window a root. */
export const joinTrees = (trees: ReadonlyArray<ReadonlyArray<TreeNode>>): Array<TreeNode> => {
  const joined: Array<TreeNode> = [];
  for (const tree of trees) {
    const offset = joined.length;
    for (const node of tree)
      joined.push(node.parent < 0 ? node : { ...node, parent: node.parent + offset });
  }
  return joined;
};
