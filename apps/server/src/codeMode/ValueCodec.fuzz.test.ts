// Deterministic fuzz of the saved-value codec over real quickjs-wasi values.
// Invariants: a value round-trips to the same encoding in a fresh VM; a getter or proxy is refused
// without running guest code; an encode leaves the guest heap as it found it.
// @effect-diagnostics nodeBuiltinImport:off -- loads the wasm and the codec source as the worker does.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "@effect/vitest";
import { readFuzzConfig, runFuzzAsync, type FuzzRng } from "@onicode/shared/testing/fuzz";
import type * as QuickJsWasi from "quickjs-wasi";

import { type ValueCodecResult, valueCodecSource } from "./ValueCodec.ts";

const requireQuickJs = NodeModule.createRequire(import.meta.url);
const { QuickJS } = requireQuickJs("quickjs-wasi") as typeof QuickJsWasi;
const wasm = NodeFS.readFileSync(
  NodePath.join(
    NodePath.dirname(requireQuickJs.resolve("quickjs-wasi/package.json")),
    "quickjs.wasm",
  ),
);

type Handle = QuickJsWasi.JSValueHandle;
interface Codec {
  readonly encode: (handle: Handle, maxBytes: number, deadline?: number) => ValueCodecResult;
  readonly decode: (text: string) => Handle;
}
const factory = NodeVM.compileFunction(
  `${valueCodecSource}\nreturn { captureValueCodecIntrinsics, makeValueCodec };`,
)() as {
  readonly captureValueCodecIntrinsics: (vm: QuickJsWasi.QuickJS) => unknown;
  readonly makeValueCodec: (vm: QuickJsWasi.QuickJS, intrinsics: unknown) => Codec;
};

const PRELUDE = `
globalThis.hit = 0;
globalThis.mk = (pairs) => { const o = {}; for (const [k, v] of pairs) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); return o; };
globalThis.cyc = (v) => { if (v !== null && typeof v === "object" && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer) && !(v instanceof Date) && !(v instanceof RegExp)) { if (v instanceof Map) v.set("self", v); else if (v instanceof Set) v.add(v); else v.self = v; } return v; };
`;

const session = async () => {
  const vm = await QuickJS.create({ wasm });
  const codec = factory.makeValueCodec(vm, factory.captureValueCodecIntrinsics(vm));
  vm.evalCode(PRELUDE).dispose();
  return { vm, codec };
};

const KEYS = ["a", "b", "__proto__", "$t", "constructor", "0", "x y", "ü"] as const;
const NUMBERS = ["0", "-0", "1.5", "NaN", "Infinity", "-Infinity", "1e300", "-42"] as const;
const STRINGS = ["", "a", 'q"uo\\te', "line\nbreak", "😀", "\u0000"] as const;

/** A random JS expression whose value the codec should persist. */
const expression = (rng: FuzzRng, depth: number): string => {
  const leaf = () =>
    rng.pick([
      () => rng.pick(NUMBERS),
      () => JSON.stringify(rng.pick(STRINGS)),
      () => `${rng.range(-9, 9)}n`,
      () => rng.pick(["true", "false", "null", "undefined"]),
      () => `new Date(${rng.range(0, 2_000_000_000_000)})`,
      () =>
        `new RegExp(${JSON.stringify(rng.pick(["a+", "[x]", "\\\\d"]))}, ${JSON.stringify(rng.pick(["", "g", "gi", "my"]))})`,
      () => `new Uint8Array([${rng.range(0, 255)}, ${rng.range(0, 255)}])`,
      () => `new Float64Array([${rng.pick(NUMBERS)}])`,
      () => "new BigInt64Array([3n])",
      () => `new ArrayBuffer(${rng.range(0, 4)})`,
    ])();
  if (depth <= 0 || rng.bool(0.35)) return leaf();
  const children = () => Array.from({ length: rng.range(0, 3) }, () => expression(rng, depth - 1));
  const container = rng.pick([
    () => `[${children().join(", ")}]`,
    () =>
      `mk([${children()
        .map((child) => `[${JSON.stringify(rng.pick(KEYS))}, ${child}]`)
        .join(", ")}])`,
    () =>
      `new Map([${children()
        .map((child) => `[${leaf()}, ${child}]`)
        .join(", ")}])`,
    () => `new Set([${children().join(", ")}])`,
  ])();
  return rng.bool(0.2) ? `cyc(${container})` : container;
};

describe("ValueCodec", () => {
  it("round-trips random values to the same encoding, without touching the guest heap", async () => {
    const source = await session();
    const target = await session();
    await runFuzzAsync("value-codec-roundtrip", readFuzzConfig(), async (rng) => {
      const code = expression(rng, 3);
      const handle = source.vm.evalCode(`(${code})`);
      try {
        source.vm.runGC();
        const before = source.vm.getAllocatedSize();
        const encoded = source.codec.encode(handle, 1 << 20);
        source.vm.runGC();
        expect(source.vm.getAllocatedSize(), code).toBe(before);
        expect(encoded.ok, code).toBe(true);
        if (!encoded.ok) return;
        const decoded = target.codec.decode(encoded.text);
        try {
          const again = target.codec.encode(decoded, 1 << 20);
          expect(again.ok && again.text, code).toBe(encoded.text);
          expect(again.ok && again.type, code).toBe(encoded.type);
        } finally {
          decoded.dispose();
        }
      } finally {
        handle.dispose();
      }
    });
  });

  it("refuses getters, proxies, functions and symbols without running any guest code", async () => {
    const { vm, codec } = await session();
    const cases = [
      ["({ get x() { hit++; return 1; } })", "getter"],
      ["[1, { get y() { hit++; return 2; } }]", "getter"],
      [
        "new Proxy({}, { ownKeys() { hit++; return []; }, get() { hit++; }, getOwnPropertyDescriptor() { hit++; } })",
        "proxy",
      ],
      ["({ f() {} })", "function"],
      ["new Map([[1, Symbol('s')]])", "symbol"],
      [
        "(() => { const m = new Map([[1, 2]]); Map.prototype.forEach = () => { hit++; }; return m; })()",
        undefined,
      ],
    ] as const;
    for (const [code, reason] of cases) {
      const handle = vm.evalCode(code);
      const result = codec.encode(handle, 1 << 20);
      handle.dispose();
      expect(result.ok ? undefined : result.reason, code).toBe(reason);
    }
    expect(vm.evalCode("hit").toNumber()).toBe(0);
  });

  it("charges holes, primitives and repeated references against the cap", async () => {
    const { vm, codec } = await session();
    const cases = [
      ["(() => { const a = []; a.length = 2e6; return a; })()", 1 << 20],
      ["(() => { const a = []; a.length = 2 ** 32 - 1; return a; })()", 1 << 20],
      ["new Array(5000).fill(false)", 1000],
      ["new Array(5000).fill(null)", 1000],
      ["(() => { const o = { k: 1 }; return new Array(1000).fill(o); })()", 1000],
      ["'\\u0000'.repeat(400)", 1000],
    ] as const;
    for (const [code, maxBytes] of cases) {
      const handle = vm.evalCode(code);
      const result = codec.encode(handle, maxBytes);
      handle.dispose();
      expect(result.ok ? result.text.length : result.reason, code).toBe("too_large");
    }
  });

  it("stops at its deadline", async () => {
    const { vm, codec } = await session();
    const handle = vm.evalCode("Array.from({ length: 5000 }, (_, i) => ({ i }))");
    expect(codec.encode(handle, 1 << 20, -1)).toEqual({
      ok: false,
      reason: "interrupted",
    });
    expect(codec.encode(handle, 1 << 20, Number.POSITIVE_INFINITY).ok).toBe(true);
    handle.dispose();
  });

  it("names an error by its built-in class, without running the script's getters", async () => {
    const source = await session();
    const target = await session();
    const handle = source.vm.evalCode(
      "[(() => { class toString extends Error {} return new toString('a'); })(), (() => { class Odd extends TypeError { static get name() { hit++; return 'x'; } } return new Odd('b'); })()]",
    );
    const encoded = source.codec.encode(handle, 1 << 20);
    handle.dispose();
    expect(source.vm.evalCode("hit").toNumber()).toBe(0);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = target.codec.decode(encoded.text);
    target.vm.setProp(target.vm.global, "v", decoded);
    decoded.dispose();
    const facts = target.vm.evalCode(
      "JSON.stringify([v[0] instanceof Error, v[0].message, v[1] instanceof TypeError, v[1].message])",
    );
    expect(JSON.parse(facts.toString())).toEqual([true, "a", true, "b"]);
    facts.dispose();
  });

  it("restores identity, prototypes and special numbers in a fresh VM", async () => {
    const source = await session();
    const target = await session();
    const handle = source.vm.evalCode(
      "(() => { const shared = { k: 1 }; const v = mk([['__proto__', { evil: 1 }], ['$t', 'x'], ['n', -0], ['a', shared], ['b', shared], ['e', new RangeError('boom')]]); v.self = v; return v; })()",
    );
    const encoded = source.codec.encode(handle, 1 << 20);
    handle.dispose();
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = target.codec.decode(encoded.text);
    target.vm.setProp(target.vm.global, "v", decoded);
    decoded.dispose();
    const facts = target.vm.evalCode(
      "JSON.stringify([v.self === v, v.a === v.b, Object.getPrototypeOf(v) === Object.prototype, v.__proto__.evil, v.$t, Object.is(v.n, -0), v.e instanceof RangeError, v.e.message])",
    );
    expect(JSON.parse(facts.toString())).toEqual([true, true, true, 1, "x", true, true, "boom"]);
    facts.dispose();
    const tooLarge = source.vm.evalCode("'x'.repeat(5000)");
    expect(source.codec.encode(tooLarge, 1000)).toEqual({ ok: false, reason: "too_large" });
    tooLarge.dispose();
  });
});
