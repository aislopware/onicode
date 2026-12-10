// Behavioral oracle for Tailscale LocalAPI pure IP and sameuserproof parsers.
// Compares against an independent RFC 5952 IPv6/IPv4-mapped and proof-filename reference model.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import { formatWhoisAddr, normalizeWhoisIp, parseSameUserProofFilename } from "./localApi.ts";

type Octets = readonly [number, number, number, number];
type Groups = readonly [number, number, number, number, number, number, number, number];

type IpInputSpec =
  | {
      readonly kind: "ipv4";
      readonly octets: Octets;
      readonly bracketed: boolean;
      readonly zone: string | null;
      readonly padLeft: string;
      readonly padRight: string;
    }
  | {
      readonly kind: "ipv4-mapped-dotted";
      readonly octets: Octets;
      readonly upperPrefix: boolean;
      readonly bracketed: boolean;
      readonly zone: string | null;
      readonly padLeft: string;
      readonly padRight: string;
    }
  | {
      readonly kind: "ipv4-mapped-hex";
      readonly octets: Octets;
      readonly expanded: boolean;
      readonly upperHex: boolean;
      readonly padZeros: boolean;
      readonly bracketed: boolean;
      readonly zone: string | null;
    }
  | {
      readonly kind: "ipv4-mapped-expanded-dotted";
      readonly octets: Octets;
      readonly upperPrefix: boolean;
      readonly bracketed: boolean;
    }
  | {
      readonly kind: "ipv6";
      readonly groups: Groups;
      readonly upperHex: boolean;
      readonly padZeros: boolean;
      readonly bracketed: boolean;
      readonly zone: string | null;
      readonly padLeft: string;
      readonly padRight: string;
    }
  | {
      readonly kind: "non-ip";
      readonly raw: string;
    };

type ProofInputSpec =
  | {
      readonly kind: "valid";
      readonly port: number;
      readonly token: string;
    }
  | {
      readonly kind: "boundary";
      readonly port: 1 | 65535;
      readonly token: string;
    }
  | {
      readonly kind: "rejected";
      readonly filename: string;
    };

interface LocalApiHistory {
  readonly ip: IpInputSpec;
  readonly proof: ProofInputSpec;
}

interface ObservedResult {
  readonly normalizedIp: string;
  readonly normalizedIpTwice: string;
  readonly formattedAddr: string;
  readonly parsedProof: { readonly port: number; readonly token: string } | undefined;
}

const isDecimalOctet = (part: string): boolean => {
  if (!/^\d{1,3}$/.test(part)) return false;
  if (part.length > 1 && part.startsWith("0")) return false;
  const n = Number(part);
  return n >= 0 && n <= 255;
};

const parseStrictIpv4 = (text: string): Octets | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every(isDecimalOctet)) return undefined;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])];
};

const parseHexGroup = (part: string): number | undefined => {
  if (!/^[\da-fA-F]{1,4}$/.test(part)) return undefined;
  return Number.parseInt(part, 16);
};

// Independent RFC 4291 parser returning 8 16-bit groups, without calling node:net or URL.
const parseStrictIpv6 = (text: string): Groups | undefined => {
  if (text === "") return undefined;
  const doubleColonParts = text.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side: string, allowEmbeddedIpv4: boolean): Array<number> | undefined => {
    if (side === "") return [];
    const parts = side.split(":");
    const out: Array<number> = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (allowEmbeddedIpv4 && i === parts.length - 1 && part.includes(".")) {
        const ipv4 = parseStrictIpv4(part);
        if (ipv4 === undefined) return undefined;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        const g = parseHexGroup(part);
        if (g === undefined) return undefined;
        out.push(g);
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!, true);
    if (groups === undefined || groups.length !== 8) return undefined;
    return groups as unknown as Groups;
  }

  const left = parseSide(doubleColonParts[0]!, false);
  const right = parseSide(doubleColonParts[1]!, true);
  if (left === undefined || right === undefined) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right] as unknown as Groups;
};

// Independent RFC 5952 canonical IPv6 formatter (longest run of >= 2 zero groups compressed).
const formatCanonicalIpv6 = (groups: Groups): string => {
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  let runLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (runStart === -1) runStart = i;
      runLen += 1;
      if (runLen > bestLen) {
        bestStart = runStart;
        bestLen = runLen;
      }
    } else {
      runStart = -1;
      runLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const head = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const tail = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${head}::${tail}`;
};

const referenceNormalizeWhoisIp = (rawIp: string): string => {
  let trimmed = rawIp.trim();
  while (true) {
    let next = trimmed;
    if (next.startsWith("[") && next.endsWith("]")) {
      next = next.slice(1, -1).trim();
    }
    const zoneIdx = next.indexOf("%");
    if (zoneIdx !== -1) {
      next = next.slice(0, zoneIdx).trim();
    }
    if (next === trimmed) break;
    trimmed = next;
  }

  const ipv6 = parseStrictIpv6(trimmed);
  if (ipv6 !== undefined) {
    const isIpv4Mapped =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff;
    if (isIpv4Mapped) {
      const hi = ipv6[6];
      const lo = ipv6[7];
      return `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
    }
    return formatCanonicalIpv6(ipv6);
  }

  return trimmed;
};

const referenceFormatWhoisAddr = (rawIp: string): string => {
  const norm = referenceNormalizeWhoisIp(rawIp);
  return norm.includes(":") ? `[${norm}]:1` : `${norm}:1`;
};

const referenceParseProof = (
  filename: string,
): { readonly port: number; readonly token: string } | undefined => {
  const prefix = "sameuserproof-";
  if (!filename.startsWith(prefix)) return undefined;
  const rest = filename.slice(prefix.length);
  const dash = rest.indexOf("-");
  if (dash <= 0) return undefined;
  const portText = rest.slice(0, dash);
  const token = rest.slice(dash + 1);
  if (token.length === 0 || /[\r\n\u2028\u2029/\\\0]/.test(token)) return undefined;
  if (!/^[1-9]\d{0,4}$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { port, token };
};

const formatHexGroup = (value: number, upper: boolean, padZeros: boolean): string => {
  const hex = value.toString(16);
  const padded = padZeros ? hex.padStart(4, "0") : hex;
  return upper ? padded.toUpperCase() : padded;
};

const materializeIp = (spec: IpInputSpec): string => {
  switch (spec.kind) {
    case "ipv4": {
      const core = spec.octets.join(".");
      const withZone = spec.zone === null ? core : `${core}%${spec.zone}`;
      const wrapped = spec.bracketed ? `[${withZone}]` : withZone;
      return `${spec.padLeft}${wrapped}${spec.padRight}`;
    }
    case "ipv4-mapped-dotted": {
      const prefix = spec.upperPrefix ? "::FFFF:" : "::ffff:";
      const core = `${prefix}${spec.octets.join(".")}`;
      const withZone = spec.zone === null ? core : `${core}%${spec.zone}`;
      const wrapped = spec.bracketed ? `[${withZone}]` : withZone;
      return `${spec.padLeft}${wrapped}${spec.padRight}`;
    }
    case "ipv4-mapped-hex": {
      const hi = (spec.octets[0] << 8) | spec.octets[1];
      const lo = (spec.octets[2] << 8) | spec.octets[3];
      const ffff = spec.upperHex ? "FFFF" : "ffff";
      const hiText = formatHexGroup(hi, spec.upperHex, spec.padZeros);
      const loText = formatHexGroup(lo, spec.upperHex, spec.padZeros);
      const core = spec.expanded
        ? `0:0:0:0:0:${ffff}:${hiText}:${loText}`
        : `::${ffff}:${hiText}:${loText}`;
      const withZone = spec.zone === null ? core : `${core}%${spec.zone}`;
      return spec.bracketed ? `[${withZone}]` : withZone;
    }
    case "ipv4-mapped-expanded-dotted": {
      const ffff = spec.upperPrefix ? "FFFF" : "ffff";
      const core = `0:0:0:0:0:${ffff}:${spec.octets.join(".")}`;
      return spec.bracketed ? `[${core}]` : core;
    }
    case "ipv6": {
      const core = spec.groups
        .map((g) => formatHexGroup(g, spec.upperHex, spec.padZeros))
        .join(":");
      const withZone = spec.zone === null ? core : `${core}%${spec.zone}`;
      const wrapped = spec.bracketed ? `[${withZone}]` : withZone;
      return `${spec.padLeft}${wrapped}${spec.padRight}`;
    }
    case "non-ip":
      return spec.raw;
  }
};

const materializeProof = (spec: ProofInputSpec): string => {
  switch (spec.kind) {
    case "valid":
    case "boundary":
      return `sameuserproof-${spec.port}-${spec.token}`;
    case "rejected":
      return spec.filename;
  }
};

const octetArb = fc.integer({ min: 0, max: 255 });
const octetsArb: fc.Arbitrary<Octets> = fc.tuple(octetArb, octetArb, octetArb, octetArb);
const padArb = fc.constantFrom("", " ", "  ", "\t");
const zoneArb = fc.constantFrom(null, "en0", "utun3", "eth0");

const ipv6GroupsArb: fc.Arbitrary<Groups> = fc.oneof(
  fc.tuple(
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.constantFrom(0, 1),
  ),
  fc.tuple(
    fc.constant(0xfd7a),
    fc.constant(0x115c),
    fc.constant(0xa1e0),
    fc.constant(0),
    fc.constant(0),
    fc.constant(0),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 1, max: 0xffff }),
  ),
  fc.tuple(
    fc.constant(0x2001),
    fc.constant(0x0db8),
    fc.constant(0),
    fc.constant(0),
    fc.integer({ min: 1, max: 0xffff }),
    fc.constant(0),
    fc.constant(0),
    fc.integer({ min: 1, max: 0xffff }),
  ),
  fc.tuple(
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
  ),
);

const ipSpecArb: fc.Arbitrary<IpInputSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("ipv4" as const),
    octets: octetsArb,
    bracketed: fc.boolean(),
    zone: zoneArb,
    padLeft: padArb,
    padRight: padArb,
  }),
  fc.record({
    kind: fc.constant("ipv4-mapped-dotted" as const),
    octets: octetsArb,
    upperPrefix: fc.boolean(),
    bracketed: fc.boolean(),
    zone: zoneArb,
    padLeft: padArb,
    padRight: padArb,
  }),
  fc.record({
    kind: fc.constant("ipv4-mapped-hex" as const),
    octets: octetsArb,
    expanded: fc.boolean(),
    upperHex: fc.boolean(),
    padZeros: fc.boolean(),
    bracketed: fc.boolean(),
    zone: zoneArb,
  }),
  fc.record({
    kind: fc.constant("ipv4-mapped-expanded-dotted" as const),
    octets: octetsArb,
    upperPrefix: fc.boolean(),
    bracketed: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("ipv6" as const),
    groups: ipv6GroupsArb,
    upperHex: fc.boolean(),
    padZeros: fc.boolean(),
    bracketed: fc.boolean(),
    zone: zoneArb,
    padLeft: padArb,
    padRight: padArb,
  }),
  fc.record({
    kind: fc.constant("non-ip" as const),
    raw: fc.constantFrom(
      "",
      "  host.tailnet.ts.net  ",
      "::ffff:999.1.2.3",
      "::ffff:01.02.03.04",
      "not-an-ip",
    ),
  }),
);

const proofSpecArb: fc.Arbitrary<ProofInputSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("valid" as const),
    port: fc.integer({ min: 2, max: 65534 }),
    token: fc.constantFrom("abcdef012345", "tok-with-dashes", "A1_b2.C3", "x"),
  }),
  fc.record({
    kind: fc.constant("boundary" as const),
    port: fc.constantFrom(1 as const, 65535 as const),
    token: fc.constantFrom("edge-token", "0000", "max-port", "min-port"),
  }),
  fc.record({
    kind: fc.constant("rejected" as const),
    filename: fc.constantFrom(
      "sameuserproof-0-abcdef",
      "sameuserproof-01234-abcdef",
      "sameuserproof-01234-leading-zero",
      "sameuserproof-65536-abcdef",
      "sameuserproof-65536-overflow",
      "sameuserproof-99999-abcdef",
      "sameuserproof-41112-",
      "sameuserproof--abcdef",
      "sameuserproof-41112-tok\nnewline",
      "sameuserproof-41112-a/b",
      "sameuserproof-41112-a\\b",
      "sameuserproof-41112-tok\0nul",
      "other-41112-abcdef",
      "",
    ),
  }),
);

const historyArb: fc.Arbitrary<LocalApiHistory> = fc.record({
  ip: ipSpecArb,
  proof: proofSpecArb,
});

oracleProperty({
  id: "tailscale-local-api.whois-and-proof-parsers",
  owns: [
    "src/localApi.ts#normalizeWhoisIp",
    "src/localApi.ts#formatWhoisAddr",
    "src/localApi.ts#parseSameUserProofFilename",
  ],
  law: {
    statement:
      "normalizeWhoisIp strips whitespace, surrounding brackets, and %zone suffixes, unmaps IPv4-mapped IPv6 (dotted, hex, and expanded) to dotted IPv4, canonicalizes valid IPv6 per RFC 5952, and leaves non-IP strings trimmed; formatWhoisAddr wraps colon-containing normalized values in brackets before appending :1; parseSameUserProofFilename accepts only sameuserproof-<port>-<token> with non-zero-padded integer ports in 1..65535 and non-empty single-line tokens.",
    authority: "packages/tailscale/src/localApi.ts and localApi.test.ts behavioral contract",
    limits:
      "Bracketed inputs place any %zone suffix inside the brackets per RFC 6874; proof tokens are single-line strings.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "ipv4-plain",
      "ipv4-mapped-dotted",
      "ipv4-mapped-hex",
      "ipv4-mapped-expanded",
      "ipv6-compressed",
      "ipv6-bracketed-zone",
      "non-ip-fallback",
      "proof-valid",
      "proof-port-boundary",
      "proof-rejected",
    ],
    constructed: [
      {
        name: "ipv4-plain-and-valid-proof",
        enters: ["ipv4-plain", "proof-valid"],
        build: (): LocalApiHistory => ({
          ip: {
            kind: "ipv4",
            octets: [100, 64, 1, 2],
            bracketed: false,
            zone: null,
            padLeft: " ",
            padRight: " ",
          },
          proof: { kind: "valid", port: 41112, token: "abcdef012345" },
        }),
      },
      {
        name: "ipv4-mapped-dotted-and-boundary-proof",
        enters: ["ipv4-mapped-dotted", "proof-port-boundary"],
        build: (): LocalApiHistory => ({
          ip: {
            kind: "ipv4-mapped-dotted",
            octets: [100, 100, 100, 100],
            upperPrefix: true,
            bracketed: true,
            zone: "en0",
            padLeft: "",
            padRight: "",
          },
          proof: { kind: "boundary", port: 65535, token: "max-port" },
        }),
      },
      {
        name: "ipv4-mapped-hex-and-rejected-proof",
        enters: ["ipv4-mapped-hex", "proof-rejected"],
        build: (): LocalApiHistory => ({
          ip: {
            kind: "ipv4-mapped-hex",
            octets: [100, 64, 1, 2],
            expanded: false,
            upperHex: true,
            padZeros: true,
            bracketed: false,
            zone: null,
          },
          proof: { kind: "rejected", filename: "sameuserproof-65536-overflow" },
        }),
      },
      {
        name: "ipv4-mapped-expanded-and-boundary-one",
        enters: ["ipv4-mapped-expanded", "proof-port-boundary"],
        build: (): LocalApiHistory => ({
          ip: {
            kind: "ipv4-mapped-expanded-dotted",
            octets: [10, 0, 0, 1],
            upperPrefix: false,
            bracketed: false,
          },
          proof: { kind: "boundary", port: 1, token: "min-port" },
        }),
      },
      {
        name: "ipv6-bracketed-zone-and-compressed",
        enters: ["ipv6-compressed", "ipv6-bracketed-zone", "proof-valid"],
        build: (): LocalApiHistory => ({
          ip: {
            kind: "ipv6",
            groups: [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 1],
            upperHex: true,
            padZeros: true,
            bracketed: true,
            zone: "utun3",
            padLeft: " ",
            padRight: "",
          },
          proof: { kind: "valid", port: 8080, token: "tok-with-dashes" },
        }),
      },
      {
        name: "non-ip-fallback-and-rejected-leading-zero",
        enters: ["non-ip-fallback", "proof-rejected"],
        build: (): LocalApiHistory => ({
          ip: { kind: "non-ip", raw: "::ffff:999.1.2.3" },
          proof: { kind: "rejected", filename: "sameuserproof-01234-leading-zero" },
        }),
      },
    ],
  },
  model: (history) => {
    const rawIp = materializeIp(history.ip);
    const filename = materializeProof(history.proof);
    const normalizedIp = referenceNormalizeWhoisIp(rawIp);
    const formattedAddr = referenceFormatWhoisAddr(rawIp);
    const parsedProof = referenceParseProof(filename);

    const reached = new Set<string>();
    if (history.ip.kind === "ipv4") reached.add("ipv4-plain");
    if (history.ip.kind === "ipv4-mapped-dotted") reached.add("ipv4-mapped-dotted");
    if (history.ip.kind === "ipv4-mapped-hex") {
      reached.add(history.ip.expanded ? "ipv4-mapped-expanded" : "ipv4-mapped-hex");
    }
    if (history.ip.kind === "ipv4-mapped-expanded-dotted") reached.add("ipv4-mapped-expanded");
    if (history.ip.kind === "ipv6") {
      if (normalizedIp.includes("::")) reached.add("ipv6-compressed");
      if (history.ip.bracketed && history.ip.zone !== null) reached.add("ipv6-bracketed-zone");
    }
    if (history.ip.kind === "non-ip") reached.add("non-ip-fallback");

    if (history.proof.kind === "valid") reached.add("proof-valid");
    if (history.proof.kind === "boundary") reached.add("proof-port-boundary");
    if (history.proof.kind === "rejected") reached.add("proof-rejected");

    return {
      expected: {
        normalizedIp,
        normalizedIpTwice: normalizedIp,
        formattedAddr,
        parsedProof,
      } satisfies ObservedResult,
      reached,
    };
  },
  reached: (_history, _trace, modelOut) => modelOut.reached,
  driver: (history, observe) => {
    try {
      const rawIp = materializeIp(history.ip);
      const filename = materializeProof(history.proof);
      const normalizedIp = normalizeWhoisIp(rawIp);
      observe("result", {
        normalizedIp,
        normalizedIpTwice: normalizeWhoisIp(normalizedIp),
        formattedAddr: formatWhoisAddr(rawIp),
        parsedProof: parseSameUserProofFilename(filename),
      } satisfies ObservedResult);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, modelOut) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `localApi parser threw: ${String(errorObs.value)}`, "no-throw", {
        actual: errorObs.value,
        expected: null,
      });
    }
    const actual = observations.find((obs) => obs.checkpoint === "result")?.value as
      | ObservedResult
      | undefined;
    return (
      differs(
        "result",
        "normalize-whois-ip",
        actual?.normalizedIp,
        modelOut.expected.normalizedIp,
        "normalizeWhoisIp output differs from reference model",
      ) ??
      differs(
        "result",
        "normalize-whois-ip-idempotent",
        actual?.normalizedIpTwice,
        modelOut.expected.normalizedIpTwice,
        "normalizeWhoisIp is not idempotent",
      ) ??
      differs(
        "result",
        "format-whois-addr",
        actual?.formattedAddr,
        modelOut.expected.formattedAddr,
        "formatWhoisAddr output differs from reference model",
      ) ??
      differs(
        "result",
        "parse-same-user-proof",
        actual?.parsedProof,
        modelOut.expected.parsedProof,
        "parseSameUserProofFilename output differs from reference model",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-unmapped-ipv4-hex",
      law: "normalize-whois-ip",
      history: { constructed: "ipv4-mapped-hex-and-rejected-proof" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "result") return obs;
          const res = obs.value as ObservedResult;
          return { ...obs, value: { ...res, normalizedIp: "::ffff:6440:102" } };
        }),
    },
    {
      name: "rejects-unbracketed-ipv6-addr",
      law: "format-whois-addr",
      history: { constructed: "ipv6-bracketed-zone-and-compressed" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "result") return obs;
          const res = obs.value as ObservedResult;
          return { ...obs, value: { ...res, formattedAddr: `${res.normalizedIp}:1` } };
        }),
    },
    {
      name: "rejects-accepted-out-of-range-proof-port",
      law: "parse-same-user-proof",
      history: { constructed: "ipv4-mapped-hex-and-rejected-proof" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "result") return obs;
          const res = obs.value as ObservedResult;
          return { ...obs, value: { ...res, parsedProof: { port: 65536, token: "overflow" } } };
        }),
    },
  ],
});
