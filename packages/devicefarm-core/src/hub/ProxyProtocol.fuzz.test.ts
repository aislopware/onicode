// Deterministic binary fuzz & regression corpus for PROXY protocol v2 (`ProxyProtocol.ts`).
// Runs fast on PRs (300 iterations); scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`) on nightly.
import {
  mutateBytes,
  readFuzzConfig,
  runFuzzSync,
  type FuzzRng,
} from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { formatIpv6 } from "./ip.ts";
import {
  encode,
  FIXED_HEADER_LENGTH,
  headerLength,
  parse,
  type ProxyHeader,
} from "./ProxyProtocol.ts";

const SIGNATURE = Uint8Array.of(
  0x0d,
  0x0a,
  0x0d,
  0x0a,
  0x00,
  0x0d,
  0x0a,
  0x51,
  0x55,
  0x49,
  0x54,
  0x0a,
);

const utf8Encoder = new TextEncoder();

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const makeRawV2Header = (
  verCmd: number,
  familyProto: number,
  addrLen: number,
  body: Uint8Array,
): Uint8Array => {
  const out = new Uint8Array(FIXED_HEADER_LENGTH + body.length);
  out.set(SIGNATURE, 0);
  out[12] = verCmd & 0xff;
  out[13] = familyProto & 0xff;
  out[14] = (addrLen >> 8) & 0xff;
  out[15] = addrLen & 0xff;
  out.set(body, FIXED_HEADER_LENGTH);
  return out;
};

const makeTlv = (type: number, value: Uint8Array): Uint8Array => {
  const out = new Uint8Array(3 + value.length);
  out[0] = type & 0xff;
  out[1] = (value.length >> 8) & 0xff;
  out[2] = value.length & 0xff;
  out.set(value, 3);
  return out;
};

type StreamedParse =
  | { readonly kind: "parsed"; readonly header: ProxyHeader; readonly trailingHex: string }
  | { readonly kind: "error"; readonly error: string }
  | { readonly kind: "incomplete" };

// Mirrors ProxyV2Listener's two-phase framing: read 16-byte fixed header, resolve full length, parse, preserve tail.
const parseStreamed = (chunks: ReadonlyArray<Uint8Array>): StreamedParse => {
  let buffered: Uint8Array = new Uint8Array(0);
  let needed = FIXED_HEADER_LENGTH;
  let lengthResolved = false;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (chunk.length > 0) {
      buffered = buffered.length === 0 ? chunk.slice() : concatBytes([buffered, chunk]);
    }
    if (buffered.length < needed) continue;
    if (!lengthResolved) {
      const lenRes = headerLength(buffered.subarray(0, FIXED_HEADER_LENGTH));
      if (!lenRes.ok) return { kind: "error", error: lenRes.error };
      needed = lenRes.value;
      lengthResolved = true;
      if (buffered.length < needed) continue;
    }
    const parsed = parse(buffered.subarray(0, needed));
    if (!parsed.ok) return { kind: "error", error: parsed.error };
    const tailParts = [buffered.subarray(needed), ...chunks.slice(i + 1)];
    return {
      kind: "parsed",
      header: parsed.value,
      trailingHex: toHex(concatBytes(tailParts)),
    };
  }
  return { kind: "incomplete" };
};

const splitRandomChunks = (
  bytes: Uint8Array,
  rng: FuzzRng,
  mode: "one-byte" | "boundary" | "random",
): ReadonlyArray<Uint8Array> => {
  if (bytes.length === 0) return [new Uint8Array(0)];
  if (mode === "one-byte") {
    const out: Array<Uint8Array> = [];
    for (let i = 0; i < bytes.length; i++) out.push(bytes.subarray(i, i + 1));
    return out;
  }
  if (mode === "boundary") {
    const cuts = [0, 1, 11, 12, 15, 16, 20, 28, 52, bytes.length]
      .filter((c) => c <= bytes.length)
      .sort((a, b) => a - b);
    const out: Array<Uint8Array> = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const start = cuts[i]!;
      const end = cuts[i + 1]!;
      if (end > start) out.push(bytes.subarray(start, end));
    }
    return out.length > 0 ? out : [bytes];
  }
  const out: Array<Uint8Array> = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (rng.bool(0.15)) out.push(new Uint8Array(0));
    const size = rng.range(1, Math.min(19, bytes.length - offset));
    out.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return out;
};

const randomBytes = (rng: FuzzRng, len: number): Uint8Array => {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = rng.int(256);
  return out;
};

const MUTATION_SEEDS: ReadonlyArray<Uint8Array> = [
  encode({ _tag: "Local" }),
  encode({ _tag: "Local" }, makeTlv(0x01, utf8Encoder.encode("h2"))),
  encode({
    _tag: "Proxy",
    source: { ip: [100, 64, 1, 42], port: 51234 },
    destination: { ip: [127, 0, 0, 1], port: 8780 },
  }),
  encode(
    {
      _tag: "Proxy",
      source: { ip: [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0x0012], port: 443 },
      destination: { ip: [0, 0, 0, 0, 0, 0, 0, 1], port: 8780 },
    },
    makeTlv(0x02, utf8Encoder.encode("farm.tail.ts.net")),
  ),
  // PROXY UNIX (0x31, 216-byte address block) and UNSPEC (0x00).
  makeRawV2Header(0x21, 0x31, 216, new Uint8Array(216)),
  makeRawV2Header(0x21, 0x00, 0, new Uint8Array(0)),
  // Declared addrLen overflow (0xffff) with short body.
  makeRawV2Header(0x21, 0x11, 0xffff, new Uint8Array(12)),
  utf8Encoder.encode("GET /v1/whoami HTTP/1.1\r\nHost: localhost\r\n\r\n"),
];

describe("ProxyProtocol v2 fuzz corpus", () => {
  const config = readFuzzConfig(300);

  it("validates regression corpus: LOCAL/IPv4/IPv6/UNIX/UNSPEC, bit-flipped signatures, wrong versions, truncation, and addrLen overflow", () => {
    const tlvAlpn = makeTlv(0x01, utf8Encoder.encode("http/1.1"));
    const tlvAuthority = makeTlv(0x02, utf8Encoder.encode("farm.tail.ts.net"));
    const combinedTlvs = concatBytes([tlvAlpn, tlvAuthority]);

    // Valid LOCAL with UNSPEC, UNIX, and TLVs.
    expect(parse(encode({ _tag: "Local" }, combinedTlvs))).toEqual({
      ok: true,
      value: { _tag: "Local" },
    });
    expect(parse(makeRawV2Header(0x20, 0x31, 4, Uint8Array.of(1, 2, 3, 4)))).toEqual({
      ok: true,
      value: { _tag: "Local" },
    });

    // Valid PROXY IPv4 and IPv6 with TLVs.
    const v4Header = encode(
      {
        _tag: "Proxy",
        source: { ip: [100, 64, 0, 1], port: 65535 },
        destination: { ip: [127, 0, 0, 1], port: 8780 },
      },
      combinedTlvs,
    );
    expect(parse(v4Header)).toEqual({
      ok: true,
      value: { _tag: "Proxy", ip: "100.64.0.1", port: 65535 },
    });

    const v6Header = encode(
      {
        _tag: "Proxy",
        source: { ip: [0, 0, 0, 0, 0, 0xffff, 0xc000, 0x0201], port: 0 },
        destination: { ip: [0, 0, 0, 0, 0, 0, 0, 1], port: 8780 },
      },
      combinedTlvs,
    );
    expect(parse(v6Header)).toEqual({
      ok: true,
      value: { _tag: "Proxy", ip: "::ffff:192.0.2.1", port: 0 },
    });

    // PROXY over UNIX (0x31/0x32), UNSPEC (0x00), and UDP (0x12/0x22) must fail closed.
    const unsupportedFamilies: ReadonlyArray<readonly [number, number]> = [
      [0x00, 0],
      [0x12, 12],
      [0x22, 36],
      [0x31, 216],
      [0x32, 216],
    ];
    for (const [family, len] of unsupportedFamilies) {
      const res = parse(makeRawV2Header(0x21, family, len, new Uint8Array(len)));
      expect(res.ok).toBe(false);
    }

    // Every single bit flip in the 12-byte signature must fail headerLength and parse.
    for (let byteIdx = 0; byteIdx < SIGNATURE.length; byteIdx++) {
      for (let bit = 0; bit < 8; bit++) {
        const flipped = v4Header.slice();
        flipped[byteIdx] = flipped[byteIdx]! ^ (1 << bit);
        const lenRes = headerLength(flipped);
        expect(lenRes).toEqual({ ok: false, error: "not a PROXY v2 header" });
        expect(parse(flipped)).toEqual({ ok: false, error: "not a PROXY v2 header" });
      }
    }

    // Every wrong version nibble (0..15 except 2) fails closed.
    for (let ver = 0; ver < 16; ver++) {
      if (ver === 2) continue;
      const badVer = makeRawV2Header((ver << 4) | 0x01, 0x11, 12, new Uint8Array(12));
      const res = parse(badVer);
      expect(res).toEqual({ ok: false, error: `PROXY version ${ver}` });
    }

    // Every unknown command nibble (2..15) fails closed.
    for (let cmd = 2; cmd < 16; cmd++) {
      const badCmd = makeRawV2Header(0x20 | cmd, 0x11, 12, new Uint8Array(12));
      const res = parse(badCmd);
      expect(res).toEqual({ ok: false, error: `PROXY command ${cmd}` });
    }

    // Every proper prefix truncation of LOCAL, IPv4, and IPv6 headers fails closed.
    for (const sample of [encode({ _tag: "Local" }, tlvAlpn), v4Header, v6Header]) {
      for (let cut = 0; cut < sample.length; cut++) {
        expect(parse(sample.subarray(0, cut)).ok).toBe(false);
      }
      // Extra trailing byte passed straight to parse() is rejected as a length mismatch.
      expect(parse(concatBytes([sample, Uint8Array.of(0x00)]))).toEqual({
        ok: false,
        error: "header length mismatch",
      });
    }

    // addrLen overflow / underflow checks: declared length 0xffff with short buffer, IPv4 < 12, IPv6 < 36.
    const hugeLen = makeRawV2Header(0x21, 0x11, 0xffff, new Uint8Array(12));
    expect(headerLength(hugeLen)).toEqual({ ok: true, value: FIXED_HEADER_LENGTH + 0xffff });
    expect(parse(hugeLen)).toEqual({ ok: false, error: "header length mismatch" });
    expect(parse(makeRawV2Header(0x21, 0x11, 11, new Uint8Array(11))).ok).toBe(false);
    expect(parse(makeRawV2Header(0x21, 0x21, 35, new Uint8Array(35))).ok).toBe(false);

    // Trailing payload preservation across 1-byte splits.
    const httpTail = utf8Encoder.encode("GET /v1/health HTTP/1.1\r\nHost: farm\r\n\r\n");
    const wire = concatBytes([v4Header, httpTail]);
    const oneByteChunks = Array.from({ length: wire.length }, (_, i) => wire.subarray(i, i + 1));
    expect(parseStreamed(oneByteChunks)).toEqual({
      kind: "parsed",
      header: { _tag: "Proxy", ip: "100.64.0.1", port: 65535 },
      trailingHex: toHex(httpTail),
    });
  });

  it("round-trips random valid v2 headers + TLVs and preserves trailing payloads across arbitrary chunk splits", () => {
    runFuzzSync("ProxyProtocol.valid-roundtrip", config, (rng) => {
      const tlvCount = rng.range(0, 4);
      const tlvParts: Array<Uint8Array> = [];
      for (let i = 0; i < tlvCount; i++) {
        tlvParts.push(
          makeTlv(
            rng.pick([0x01, 0x02, 0x03, 0x04, 0x20, 0xee]),
            randomBytes(rng, rng.range(0, 24)),
          ),
        );
      }
      const tlvs = concatBytes(tlvParts);
      const trailing = randomBytes(rng, rng.range(0, 96));
      const kind = rng.int(3);

      let encoded: Uint8Array;
      let expectedHeader: ProxyHeader;
      if (kind === 0) {
        encoded = encode({ _tag: "Local" }, tlvs);
        expectedHeader = { _tag: "Local" };
      } else if (kind === 1) {
        const srcIp = [rng.int(256), rng.int(256), rng.int(256), rng.int(256)];
        const srcPort = rng.int(0x1_0000);
        const dstIp = [rng.int(256), rng.int(256), rng.int(256), rng.int(256)];
        const dstPort = rng.int(0x1_0000);
        encoded = encode(
          {
            _tag: "Proxy",
            source: { ip: srcIp, port: srcPort },
            destination: { ip: dstIp, port: dstPort },
          },
          tlvs,
        );
        expectedHeader = { _tag: "Proxy", ip: srcIp.join("."), port: srcPort };
      } else {
        const srcIp = Array.from({ length: 8 }, () => rng.int(0x1_0000));
        const srcPort = rng.int(0x1_0000);
        const dstIp = Array.from({ length: 8 }, () => rng.int(0x1_0000));
        const dstPort = rng.int(0x1_0000);
        encoded = encode(
          {
            _tag: "Proxy",
            source: { ip: srcIp, port: srcPort },
            destination: { ip: dstIp, port: dstPort },
          },
          tlvs,
        );
        expectedHeader = { _tag: "Proxy", ip: formatIpv6(srcIp), port: srcPort };
      }

      expect(headerLength(encoded.subarray(0, FIXED_HEADER_LENGTH))).toEqual({
        ok: true,
        value: encoded.length,
      });
      expect(parse(encoded)).toEqual({ ok: true, value: expectedHeader });

      const wire = concatBytes([encoded, trailing]);
      const whole = parseStreamed([wire]);
      expect(whole).toEqual({
        kind: "parsed",
        header: expectedHeader,
        trailingHex: toHex(trailing),
      });

      const splitMode = rng.pick(["one-byte", "boundary", "random"] as const);
      const chunked = parseStreamed(splitRandomChunks(wire, rng, splitMode));
      expect(chunked).toEqual(whole);
    });
  });

  it("never throws and maintains metamorphic chunk-split invariance on adversarial mutated binary inputs", () => {
    runFuzzSync("ProxyProtocol.adversarial-mutations", config, (rng) => {
      const seed = rng.pick(MUTATION_SEEDS);
      const mutated = mutateBytes(seed, rng, 1024);

      const lenRes = headerLength(mutated);
      const parseRes = parse(mutated);

      if (parseRes.ok) {
        expect(lenRes).toEqual({ ok: true, value: mutated.length });
        const ver = (mutated[12] ?? 0) >> 4;
        const cmd = (mutated[12] ?? 0) & 0x0f;
        expect(ver).toBe(2);
        expect(cmd === 0 || cmd === 1).toBe(true);
        if (parseRes.value._tag === "Proxy") {
          expect(parseRes.value.port).toBeGreaterThanOrEqual(0);
          expect(parseRes.value.port).toBeLessThanOrEqual(0xffff);
          expect(parseRes.value.ip.length).toBeGreaterThan(0);
        }
      } else {
        expect(parseRes.error.length).toBeGreaterThan(0);
      }

      const whole = parseStreamed([mutated]);
      const chunked = parseStreamed(splitRandomChunks(mutated, rng, "random"));
      expect(chunked).toEqual(whole);
    });
  });
});
