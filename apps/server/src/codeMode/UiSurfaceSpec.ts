import type { OpMeta } from "./CodeModeRegistry.ts";
import { BROWSER_SURFACE } from "./ui/browserSurface.ts";
import { DESKTOP_SURFACE } from "./ui/desktopSurface.ts";
import { DEVICE_SURFACE } from "./ui/deviceSurface.ts";

export interface UiHandleMethod {
  readonly name: string;
  /** `local`: answered by the prelude itself, no gate call (`page.lastDialog()`). */
  readonly kind: "builder" | "action" | "read" | "expect" | "local";
  /** The gate op the method emits; a builder or a local method emits none. */
  readonly op?: string;
  /**
   * A builder's handle class (default: its own). For an op, the handle class its result becomes,
   * or `X[]` for a list of them; absent when the result is plain data.
   */
  readonly returns?: string;
  /** Read as a property (`page.keyboard`, `expect(l).not`), never called. Builders only. */
  readonly getter?: true;
}

export interface UiHandleClass {
  readonly name: string;
  readonly methods: ReadonlyArray<UiHandleMethod>;
  /** The handle class `expect(handle)` returns, for a handle `expect` takes. */
  readonly expect?: string;
}

/**
 * One declarative entry per UI surface, a module constant in `<surface>Surface.ts`, which imports
 * no service. `handles` generates the prelude classes and the analyser's handle rules; `ops` is the
 * surface's static catalogue part; its runs come from `<surface>Runs.ts`.
 */
export interface UiSurfaceSpec {
  readonly surface: "browser" | "device" | "desktop";
  /** The global the prelude installs; also every op's prefix. */
  readonly root: "browser" | "device" | "computer";
  /** The handle class whose one instance, built from `{}`, is the `root` global. */
  readonly rootClass: string;
  readonly ops: ReadonlyArray<OpMeta>;
  readonly handles: ReadonlyArray<UiHandleClass>;
  /**
   * Hand-written prelude code appended after the generated classes. It must define
   * `const <root>$ = { build(state, key, args), call(op, key, state, args) }`: `build` returns
   * the state of the handle a builder makes, `call` sends an op and shapes its result. `key` is
   * `"<Class>.<method>"`, or `"expect"` for the state `expect(handle)` starts from.
   */
  readonly prelude: string;
  readonly typings: string;
}

/** 3.2–3.4 each append one entry. */
export const UI_SURFACES: ReadonlyArray<UiSurfaceSpec> = [
  BROWSER_SURFACE,
  DEVICE_SURFACE,
  DESKTOP_SURFACE,
];

/**
 * Shared by every surface, emitted once before their classes: the readers of each handle class's
 * `#private` state (`uiState(h)` fails the brand check on anything else) and the `expect` global.
 * `expect.poll(fn)` re-runs `fn` on guest timers, pacing 100, 250, 500, 1000 ms, then every second.
 */
export const UI_SHARED_PRELUDE = `
const uiReaders = new MapC();
const uiExpects = new MapC();
const uiState = (h) => {
  const read = h !== null && typeof h === "object" ? uiReaders.get(h.constructor) : undefined;
  if (read === undefined) throw new TypeErrorC("Expected a locator, page or screen handle.");
  return read(h);
};
let uiPinSeq = 0;
const uiPin = () => ++uiPinSeq;
const uiIsHandle = (h) => h !== null && typeof h === "object" && uiReaders.has(h.constructor);
const POLL_INTERVALS = freeze([100, 250, 500, 1000]);
const pollSleep = (ms) => new PromiseC((resolve) => addTimer(resolve, ms, [], false));
const pollShow = (v) => { try { const s = stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); } };
const pollEqual = (a, b) => {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && pollEqual(a[k], b[k]));
};
const POLL_MATCHERS = freeze({
  toBe: (v, e) => Object.is(v, e),
  toEqual: (v, e) => pollEqual(v, e),
  toBeTruthy: (v) => !!v,
  toBeFalsy: (v) => !v,
  toBeDefined: (v) => v !== undefined,
  toBeUndefined: (v) => v === undefined,
  toBeNull: (v) => v === null,
  toBeGreaterThan: (v, e) => v > e,
  toBeGreaterThanOrEqual: (v, e) => v >= e,
  toBeLessThan: (v, e) => v < e,
  toBeLessThanOrEqual: (v, e) => v <= e,
  toContain: (v, e) => (typeof v === "string" ? v.includes(String(e)) : Array.isArray(v) && v.some((x) => Object.is(x, e))),
  toHaveLength: (v, e) => v !== null && v !== undefined && v.length === e,
  toMatch: (v, e) => typeof v === "string" && (typeof e === "string" ? v.includes(e) : (e.lastIndex = 0, e.test(v))),
});
const makePoll = (fn, options, not) => {
  if (typeof fn !== "function") throw new TypeErrorC("expect.poll takes a function.");
  const timeout = options !== null && typeof options === "object" && typeof options.timeout === "number" ? options.timeout : 5000;
  const intervals = options !== null && typeof options === "object" && Array.isArray(options.intervals) ? options.intervals : POLL_INTERVALS;
  const out = {};
  for (const name of Object.keys(POLL_MATCHERS)) {
    out[name] = async (expected) => {
      const end = dateNow() + timeout;
      let attempt = 0, last, threw;
      for (;;) {
        try { last = await fn(); threw = undefined; } catch (e) { threw = e; }
        if (threw === undefined && POLL_MATCHERS[name](last, expected) !== not) return;
        const wait = attempt < intervals.length ? intervals[attempt] : 1000;
        attempt++;
        if (dateNow() + wait > end) break;
        await pollSleep(wait);
      }
      if (threw !== undefined && threw instanceof OniError) throw threw;
      throw new OniError({ code: "conflict", reason: "ASSERTION_FAILED", tool: "expect.poll",
        message: "expect.poll(" + (not ? ").not." : ").") + name + " did not pass within " + timeout + " ms.",
        data: { expected: (not ? "not " : "") + name + (expected === undefined ? "" : " " + pollShow(expected)),
          actual: threw !== undefined ? "threw: " + String(threw && threw.message) : pollShow(last) } });
    };
  }
  if (!not) defineProperty(out, "not", { value: makePoll(fn, options, true), enumerable: false });
  return freeze(out);
};
const expectFn = (target) => {
  const make = uiIsHandle(target) ? uiExpects.get(target.constructor) : undefined;
  if (make === undefined) throw new TypeErrorC("expect() takes a locator.");
  return make(uiState(target));
};
defineProperty(expectFn, "poll", { value: (fn, options) => makePoll(fn, options, false), enumerable: true });
fixed("expect", freeze(expectFn));
`;

/** `ui.d.ts`: what every surface shares, beside each surface's own typings. */
export const UI_SHARED_TYPINGS = `/** ARIA role names; native accessibility roles are mapped onto them. */
type AriaRole =
  | "alert" | "alertdialog" | "application" | "article" | "banner" | "blockquote" | "button" | "caption" | "cell"
  | "checkbox" | "code" | "columnheader" | "combobox" | "complementary" | "contentinfo" | "definition" | "deletion"
  | "dialog" | "directory" | "document" | "emphasis" | "feed" | "figure" | "form" | "generic" | "grid" | "gridcell"
  | "group" | "heading" | "img" | "insertion" | "link" | "list" | "listbox" | "listitem" | "log" | "main" | "mark"
  | "marquee" | "math" | "meter" | "menu" | "menubar" | "menuitem" | "menuitemcheckbox" | "menuitemradio"
  | "navigation" | "none" | "note" | "option" | "paragraph" | "presentation" | "progressbar" | "radio" | "radiogroup"
  | "region" | "row" | "rowgroup" | "rowheader" | "scrollbar" | "search" | "searchbox" | "separator" | "slider"
  | "spinbutton" | "status" | "strong" | "subscript" | "superscript" | "switch" | "tab" | "table" | "tablist"
  | "tabpanel" | "term" | "textbox" | "time" | "timer" | "toolbar" | "tooltip" | "tree" | "treegrid" | "treeitem";

/**
 * Retrying assertions on a locator (default 5 s), each one call. A failure is conflict ASSERTION_FAILED with
 * \`data.expected\` and \`data.actual\`. \`.not\` passes on the first check where the opposite holds, so
 * \`.not.toHaveText(old)\` waits for the text to change.
 */
interface LocatorAssertions {
  readonly not: LocatorAssertions;
  toBeVisible(options?: { timeout?: number }): Promise<void>;
  /** Passes on no match too. */
  toBeHidden(options?: { timeout?: number }): Promise<void>;
  toBeEnabled(options?: { timeout?: number }): Promise<void>;
  toBeChecked(options?: { checked?: boolean; timeout?: number }): Promise<void>;
  /** The whole text, whitespace collapsed; a string matches exactly. */
  toHaveText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  toContainText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  toHaveValue(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Not strict. */
  toHaveCount(count: number, options?: { timeout?: number }): Promise<void>;
}

interface PollAssertions {
  readonly not: PollAssertions;
  toBe(expected: unknown): Promise<void>;
  toEqual(expected: unknown): Promise<void>;
  toBeTruthy(): Promise<void>;
  toBeFalsy(): Promise<void>;
  toBeDefined(): Promise<void>;
  toBeUndefined(): Promise<void>;
  toBeNull(): Promise<void>;
  toBeGreaterThan(expected: number): Promise<void>;
  toBeGreaterThanOrEqual(expected: number): Promise<void>;
  toBeLessThan(expected: number): Promise<void>;
  toBeLessThanOrEqual(expected: number): Promise<void>;
  toContain(expected: unknown): Promise<void>;
  toHaveLength(expected: number): Promise<void>;
  toMatch(expected: string | RegExp): Promise<void>;
}

declare const expect: {
  (locator: Locator): LocatorAssertions;
  /**
   * Re-runs \`fn\` until the matcher passes or \`timeout\` (default 5000 ms) runs out, waiting \`intervals\`
   * (default [100, 250, 500, 1000]) between runs, then 1 s. Each call inside \`fn\` is its own call.
   */
  poll<T>(fn: () => T | Promise<T>, options?: { timeout?: number; intervals?: number[] }): PollAssertions;
};
`;

/**
 * Prelude classes for a surface's handles: state in a `#private` field (so a forged receiver
 * fails the brand check), builders return a new handle from `<root>$.build`, every other method
 * goes through `<root>$.call`. The root global is the one instance of `rootClass`.
 */
export const uiSurfacePrelude = (spec: UiSurfaceSpec) => {
  const hooks = `${spec.root}$`;
  const classes = spec.handles.map((handle) => {
    const key = (method: UiHandleMethod) => JSON.stringify(`${handle.name}.${method.name}`);
    const methods = handle.methods.map((method) => {
      if (method.kind === "builder") {
        const make = `new ${method.returns ?? handle.name}(${hooks}.build(this.#state, ${key(method)}, args))`;
        return method.getter === true
          ? `  get ${method.name}() { const args = []; return ${make}; }`
          : `  ${method.name}(...args) { return ${make}; }`;
      }
      const op =
        method.kind === "local"
          ? "null"
          : JSON.stringify(method.op ?? `${spec.root}.${method.name}`);
      return `  ${method.name}(...args) { return ${hooks}.call(${op}, ${key(method)}, this.#state, args); }`;
    });
    return [
      `class ${handle.name} {`,
      "  #state;",
      "  constructor(state) { this.#state = freeze({ ...state }); }",
      "  static { uiReaders.set(this, (h) => h.#state); }",
      ...methods,
      "}",
      `freeze(${handle.name}.prototype);`,
      `freeze(${handle.name});`,
      ...(handle.expect === undefined
        ? []
        : [
            `uiExpects.set(${handle.name}, (state) => new ${handle.expect}(${hooks}.build(state, "expect", [])));`,
          ]),
    ].join("\n");
  });
  return [
    ...classes,
    spec.prelude,
    `fixed(${JSON.stringify(spec.root)}, new ${spec.rootClass}({}));`,
  ].join("\n");
};

/** One handle class's members as the analyser sees them. */
export interface UiAnalyserMember {
  /** The handle class the member leads to: a builder's result, or an op's handle result. */
  readonly returns?: string;
  /** The gate op calling it emits; absent for a builder or a local method. */
  readonly op?: string;
  readonly getter: boolean;
  /** The result is a list of `returns` handles. */
  readonly list: boolean;
}

/**
 * The analyser's view of a surface: per handle class, what each member leads to and which op it
 * emits, so a call through a handle resolves to its exact op.
 */
export const uiSurfaceAnalyserRules = (spec: UiSurfaceSpec) => ({
  root: spec.root,
  rootClass: spec.rootClass,
  /** The surface's op names: what an escaped handle's wildcard prefixes expand over. */
  ops: spec.ops.map((op) => op.op),
  classes: new Map(
    spec.handles.map((handle) => [
      handle.name,
      {
        expect: handle.expect,
        members: new Map<string, UiAnalyserMember>(
          handle.methods.map((method) => {
            const returns =
              method.kind === "builder" ? (method.returns ?? handle.name) : method.returns;
            const list = returns?.endsWith("[]") === true;
            return [
              method.name,
              {
                ...(returns === undefined
                  ? {}
                  : { returns: list ? returns.slice(0, -2) : returns }),
                ...(method.kind === "builder" || method.kind === "local"
                  ? {}
                  : { op: method.op ?? `${spec.root}.${method.name}` }),
                getter: method.getter === true,
                list,
              },
            ] as const;
          }),
        ),
      },
    ]),
  ),
});
