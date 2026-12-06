import * as Schema from "effect/Schema";

import type { AriaRole } from "./dom/vendor/playwright/ariaRole.ts";
import type { TextMatch as TextMatchType } from "./text.ts";

export type { AriaRole };

const ARIA_ROLES = [
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "mark",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
] as const satisfies ReadonlyArray<AriaRole>;

// Fails to compile when the list and the vendored `AriaRole` union drift apart.
const _everyAriaRoleListed: Record<AriaRole, true> = Object.fromEntries(
  ARIA_ROLES.map((role) => [role, true]),
) as Record<(typeof ARIA_ROLES)[number], true>;
void _everyAriaRoleListed;

export const AriaRoleSchema = Schema.Literals(ARIA_ROLES);

export const Surface = Schema.Literals(["browser", "device", "desktop"]);
export type Surface = typeof Surface.Type;

export const TextMatch: Schema.Codec<TextMatchType> = Schema.Union([
  Schema.Struct({ s: Schema.String }),
  Schema.Struct({ re: Schema.String, flags: Schema.String }),
]);
export type TextMatch = TextMatchType;

const TEXT_STEP_KINDS = ["text", "label", "placeholder", "altText", "title", "testId"] as const;
export type TextStepKind = (typeof TEXT_STEP_KINDS)[number];

export type Step<Expr> =
  | {
      readonly k: "role";
      readonly role: AriaRole;
      readonly name?: TextMatch;
      readonly exact?: boolean;
      readonly checked?: boolean;
      readonly disabled?: boolean;
      readonly expanded?: boolean;
      readonly selected?: boolean;
      readonly pressed?: boolean;
      readonly level?: number;
      readonly includeHidden?: boolean;
    }
  | { readonly k: TextStepKind; readonly m: TextMatch; readonly exact?: boolean }
  | { readonly k: "css"; readonly selector: string }
  | {
      readonly k: "filter";
      readonly hasText?: TextMatch;
      readonly hasNotText?: TextMatch;
      readonly has?: Expr;
      readonly hasNot?: Expr;
      readonly visible?: boolean;
    }
  | { readonly k: "nth"; readonly n: number }
  | { readonly k: "or" | "and"; readonly other: Expr }
  /** `contentFrame()`: the steps after it search the content document of the frame matched so far. */
  | { readonly k: "frame" };

/** The steps of an expression, whatever its root: what the matcher evaluates. */
export interface StepsExpr {
  readonly steps: ReadonlyArray<Step<StepsExpr>>;
}

const makeStep = <Expr>(expr: Schema.Codec<Expr>): Schema.Codec<Step<Expr>> =>
  Schema.Union([
    Schema.Struct({
      k: Schema.Literal("role"),
      role: AriaRoleSchema,
      name: Schema.optionalKey(TextMatch),
      exact: Schema.optionalKey(Schema.Boolean),
      checked: Schema.optionalKey(Schema.Boolean),
      disabled: Schema.optionalKey(Schema.Boolean),
      expanded: Schema.optionalKey(Schema.Boolean),
      selected: Schema.optionalKey(Schema.Boolean),
      pressed: Schema.optionalKey(Schema.Boolean),
      level: Schema.optionalKey(Schema.Int),
      includeHidden: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({
      k: Schema.Literals(TEXT_STEP_KINDS),
      m: TextMatch,
      exact: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ k: Schema.Literal("css"), selector: Schema.String }),
    Schema.Struct({
      k: Schema.Literal("filter"),
      hasText: Schema.optionalKey(TextMatch),
      hasNotText: Schema.optionalKey(TextMatch),
      has: Schema.optionalKey(expr),
      hasNot: Schema.optionalKey(expr),
      visible: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ k: Schema.Literal("nth"), n: Schema.Int }),
    Schema.Struct({ k: Schema.Literals(["or", "and"]), other: expr }),
    Schema.Struct({ k: Schema.Literal("frame") }),
  ]);

/** What a script sends; built synchronously by the prelude, resolved lazily at the first op. */
export type ScriptRootRef =
  | { readonly kind: "page"; readonly pin: number; readonly tab?: string }
  | {
      readonly kind: "screen";
      readonly pin: number;
      readonly hostId?: string;
      readonly deviceId?: string;
    }
  | {
      readonly kind: "app";
      readonly app: string;
      readonly window?: TextMatch;
      readonly modal?: true;
      readonly menuBar?: true;
    };

export const ScriptRootRef: Schema.Codec<ScriptRootRef> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("page"),
    pin: Schema.Int,
    tab: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("screen"),
    pin: Schema.Int,
    hostId: Schema.optionalKey(Schema.String),
    deviceId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("app"),
    app: Schema.String,
    window: Schema.optionalKey(TextMatch),
    modal: Schema.optionalKey(Schema.Literal(true)),
    menuBar: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

/** What the engine and the lanes see (canon 17: it carries `threadId`). */
export type RootRef =
  | { readonly kind: "page"; readonly threadId: string; readonly tab: string }
  | {
      readonly kind: "screen";
      readonly threadId: string;
      readonly hostId: string;
      readonly deviceId: string;
    }
  | {
      readonly kind: "app";
      readonly threadId: string;
      readonly app: string;
      readonly window?: TextMatch;
      readonly modal?: true;
      readonly menuBar?: true;
    };

export const RootRef: Schema.Codec<RootRef> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("page"), threadId: Schema.String, tab: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("screen"),
    threadId: Schema.String,
    hostId: Schema.String,
    deviceId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("app"),
    threadId: Schema.String,
    app: Schema.String,
    window: Schema.optionalKey(TextMatch),
    modal: Schema.optionalKey(Schema.Literal(true)),
    menuBar: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

export interface ScriptLocatorExpr {
  readonly surface: Surface;
  readonly root: ScriptRootRef;
  readonly steps: ReadonlyArray<Step<ScriptLocatorExpr>>;
}

/** The gate's argument schema for a locator: nested `has`/`hasNot`/`other` are script expressions too. */
export const ScriptLocatorExpr: Schema.Codec<ScriptLocatorExpr> = Schema.Struct({
  surface: Surface,
  root: ScriptRootRef,
  steps: Schema.Array(
    makeStep(Schema.suspend((): Schema.Codec<ScriptLocatorExpr> => ScriptLocatorExpr)),
  ),
});

export interface LocatorExpr {
  readonly surface: Surface;
  readonly root: RootRef;
  readonly steps: ReadonlyArray<Step<LocatorExpr>>;
}

/** What an op's `run` hands the engine, every root resolved. */
export const LocatorExpr: Schema.Codec<LocatorExpr> = Schema.Struct({
  surface: Surface,
  root: RootRef,
  steps: Schema.Array(makeStep(Schema.suspend((): Schema.Codec<LocatorExpr> => LocatorExpr))),
});

/** The expression the page or a tree view evaluates: steps only, nested roots dropped. */
export const StepsExpr: Schema.Codec<StepsExpr> = Schema.Struct({
  steps: Schema.Array(makeStep(Schema.suspend((): Schema.Codec<StepsExpr> => StepsExpr))),
});

export type Box = readonly [x: number, y: number, w: number, h: number];

export interface UiNode {
  /** Absent: display-only (desktop observations). */
  readonly h?: string;
  readonly role: AriaRole | "";
  readonly name: string;
  readonly text: string;
  readonly value?: string;
  readonly checked?: boolean | "mixed";
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly pressed?: boolean | "mixed";
  readonly level?: number;
  readonly disabled: boolean;
  readonly visible: boolean;
  readonly editable: boolean;
  readonly box?: Box;
}

const BoxSchema = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]);
const Mixed = Schema.Union([Schema.Boolean, Schema.Literal("mixed")]);

export const UiNode: Schema.Codec<UiNode> = Schema.Struct({
  h: Schema.optionalKey(Schema.String),
  role: Schema.Union([AriaRoleSchema, Schema.Literal("")]),
  name: Schema.String,
  text: Schema.String,
  value: Schema.optionalKey(Schema.String),
  checked: Schema.optionalKey(Mixed),
  selected: Schema.optionalKey(Schema.Boolean),
  expanded: Schema.optionalKey(Schema.Boolean),
  pressed: Schema.optionalKey(Mixed),
  level: Schema.optionalKey(Schema.Number),
  disabled: Schema.Boolean,
  visible: Schema.Boolean,
  editable: Schema.Boolean,
  box: Schema.optionalKey(BoxSchema),
});

export interface NearestNode {
  readonly role: string;
  readonly name: string;
}

/** A `contentFrame()` step that resolved to several frames: strict uses refuse it. */
export interface AmbiguousFrame {
  /** The frame step's index in the expression. */
  readonly step: number;
  readonly total: number;
}

export type Observation =
  | {
      readonly rev: string;
      readonly total: number;
      readonly nodes: ReadonlyArray<UiNode>;
      readonly nearest?: ReadonlyArray<NearestNode>;
      /** The driver saw only part of the tree. */
      readonly truncated?: true;
      /** The driver's tree is not trustworthy, with its code. */
      readonly degraded?: string;
      /** Matches are from the first frame; a locator for one element refuses this. */
      readonly ambiguousFrame?: AmbiguousFrame;
      /** A `contentFrame()` step reached a cross-origin frame, which no locator enters. */
      readonly crossOriginFrame?: true;
    }
  | { readonly rev: string; readonly unchanged: true };

export const Observation: Schema.Codec<Observation> = Schema.Union([
  Schema.Struct({ rev: Schema.String, unchanged: Schema.Literal(true) }),
  Schema.Struct({
    rev: Schema.String,
    total: Schema.Number,
    nodes: Schema.Array(UiNode),
    nearest: Schema.optionalKey(
      Schema.Array(Schema.Struct({ role: Schema.String, name: Schema.String })),
    ),
    truncated: Schema.optionalKey(Schema.Literal(true)),
    degraded: Schema.optionalKey(Schema.String),
    ambiguousFrame: Schema.optionalKey(Schema.Struct({ step: Schema.Int, total: Schema.Int })),
    crossOriginFrame: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

export type FullObservation = Exclude<Observation, { readonly unchanged: true }>;

export const isUnchanged = (
  observation: Observation,
): observation is Extract<Observation, { readonly unchanged: true }> => "unchanged" in observation;

const REFUSAL_CODES = [
  "NODE_STALE",
  "COVERED",
  "MOVING",
  "DISABLED",
  "NOT_EDITABLE",
  "OUTSIDE_VIEWPORT",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** A driver's refusal: nothing was dispatched, so the engine may observe and try again. */
export class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  code: Schema.Literals(REFUSAL_CODES),
  dispatched: Schema.Literal("no"),
  detail: Schema.optionalKey(Schema.String),
}) {}

/**
 * `check`/`uncheck` clicked, and the state read back did not change. The click was sent, so the
 * engine never retries it: a second click could toggle the control the wrong way.
 */
export class NotToggled extends Schema.TaggedError<NotToggled>()("NotToggled", {
  dispatched: Schema.Literals(["yes", "unknown"]),
  detail: Schema.optionalKey(Schema.String),
}) {}
