// Deterministic fuzz & regression corpus for obu-core CDP/IPC/path/proxy parsers.
// Runs fast on PRs (300 iterations); scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`).
// oxlint-disable effecttsgo/node-builtin-import -- Buffer and path check UTF-8 byte lengths and path containment.
import * as NodeBuffer from "node:buffer";
import * as NodePath from "node:path";

import {
  type FuzzRng,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { SESSION_NAME_MAX, parseSessionName, pathsUnder } from "../core/ObuPaths.ts";
import { browserProxy, parseObuProxy, redactProxy } from "../core/ObuProxy.ts";
import { type Envelope, FRAME_CAP, decodeEnvelope, encodedSize } from "../rpc/ipcEnvelope.ts";
import type { Json, JsonObject } from "./json.ts";
import { MAX_EVENT_BYTES, encodesWithin, shrinkEvent } from "./shrinkEvent.ts";
import { truncateUtf8, utf8ByteLength } from "./utf8.ts";

const UNICODE_CORPUS: ReadonlyArray<string> = [
  "",
  "ascii-only-text-0123456789",
  "café résumé naïve über",
  "日本語テスト漢字カタカナひらがな",
  "🚀😀🎉🔥💡",
  "👨‍👩‍👧‍👦👩‍💻🏳️‍🌈👍🏽",
  "NUL\0mid\0end\0",
  "lone-high\uD83Dmid\uDE00lone-low\uD83D",
  "\uFEFFBOM\u200DZWJ\r\n\t\x01\x1f",
  "aé中🚀".repeat(120),
];

const UNICODE_TOKENS = [
  "a",
  "é",
  "Ж",
  "中",
  "日",
  "\uD83D\uDE80",
  "\uD83D\uDE00",
  "\u200D",
  "\uFE0F",
  "\uD83D",
  "\uDE00",
  "\0",
  "\n",
  "\uFEFF",
] as const;

const SESSION_CORPUS: ReadonlyArray<string> = [
  "",
  "   ",
  "oni-session_1.2",
  ".",
  "..",
  "../escape",
  "..\\escape",
  ".hidden",
  "a/b",
  "a\\b",
  "a..b",
  "valid_32_chars_aaaaaaaaaaaaaaaaa",
  "too_long_33_chars_aaaaaaaaaaaaaaa",
  "with space",
  "nul\0byte",
  "café",
];

const SESSION_TOKENS = [
  ".",
  "..",
  "/",
  "\\",
  "\0",
  " ",
  "\t",
  "\n",
  "-",
  "_",
  "a",
  "0",
  "é",
] as const;

const PROXY_SECRET = "TOPSECRET_PROXY_PASS_9981";

const PROXY_CORPUS: ReadonlyArray<string> = [
  "",
  "   ",
  "http://proxy.example.test:8080",
  "https://127.0.0.1:3128",
  "socks5://[::1]:1080",
  "socks4://[2001:db8::1]",
  "quic://edge.example.test:443",
  "proxy.example.test:8080",
  "proxy.example.test",
  `http://user:${PROXY_SECRET}@proxy.example.test:8080`,
  `socks5://user:p@ss:${PROXY_SECRET}@[::1]:1080`,
  "ftp://proxy.example.test:21",
  "http://proxy.example.test:0",
  "http://proxy.example.test:65536",
  "http://proxy.example.test:",
  "http://@proxy.example.test:8080",
  "http://[::1",
  "http://[not-ipv6]:8080",
  "http://[::1]junk:8080",
  "http://bad host:8080",
  "http://proxy.example.test:8080\r\nX-Injected: 1",
  `http://bad\0${PROXY_SECRET}@proxy.example.test:8080`,
];

const PROXY_TOKENS = [
  "http://",
  "https://",
  "socks5://",
  "ftp://",
  "@",
  ":",
  "[",
  "]",
  "::1",
  "8080",
  "0",
  "65536",
  " ",
  "\r",
  "\n",
  "\0",
  "/",
  "?",
  "#",
  "proxy.test",
] as const;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function splitBetweenSurrogatePair(source: string, prefix: string): boolean {
  if (prefix.length === 0 || prefix.length >= source.length) return false;
  if (!source.startsWith(prefix)) return false;
  const last = source.charCodeAt(prefix.length - 1);
  const next = source.charCodeAt(prefix.length);
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function verifyTruncateUtf8(input: string, budget: number): void {
  const out = truncateUtf8(input, budget);
  const outBytes = utf8ByteLength(out);
  expect(outBytes).toBeLessThanOrEqual(budget);
  expect(splitBetweenSurrogatePair(input, out)).toBe(false);
  expect(truncateUtf8(out, budget)).toBe(out);

  if (!hasLoneSurrogate(input)) {
    expect(input.startsWith(out)).toBe(true);
    expect(hasLoneSurrogate(out)).toBe(false);
    // Re-encoding and decoding must never introduce replacement characters absent from input.
    const roundTripped = NodeBuffer.Buffer.from(out, "utf8").toString("utf8");
    expect(roundTripped).toBe(out);
    if (out.length < input.length) {
      const nextCodePoint = input.codePointAt(out.length)!;
      const extended = out + String.fromCodePoint(nextCodePoint);
      expect(utf8ByteLength(extended)).toBeGreaterThan(budget);
    }
  }
}

function generateFuzzJson(rng: FuzzRng, depth: number, maxDepth: number): Json {
  if (depth >= maxDepth) {
    const leaf = rng.int(5);
    if (leaf === 0) return null;
    if (leaf === 1) return rng.bool();
    if (leaf === 2) return rng.range(-100_000, 100_000);
    if (leaf === 3) {
      const base = rng.pick(UNICODE_CORPUS);
      return mutateString(base, rng, UNICODE_TOKENS, 256);
    }
    // Periodic large base64-like blobs that force shrinkEvent to clip or drop containers.
    const repeat = rng.bool(0.25) ? rng.range(200, 1_600) : rng.range(1, 20);
    return "QUJDREVG".repeat(repeat);
  }
  const kind = rng.int(6);
  if (kind <= 2) return generateFuzzJson(rng, maxDepth, maxDepth);
  if (kind === 3) {
    const len = rng.bool(0.15) ? rng.range(20, 80) : rng.range(0, 6);
    const items: Array<Json> = [];
    for (let i = 0; i < len; i += 1) {
      items.push(generateFuzzJson(rng, depth + 1, maxDepth));
    }
    return items;
  }
  const keyCount = rng.bool(0.15) ? rng.range(15, 45) : rng.range(0, 6);
  const out: Record<string, Json> = {};
  for (let i = 0; i < keyCount; i += 1) {
    out[`k${i}`] = generateFuzzJson(rng, depth + 1, maxDepth);
  }
  return out;
}

function generateMalformedValue(rng: FuzzRng): unknown {
  const kind = rng.int(12);
  switch (kind) {
    case 0:
      return null;
    case 1:
      return undefined;
    case 2:
      return rng.range(-100, 100);
    case 3:
      return rng.bool();
    case 4:
      return mutateString('{"c":"f"}', rng, UNICODE_TOKENS, 128);
    case 5:
      return [rng.int(10), "f"];
    case 6:
      return { c: rng.pick(["", "x", "F", "R", "P", 123, null]), m: { _tag: "Request" } };
    case 7:
      return { c: rng.pick(["f", "r"]), m: rng.pick([null, undefined, "Request", [], {}]) };
    case 8:
      return { c: rng.pick(["f", "r"]), m: { _tag: rng.pick([123, null, false, {}]) } };
    case 9:
      return { c: "p", a: rng.pick(["1", null, undefined, {}, []]), f: { id: 1, method: "A" } };
    case 10:
      return { c: "p", a: rng.range(0, 50), f: rng.pick([null, undefined, "frame", []]) };
    default:
      return {
        c: "p",
        a: rng.range(0, 50),
        f: rng.bool() ? { id: "not-a-number", method: "A" } : { id: 1, method: 42 },
      };
  }
}

describe("obu-core parsers fuzz corpus", () => {
  const config = readFuzzConfig(300);

  it("keeps truncateUtf8 within byte budget without splitting valid UTF-8 or surrogate pairs", () => {
    for (const seed of UNICODE_CORPUS) {
      for (const budget of [0, 1, 2, 3, 4, 5, 7, 16, 64, 4096]) {
        verifyTruncateUtf8(seed, budget);
      }
    }

    runFuzzSync("truncateUtf8", config, (rng) => {
      const base = rng.pick(UNICODE_CORPUS);
      const text = mutateString(base, rng, UNICODE_TOKENS, 2048);
      const budget = rng.bool(0.35) ? rng.range(0, 16) : rng.range(0, 4096);
      verifyTruncateUtf8(text, budget);
    });
  });

  it("bounds shrinkEvent output within MAX_EVENT_BYTES without mutating input or throwing", () => {
    const regressionPayloads: ReadonlyArray<JsonObject> = [
      {},
      { sessionId: "S1", requestId: "R1", blob: "A".repeat(40_000) },
      {
        requestId: "R2",
        frame: { id: "F1", parentId: "P1", url: `https://a.test/?x=${"é🚀".repeat(5000)}` },
      },
      {
        requestId: "R3",
        deep: { a: { b: { c: { d: "Z".repeat(30_000) } } } },
        items: Array.from({ length: 300 }, (_, i) => ({ idx: i, data: "B".repeat(200) })),
      },
    ];
    for (const payload of regressionPayloads) {
      const before = JSON.stringify(payload);
      const shrunk = shrinkEvent(payload);
      expect(JSON.stringify(payload)).toBe(before);
      expect(encodesWithin(shrunk, MAX_EVENT_BYTES)).toBe(true);
      expect(utf8ByteLength(JSON.stringify(shrunk))).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    }

    runFuzzSync("shrinkEvent", config, (rng) => {
      const maxDepth = rng.range(1, 7);
      const event: Record<string, Json> = {
        requestId: `req-${rng.range(0, 999)}`,
        sessionId: `sess-${rng.range(0, 99)}`,
        payload: generateFuzzJson(rng, 0, maxDepth),
      };
      if (rng.bool(0.3)) {
        event.blob = "QWxhZGRpbjpvcGVuIHNlc2FtZQ==".repeat(rng.range(100, 1_500));
      }
      const before = JSON.stringify(event);
      const shrunk = shrinkEvent(event);
      expect(JSON.stringify(event)).toBe(before);
      expect(encodesWithin(shrunk, MAX_EVENT_BYTES)).toBe(true);
      expect(utf8ByteLength(JSON.stringify(shrunk))).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    });
  });

  it("validates ipcEnvelope cleanly and enforces exact UTF-8 sizing against FRAME_CAP", () => {
    // Exact boundary check around FRAME_CAP (8 MiB) using multi-byte UTF-8 and ASCII payloads.
    const emptyExit: Envelope = {
      c: "f",
      m: {
        _tag: "Exit",
        requestId: "1",
        exit: { _tag: "Success", value: "" },
      },
    };
    const overhead = encodedSize(emptyExit);
    const exactFit: Envelope = {
      c: "f",
      m: {
        _tag: "Exit",
        requestId: "1",
        exit: { _tag: "Success", value: "a".repeat(FRAME_CAP - overhead) },
      },
    };
    const oneByteOver: Envelope = {
      c: "f",
      m: {
        _tag: "Exit",
        requestId: "1",
        exit: { _tag: "Success", value: "a".repeat(FRAME_CAP - overhead + 1) },
      },
    };
    expect(encodedSize(exactFit)).toBe(FRAME_CAP);
    expect(encodedSize(oneByteOver)).toBe(FRAME_CAP + 1);
    expect(decodeEnvelope(exactFit)).toEqual(exactFit);

    runFuzzSync("ipcEnvelope", config, (rng) => {
      // Valid envelopes round-trip and match NodeBuffer UTF-8 byte length.
      const kind = rng.int(3);
      if (kind === 0 || kind === 1) {
        const channel = kind === 0 ? "f" : "r";
        const text = mutateString("payload-é🚀", rng, UNICODE_TOKENS, 256);
        const reqId = String(rng.range(0, 10_000));
        const variant = rng.int(4);
        const valid: Envelope =
          variant === 0
            ? {
                c: channel,
                m: { _tag: "Request", id: reqId, tag: "Echo", payload: { text }, headers: [] },
              }
            : variant === 1
              ? {
                  c: channel,
                  m: { _tag: "Exit", requestId: reqId, exit: { _tag: "Success", value: text } },
                }
              : variant === 2
                ? { c: channel, m: { _tag: "Interrupt", requestId: reqId } }
                : { c: channel, m: { _tag: "Chunk", requestId: reqId, values: [text] } };
        const decoded = decodeEnvelope(valid);
        expect(decoded).toEqual(valid);
        expect(encodedSize(valid)).toBe(
          NodeBuffer.Buffer.byteLength(JSON.stringify(valid), "utf8"),
        );
      } else {
        const valid: Envelope = {
          c: "p",
          a: rng.range(0, 10_000),
          f: {
            ...(rng.bool() ? { id: rng.range(1, 100_000) } : {}),
            ...(rng.bool() ? { method: mutateString("Page.nav", rng, UNICODE_TOKENS, 64) } : {}),
            ...(rng.bool() ? { sessionId: `s-${rng.range(0, 50)}` } : {}),
          },
        };
        const decoded = decodeEnvelope(valid);
        expect(decoded).toEqual(valid);
        expect(encodedSize(valid)).toBe(
          NodeBuffer.Buffer.byteLength(JSON.stringify(valid), "utf8"),
        );
      }

      // Malformed envelopes are rejected cleanly without throwing.
      const bad = generateMalformedValue(rng);
      expect(decodeEnvelope(bad)).toBeUndefined();
    });
  });

  it("keeps ObuPaths confined to home root and parses/redacts ObuProxy without throwing or leaking secrets", () => {
    const home = NodePath.resolve("/tmp/obu-fuzz-home");

    const assertConfined = (rawSession: string | undefined) => {
      const parsed = parseSessionName(rawSession);
      if (Result.isFailure(parsed)) return;
      const name = parsed.success;
      if (name !== undefined) {
        expect(name.length).toBeGreaterThanOrEqual(1);
        expect(name.length).toBeLessThanOrEqual(SESSION_NAME_MAX);
        expect(name.startsWith(".")).toBe(false);
        expect(name.includes("/")).toBe(false);
        expect(name.includes("\\")).toBe(false);
      }
      const paths = pathsUnder(home, name);
      const allPaths = [
        paths.sessionDir,
        paths.artifacts,
        paths.downloads,
        paths.knowledge,
        paths.behaviorFile,
        paths.hostLaunchFile,
        paths.loginsFile,
        paths.fingerprintFile,
        paths.refs,
      ];
      for (const candidate of allPaths) {
        const rel = NodePath.relative(paths.root, candidate);
        expect(NodePath.isAbsolute(rel)).toBe(false);
        expect(rel === ".." || rel.startsWith(`..${NodePath.sep}`)).toBe(false);
      }
    };

    const assertProxySafe = (raw: string) => {
      const parsed = parseObuProxy(raw);
      const redacted = redactProxy(raw);
      const browser = browserProxy(raw);
      if (raw.includes(PROXY_SECRET)) {
        expect(redacted.includes(PROXY_SECRET)).toBe(false);
        if (Result.isFailure(parsed)) {
          expect(parsed.failure.includes(PROXY_SECRET)).toBe(false);
        } else {
          expect(parsed.success.display.includes(PROXY_SECRET)).toBe(false);
        }
        if (Result.isFailure(browser)) {
          expect(browser.failure.includes(PROXY_SECRET)).toBe(false);
        }
      }
      if (Result.isSuccess(parsed)) {
        expect(redacted).toBe(parsed.success.display);
        if (parsed.success.hasCredentials) {
          expect(Result.isFailure(browser)).toBe(true);
        } else {
          expect(Result.isSuccess(browser)).toBe(true);
        }
      } else {
        expect(redacted).toBe("(unparseable, redacted)");
      }
    };

    for (const seed of SESSION_CORPUS) assertConfined(seed);
    assertConfined(undefined);
    for (const seed of PROXY_CORPUS) assertProxySafe(seed);

    runFuzzSync("obuPathsAndProxy", config, (rng) => {
      const sessionSeed = rng.pick(SESSION_CORPUS);
      const mutatedSession = mutateString(sessionSeed, rng, SESSION_TOKENS, 96);
      assertConfined(mutatedSession);

      const proxySeed = rng.pick(PROXY_CORPUS);
      const mutatedProxy = mutateString(proxySeed, rng, PROXY_TOKENS, 160);
      assertProxySafe(mutatedProxy);

      // Explicitly fuzz credentialed proxies with embedded secret sentinel to guarantee zero leaks.
      const scheme = rng.pick(["http://", "https://", "socks4://", "socks5://", "quic://", ""]);
      const host = rng.pick(["proxy.example.test", "[::1]", "127.0.0.1", "bad host", "[bad"]);
      const port = rng.pick([":8080", ":0", ":70000", ":", ""]);
      const withSecret = `${scheme}user:${PROXY_SECRET}@${host}${port}`;
      assertProxySafe(withSecret);
    });
  });
});
