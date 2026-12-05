import type { OpMeta } from "./CodeModeRegistry.ts";

export interface UiHandleMethod {
  readonly name: string;
  readonly kind: "builder" | "action" | "read" | "expect";
  /** The gate op the method emits; a builder emits none. */
  readonly op?: string;
}

export interface UiHandleClass {
  readonly name: string;
  readonly methods: ReadonlyArray<UiHandleMethod>;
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
  readonly ops: ReadonlyArray<OpMeta>;
  readonly handles: ReadonlyArray<UiHandleClass>;
  /** Hand-written prelude code appended after the generated classes. */
  readonly prelude: string;
  readonly typings: string;
}

/** 3.2–3.4 each append one entry. */
export const UI_SURFACES: ReadonlyArray<UiSurfaceSpec> = [];

/**
 * Prelude classes for a surface's handles: state in a `#private` field (so a forged receiver
 * fails the brand check), builders return a new handle, every other method calls its gate op with
 * the handle's state and the arguments. `call` is the prelude's gate wrapper.
 */
export const uiSurfacePrelude = (spec: UiSurfaceSpec) =>
  [
    ...spec.handles.map((handle) => {
      const methods = handle.methods.map((method) =>
        method.kind === "builder"
          ? `  ${method.name}(...args) { return new ${handle.name}({ ...this.#state, steps: [...(this.#state.steps ?? []), { ${JSON.stringify(method.name)}: args }] }); }`
          : `  ${method.name}(input) { return call(${JSON.stringify(method.op ?? `${spec.root}.${method.name}`)}, { handle: this.#state, input }); }`,
      );
      return [
        `class ${handle.name} {`,
        "  #state;",
        "  constructor(state) { this.#state = freeze({ ...state }); }",
        ...methods,
        "}",
        `freeze(${handle.name}.prototype);`,
      ].join("\n");
    }),
    spec.prelude,
  ].join("\n");

/**
 * The analyser's view of a surface: the methods that build handles and the gate op each other
 * method emits, so a call through a handle resolves to its exact op.
 */
export const uiSurfaceAnalyserRules = (spec: UiSurfaceSpec) => ({
  root: spec.root,
  builders: new Set(
    spec.handles.flatMap((handle) =>
      handle.methods.filter((method) => method.kind === "builder").map((method) => method.name),
    ),
  ),
  ops: new Map(
    spec.handles.flatMap((handle) =>
      handle.methods
        .filter((method) => method.kind !== "builder")
        .map((method) => [method.name, method.op ?? `${spec.root}.${method.name}`] as const),
    ),
  ),
});
