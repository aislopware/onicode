import { formatIpv6 } from "./ip.ts";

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

export const FIXED_HEADER_LENGTH = 16;

/** What a PROXY v2 header says about the connection. */
export type ProxyHeader =
  | { readonly _tag: "Proxy"; readonly ip: string; readonly port: number }
  /** The proxy's own connection (health checks): use the real peer. */
  | { readonly _tag: "Local" };

export type ParseResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string };

const fail = <A>(error: string): ParseResult<A> => ({ ok: false, error });

/** The length of the whole header, from its first 16 bytes. */
export const headerLength = (fixed: Uint8Array): ParseResult<number> => {
  if (fixed.length < FIXED_HEADER_LENGTH) return fail("short header");
  for (let index = 0; index < SIGNATURE.length; index++) {
    if (fixed[index] !== SIGNATURE[index]) return fail("not a PROXY v2 header");
  }
  const version = (fixed[12] ?? 0) >> 4;
  if (version !== 2) return fail(`PROXY version ${version}`);
  return { ok: true, value: FIXED_HEADER_LENGTH + (((fixed[14] ?? 0) << 8) | (fixed[15] ?? 0)) };
};

/**
 * Parses a complete v2 header, exactly as long as `headerLength` said. Accepts LOCAL and PROXY
 * over TCP/IPv4 or TCP/IPv6; ignores the destination and TLVs.
 */
export const parse = (header: Uint8Array): ParseResult<ProxyHeader> => {
  const length = headerLength(header);
  if (!length.ok) return length;
  if (length.value !== header.length) return fail("header length mismatch");
  const address = header.subarray(FIXED_HEADER_LENGTH);
  const command = (header[12] ?? 0) & 0x0f;
  if (command === 0) return { ok: true, value: { _tag: "Local" } };
  if (command !== 1) return fail(`PROXY command ${command}`);
  const port = (offset: number) => ((address[offset] ?? 0) << 8) | (address[offset + 1] ?? 0);
  const family = header[13] ?? 0;
  if (family === 0x11 && address.length >= 12) {
    return {
      ok: true,
      value: { _tag: "Proxy", ip: Array.from(address.subarray(0, 4)).join("."), port: port(8) },
    };
  }
  if (family === 0x21 && address.length >= 36) {
    const groups = Array.from({ length: 8 }, (_, index) => {
      const offset = index * 2;
      return ((address[offset] ?? 0) << 8) | (address[offset + 1] ?? 0);
    });
    return { ok: true, value: { _tag: "Proxy", ip: formatIpv6(groups), port: port(32) } };
  }
  return fail(`PROXY family/protocol 0x${family.toString(16).padStart(2, "0")}`);
};

/** Encodes a header; tests and local tooling use it to speak to `proxy_listen`. */
export const encode = (
  header:
    | { readonly _tag: "Local" }
    | {
        readonly _tag: "Proxy";
        readonly source: { readonly ip: ReadonlyArray<number>; readonly port: number };
        readonly destination: { readonly ip: ReadonlyArray<number>; readonly port: number };
      },
  tlvs: Uint8Array = new Uint8Array(0),
): Uint8Array => {
  if (header._tag === "Local") {
    const out = new Uint8Array(FIXED_HEADER_LENGTH + tlvs.length);
    out.set(SIGNATURE, 0);
    out[12] = 0x20;
    out[13] = 0x00;
    out[14] = tlvs.length >> 8;
    out[15] = tlvs.length & 0xff;
    out.set(tlvs, FIXED_HEADER_LENGTH);
    return out;
  }
  const v6 = header.source.ip.length === 8;
  const addressBytes = (groups: ReadonlyArray<number>) =>
    v6 ? groups.flatMap((group) => [group >> 8, group & 0xff]) : [...groups];
  const body = [
    ...addressBytes(header.source.ip),
    ...addressBytes(header.destination.ip),
    header.source.port >> 8,
    header.source.port & 0xff,
    header.destination.port >> 8,
    header.destination.port & 0xff,
  ];
  const length = body.length + tlvs.length;
  const out = new Uint8Array(FIXED_HEADER_LENGTH + length);
  out.set(SIGNATURE, 0);
  out[12] = 0x21;
  out[13] = v6 ? 0x21 : 0x11;
  out[14] = length >> 8;
  out[15] = length & 0xff;
  out.set(body, FIXED_HEADER_LENGTH);
  out.set(tlvs, FIXED_HEADER_LENGTH + body.length);
  return out;
};
