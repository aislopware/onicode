// oxlint-disable effecttsgo/node-builtin-import -- Hashes tokens and mints ids with node:crypto, which Node and Bun both provide.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/** A random URL-safe token of `bytes` random bytes, as the Rust hub mints them. */
export const randomToken = (bytes: number): string =>
  NodeCrypto.randomBytes(bytes).toString("base64url");

/** Twelve hex characters, the Rust hub's lease and stream id shape. */
export const shortId = (): string => NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12);

export const nowSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) =>
  Math.floor(millis / 1000),
);

/** Expands systemd's `${CREDENTIALS_DIRECTORY}` (`LoadCredential`) in a credential file path. */
export const credentialPath = (
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string => path.replaceAll("${CREDENTIALS_DIRECTORY}", env.CREDENTIALS_DIRECTORY ?? "");

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase());

export const eqIgnoreAsciiCase = (left: string, right: string): boolean =>
  asciiLower(left) === asciiLower(right);

/** Shell-style glob with `*` only, ASCII case-insensitive. */
export const globMatch = (pattern: string, value: string): boolean => {
  const pat = asciiLower(pattern);
  const subject = asciiLower(value);
  const parts = pat.split("*");
  if (parts.length === 1) return pat === subject;
  let rest = subject;
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!rest.startsWith(part)) return false;
      rest = rest.slice(part.length);
    } else if (index === parts.length - 1) {
      return rest.endsWith(part);
    } else {
      const position = rest.indexOf(part);
      if (position < 0) return false;
      rest = rest.slice(position + part.length);
    }
  }
  return true;
};

/** Splits a `Host` header into host and port; IPv6 brackets stay on the host. */
export const splitHost = (raw: string): readonly [host: string, port: string | undefined] => {
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) return [raw, undefined];
    const after = raw.slice(close + 1);
    return after.startsWith(":") ? [raw.slice(0, close + 1), after.slice(1)] : [raw, undefined];
  }
  const colon = raw.lastIndexOf(":");
  if (colon < 0) return [raw, undefined];
  const name = raw.slice(0, colon);
  return name.includes(":") ? [raw, undefined] : [name, raw.slice(colon + 1)];
};

/** RFC 3339 UTC without fractional seconds, like `jiff::Timestamp`'s display. */
export const formatRfc3339 = (seconds: number): string => {
  const dt = DateTime.make(seconds * 1000);
  return Option.isNone(dt) ? String(seconds) : DateTime.formatIso(dt.value).replace(/\.000Z$/, "Z");
};

/** Percent-encodes everything but RFC 3986 unreserved characters. */
export const urlEncode = (value: string): string => {
  let out = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-_.~]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
};

type JsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

const sortValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, inner]) => inner !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, inner]) => [key, sortValue(inner)]));
  }
  return value;
};

/**
 * JSON with object keys sorted at every depth: the Rust hub builds these bodies with
 * `serde_json::Value`, whose map is a `BTreeMap`.
 */
export const sortedJson = (value: unknown): string => JSON.stringify(sortValue(value));

export const isJsonObject = (value: unknown): value is { [key: string]: JsonValue } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export type { JsonValue };
