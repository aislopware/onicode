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
