/**
 * Saved-value encoding over quickjs-wasi handles (spec §2.1): reads own data descriptors and calls
 * only intrinsics captured before any script ran, so no getter, trap or patched prototype runs.
 * Source text, like `codeModeWorker.ts`; `$t`-tagged JSON, containers seen before as `ref`.
 */
export const valueCodecSource = String.raw`
const VALUE_CODEC_INTRINSICS = "(() => { const d = Object.getOwnPropertyDescriptor, ta = Object.getPrototypeOf(Uint8Array.prototype); return { mapForEach: Map.prototype.forEach, setForEach: Set.prototype.forEach, mapSet: Map.prototype.set, setAdd: Set.prototype.add, getTime: Date.prototype.getTime, reSource: d(RegExp.prototype, 'source').get, reFlags: d(RegExp.prototype, 'flags').get, taBuffer: d(ta, 'buffer').get, taOffset: d(ta, 'byteOffset').get, taLength: d(ta, 'byteLength').get, Map, Set, Date, RegExp, errors: { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError }, errorProtos: { Error: Error.prototype, TypeError: TypeError.prototype, RangeError: RangeError.prototype, SyntaxError: SyntaxError.prototype, ReferenceError: ReferenceError.prototype, EvalError: EvalError.prototype, URIError: URIError.prototype }, typed: { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array } }; })()";
const VALUE_CODEC_ERRORS = ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError"];
const VALUE_CODEC_TYPED = ["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"];
const VALUE_CODEC_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const valueCodecBase64 = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    out += VALUE_CODEC_B64[a >> 2] + VALUE_CODEC_B64[((a & 3) << 4) | ((b === undefined ? 0 : b) >> 4)];
    out += b === undefined ? "=" : VALUE_CODEC_B64[((b & 15) << 2) | ((c === undefined ? 0 : c) >> 6)];
    out += c === undefined ? "=" : VALUE_CODEC_B64[c & 63];
  }
  return out;
};
const valueCodecUnbase64 = (text) => {
  const clean = text.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0, value = 0, index = 0;
  for (const char of clean) {
    value = (value << 6) | VALUE_CODEC_B64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 255;
    }
  }
  return out;
};

/**
 * Captures the intrinsics the walk calls; run it before any script code. A VM without eval passes
 * evaluated: VALUE_CODEC_INTRINSICS compiled elsewhere and run as bytecode.
 */
const captureValueCodecIntrinsics = (vm, evaluated) => {
  const handle = evaluated === undefined ? vm.evalCode(VALUE_CODEC_INTRINSICS, "intrinsics.js") : evaluated;
  const take = (name) => handle.getProp(name);
  const group = (key, names) => {
    const groupHandle = handle.getProp(key);
    // Null-prototype, so a saved name such as "toString" never reaches Object.prototype.
    const out = Object.create(null);
    for (const name of names) out[name] = groupHandle.getProp(name);
    groupHandle.dispose();
    return out;
  };
  const typed = group("typed", VALUE_CODEC_TYPED);
  const errors = group("errors", VALUE_CODEC_ERRORS);
  const errorProtos = group("errorProtos", VALUE_CODEC_ERRORS);
  const intrinsics = {
    mapForEach: take("mapForEach"), setForEach: take("setForEach"), mapSet: take("mapSet"), setAdd: take("setAdd"),
    getTime: take("getTime"), reSource: take("reSource"), reFlags: take("reFlags"),
    taBuffer: take("taBuffer"), taOffset: take("taOffset"), taLength: take("taLength"),
    Map: take("Map"), Set: take("Set"), Date: take("Date"), RegExp: take("RegExp"), errors, errorProtos, typed,
  };
  handle.dispose();
  return intrinsics;
};

let valueCodecCount = 0;
const makeValueCodec = (vm, intrinsics) => {
  const MAX_DEPTH = 512;
  const call = (fn, self, ...args) => vm.callFunction(fn, self, ...args);
  // One host callback per codec: quickjs-wasi keys them by name, and entries are collected before
  // they are walked, so a nested Map never re-enters it.
  let collecting;
  const collector = vm.newFunction("__oniCodecCollect" + ++valueCodecCount, (value, key) => {
    if (collecting !== undefined) collecting(value, key);
    return vm.undefined;
  });

  /** deadline: a performance.now() past which the walk gives up as "interrupted". */
  const encode = (root, maxBytes, deadline) => {
    const seen = new Map();
    let bytes = 0;
    let containers = 0;
    let steps = 0;
    const charge = (n) => {
      bytes += n;
      if (bytes > maxBytes) throw { codecFailure: "too_large" };
    };
    const fail = (reason) => {
      throw { codecFailure: reason };
    };
    // The walk calls into the VM but runs no guest code, so the VM's interrupt never stops it.
    const tick = () => {
      if (deadline !== undefined && (++steps & 255) === 0 && performance.now() > deadline) fail("interrupted");
    };
    /** The nearest built-in error class on the chain, read without running a getter or trap. */
    const errorName = (h) => {
      let current = h.getPrototypeOf();
      try {
        for (let depth = 0; depth < MAX_DEPTH && current.isObject && !current.isProxy; depth++) {
          for (const name of VALUE_CODEC_ERRORS) {
            if (current.identity === intrinsics.errorProtos[name].identity) return name;
          }
          const next = current.getPrototypeOf();
          current.dispose();
          current = next;
        }
        return "Error";
      } finally {
        current.dispose();
      }
    };
    const ownData = (h, key) => {
      const descriptor = h.getOwnPropertyDescriptor(key);
      if (descriptor === undefined) return undefined;
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        if (descriptor.get !== undefined) descriptor.get.dispose();
        if (descriptor.set !== undefined) descriptor.set.dispose();
        fail("getter");
      }
      return descriptor;
    };
    const entriesOf = (h, forEach, pairs) => {
      const items = [];
      collecting = (value, key) => items.push(pairs ? [key.dup(), value.dup()] : [value.dup()]);
      try {
        call(forEach, h, collector).dispose();
      } finally {
        collecting = undefined;
      }
      return items;
    };
    const walk = (h, depth) => {
      if (depth > MAX_DEPTH) fail("too_deep");
      tick();
      if (h.isUndefined) {
        charge(10);
        return { $t: "u" };
      }
      if (h.isNull) {
        charge(4);
        return null;
      }
      if (h.isBool) {
        charge(5);
        return h.toBoolean();
      }
      if (h.isNumber) {
        const n = h.toNumber();
        charge(8);
        if (Number.isFinite(n) && !Object.is(n, -0)) return n;
        return { $t: "n", v: Object.is(n, -0) ? "-0" : String(n) };
      }
      if (h.isString) {
        const s = h.toString();
        charge(s.length + 2);
        return s;
      }
      if (h.isBigInt) {
        const v = h.toBigInt().toString();
        charge(v.length + 8);
        return { $t: "b", v };
      }
      if (h.isSymbol) fail("symbol");
      if (h.isFunction) fail("function");
      if (h.isProxy) fail("proxy");
      if (h.isPromise) fail("promise");
      if (h.isWeakMap || h.isWeakSet || h.isWeakRef) fail("weak");
      if (h.isDataView) fail("dataview");
      const identity = h.identity;
      if (seen.has(identity)) {
        charge(20);
        return { $t: "ref", i: seen.get(identity) };
      }
      seen.set(identity, containers++);
      charge(2);
      if (h.isArray) {
        const out = [];
        const length = h.length;
        // A comma a slot, charged first: a length no budget covers fails before any walk.
        charge(length);
        // Holes are found among the own keys, so a sparse array costs no VM call per hole.
        const present = new Set();
        for (const key of h.getOwnPropertyKeys()) {
          if (typeof key === "string") present.add(key);
          else key.dispose();
        }
        for (let i = 0; i < length; i++) {
          const index = String(i);
          if (!present.has(index)) {
            tick();
            charge(10);
            out.push({ $t: "u" });
            continue;
          }
          const descriptor = ownData(h, index);
          if (descriptor === undefined) {
            charge(10);
            out.push({ $t: "u" });
            continue;
          }
          try {
            out.push(walk(descriptor.value, depth + 1));
          } finally {
            descriptor.value.dispose();
          }
        }
        return out;
      }
      if (h.isDate) {
        const time = call(intrinsics.getTime, h);
        try {
          const v = time.toNumber();
          return { $t: "d", v: Number.isFinite(v) ? v : null };
        } finally {
          time.dispose();
        }
      }
      if (h.isRegExp) {
        const source = call(intrinsics.reSource, h);
        const flags = call(intrinsics.reFlags, h);
        try {
          const s = source.toString();
          charge(s.length);
          return { $t: "r", s, f: flags.toString() };
        } finally {
          source.dispose();
          flags.dispose();
        }
      }
      if (h.isMap || h.isSet) {
        const map = h.isMap;
        const items = entriesOf(h, map ? intrinsics.mapForEach : intrinsics.setForEach, map);
        try {
          return { $t: map ? "m" : "s", v: items.map((item) => (map ? [walk(item[0], depth + 1), walk(item[1], depth + 1)] : walk(item[0], depth + 1))) };
        } finally {
          for (const item of items) for (const part of item) part.dispose();
        }
      }
      if (h.isArrayBuffer) {
        const data = new Uint8Array(h.toArrayBuffer());
        charge(data.length * 1.4);
        return { $t: "ab", v: valueCodecBase64(data) };
      }
      const className = h.className;
      if (VALUE_CODEC_TYPED.includes(className)) {
        const buffer = call(intrinsics.taBuffer, h);
        const offset = call(intrinsics.taOffset, h);
        const length = call(intrinsics.taLength, h);
        try {
          const data = new Uint8Array(buffer.toArrayBuffer(), offset.toNumber(), length.toNumber());
          charge(data.length * 1.4);
          return { $t: "ta", k: className, v: valueCodecBase64(data) };
        } finally {
          buffer.dispose();
          offset.dispose();
          length.dispose();
        }
      }
      const out = {};
      if (h.isError) {
        for (const key of ["message", "stack"]) {
          const descriptor = ownData(h, key);
          if (descriptor === undefined) continue;
          try {
            out[key] = walk(descriptor.value, depth + 1);
          } finally {
            descriptor.value.dispose();
          }
        }
      }
      for (const key of h.getOwnPropertyKeys()) {
        if (typeof key !== "string") {
          key.dispose();
          continue;
        }
        const descriptor = ownData(h, key);
        if (descriptor === undefined || !descriptor.enumerable) {
          if (descriptor !== undefined) descriptor.value.dispose();
          continue;
        }
        charge(key.length + 3);
        try {
          Object.defineProperty(out, key, { value: walk(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
        } finally {
          descriptor.value.dispose();
        }
      }
      if (h.isError) {
        return { $t: "e", n: errorName(h), v: out };
      }
      return Object.prototype.hasOwnProperty.call(out, "$t") ? { $t: "o", v: out } : out;
    };
    try {
      const value = walk(root, 0);
      const text = JSON.stringify(value);
      // Escapes and multi-byte characters can outgrow the walk's estimate.
      if (Buffer.byteLength(text, "utf8") > maxBytes) fail("too_large");
      return { ok: true, text, type: typeName(root), preview: text.length <= 200 ? text : text.slice(0, 199) + "…" };
    } catch (error) {
      if (error && typeof error.codecFailure === "string") return { ok: false, reason: error.codecFailure };
      return { ok: false, reason: "unreadable" };
    }
  };

  const typeName = (h) => {
    if (h.isArray) return "array";
    if (h.isNull) return "null";
    if (h.isMap) return "Map";
    if (h.isSet) return "Set";
    if (h.isDate) return "Date";
    if (h.isRegExp) return "RegExp";
    if (h.isError) return "Error";
    if (h.isArrayBuffer) return "ArrayBuffer";
    const className = h.isObject ? h.className : undefined;
    if (VALUE_CODEC_TYPED.includes(className)) return className;
    return h.typeof;
  };

  const decode = (text) => {
    const created = [];
    const define = (target, key, value) => {
      try {
        vm.defineProp(target, key, value, { writable: true, enumerable: true, configurable: true });
      } finally {
        value.dispose();
      }
    };
    const build = (node) => {
      if (node === null) return vm.null;
      if (typeof node === "boolean") return node ? vm.true : vm.false;
      if (typeof node === "number") return vm.newNumber(node);
      if (typeof node === "string") return vm.newString(node);
      if (Array.isArray(node)) {
        const array = vm.newArray();
        created.push(array);
        node.forEach((item, index) => define(array, String(index), build(item)));
        return array.dup();
      }
      switch (node.$t) {
        case "u":
          return vm.undefined;
        case "n":
          return vm.newNumber(node.v === "-0" ? -0 : Number(node.v));
        case "b":
          return vm.newBigInt(BigInt(node.v));
        case "ref":
          return created[node.i].dup();
        case "d": {
          const time = vm.newNumber(node.v === null ? NaN : node.v);
          const date = vm.construct(intrinsics.Date, time);
          time.dispose();
          created.push(date);
          return date.dup();
        }
        case "r": {
          const source = vm.newString(node.s);
          const flags = vm.newString(node.f);
          const regexp = vm.construct(intrinsics.RegExp, source, flags);
          source.dispose();
          flags.dispose();
          created.push(regexp);
          return regexp.dup();
        }
        case "m":
        case "s": {
          const collection = vm.construct(node.$t === "m" ? intrinsics.Map : intrinsics.Set);
          created.push(collection);
          for (const item of node.v) {
            const parts = node.$t === "m" ? [build(item[0]), build(item[1])] : [build(item)];
            try {
              call(node.$t === "m" ? intrinsics.mapSet : intrinsics.setAdd, collection, ...parts).dispose();
            } finally {
              for (const part of parts) part.dispose();
            }
          }
          return collection.dup();
        }
        case "ab": {
          const buffer = vm.newArrayBuffer(valueCodecUnbase64(node.v));
          created.push(buffer);
          return buffer.dup();
        }
        case "ta": {
          const ctor = Object.hasOwn(intrinsics.typed, node.k) ? intrinsics.typed[node.k] : intrinsics.typed.Uint8Array;
          const buffer = vm.newArrayBuffer(valueCodecUnbase64(node.v));
          const view = vm.construct(ctor, buffer);
          buffer.dispose();
          created.push(view);
          return view.dup();
        }
        case "e": {
          const message = vm.newString(typeof node.v.message === "string" ? node.v.message : "");
          const ctor = Object.hasOwn(intrinsics.errors, node.n) ? intrinsics.errors[node.n] : intrinsics.errors.Error;
          const error = vm.construct(ctor, message);
          message.dispose();
          created.push(error);
          for (const key of Object.keys(node.v)) define(error, key, build(node.v[key]));
          return error.dup();
        }
        case "o":
          return buildObject(node.v);
        default:
          return buildObject(node);
      }
    };
    const buildObject = (node) => {
      const object = vm.newObject();
      created.push(object);
      for (const key of Object.keys(node)) define(object, key, build(node[key]));
      return object.dup();
    };
    try {
      return build(JSON.parse(text));
    } finally {
      for (const handle of created) handle.dispose();
    }
  };

  return { encode, decode };
};
`;

/** What `encode` gives, as the worker posts it. */
export type ValueCodecResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly type: string;
      readonly preview: string;
    }
  | { readonly ok: false; readonly reason: string };

/** An op result that is a saved value: the gate sends its codec text for the VM to rebuild. */
export class CodecValue {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
