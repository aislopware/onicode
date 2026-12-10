// @effect-diagnostics nodeBuiltinImport:off - isIPv6 validates bracketed proxy hosts.
import * as NodeNet from "node:net";

import * as Result from "effect/Result";

/** What Chrome receives vs what logs may show. */
export interface ProxySpec {
  /** The raw value; may carry credentials, so it never reaches a log, an error or a diagnostic. */
  readonly server: string;
  /** Scheme, host and port only, with credentials replaced by a fixed marker. */
  readonly display: string;
  readonly hasCredentials: boolean;
}

const SCHEMES: ReadonlySet<string> = new Set(["http", "https", "socks4", "socks5", "quic"]);
const HOST = /^[A-Za-z0-9._-]+$/;
const PORT = /^\+?\d+$/;

const isWhitespaceOrControl = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return /\s/u.test(char) || code <= 0x1f || (code >= 0x7f && code <= 0x9f);
};

/**
 * Validates an `OBU_PROXY` value and derives its redacted display. A reason never includes any
 * byte of the input: a malformed value could hide a secret anywhere.
 */
export const parseObuProxy = (raw: string): Result.Result<ProxySpec, string> => {
  const value = raw.trim();
  if (value === "") return Result.fail("empty value");
  if ([...value].some(isWhitespaceOrControl))
    return Result.fail("contains whitespace or control characters");
  const schemeEnd = value.indexOf("://");
  const hadScheme = schemeEnd !== -1;
  const scheme = hadScheme ? value.slice(0, schemeEnd).toLowerCase() : "http";
  const rest = hadScheme ? value.slice(schemeEnd + 3) : value;
  if (!SCHEMES.has(scheme)) {
    return Result.fail("unsupported scheme (expected http, https, socks4, socks5 or quic)");
  }
  // The last '@': a password may contain one.
  const at = rest.lastIndexOf("@");
  const userinfo = at === -1 ? undefined : rest.slice(0, at);
  const hostPort = at === -1 ? rest : rest.slice(at + 1);
  if (userinfo === "") return Result.fail("empty credentials section");

  let host: string;
  let port: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return Result.fail("unterminated IPv6 literal");
    const literal = hostPort.slice(1, close);
    const after = hostPort.slice(close + 1);
    if (literal === "") return Result.fail("empty IPv6 host");
    if (!NodeNet.isIPv6(literal)) return Result.fail("invalid IPv6 host literal");
    if (after !== "" && !after.startsWith(":")) {
      return Result.fail("unexpected characters after IPv6 literal");
    }
    host = `[${literal}]`;
    port = after === "" ? undefined : after.slice(1);
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon === -1) {
      host = hostPort;
    } else {
      host = hostPort.slice(0, colon);
      port = hostPort.slice(colon + 1);
      if (port === "") return Result.fail("empty port after ':'");
    }
  }
  if (host === "") return Result.fail("empty host");
  if (!host.startsWith("[") && !HOST.test(host))
    return Result.fail("host contains unexpected characters");

  let portNumber: number | undefined;
  if (port !== undefined) {
    portNumber = PORT.test(port) ? Number(port) : Number.NaN;
    if (!Number.isInteger(portNumber) || portNumber > 65535) {
      return Result.fail("port is not a number in 1-65535");
    }
    if (portNumber === 0) return Result.fail("port 0 is not a valid proxy port");
  }
  const endpoint = portNumber === undefined ? host : `${host}:${portNumber}`;
  const display =
    (hadScheme ? `${scheme}://${endpoint}` : endpoint) +
    (userinfo === undefined ? "" : " (credentials redacted)");
  return Result.succeed({ server: value, display, hasCredentials: userinfo !== undefined });
};

/** A proxy for logs: its redacted display, or a marker when it does not parse. */
export const redactProxy = (raw: string): string => {
  const parsed = parseObuProxy(raw);
  return Result.isSuccess(parsed) ? parsed.success.display : "(unparseable, redacted)";
};

const BROWSER_CREDENTIALS_REFUSED =
  "embedded user:pass credentials are not supported for the browser (Chrome's --proxy-server cannot authenticate with them and would expose them in its command line); use an IP-allowlisted proxy endpoint, or a local forwarding proxy that adds the credentials";

/** `OBU_PROXY` for a browser launch: unset or empty is no proxy, credentials are refused. */
export const browserProxy = (
  raw: string | undefined,
): Result.Result<ProxySpec | undefined, string> => {
  if (raw === undefined || raw === "") return Result.succeed(undefined);
  const parsed = parseObuProxy(raw);
  if (Result.isFailure(parsed)) return parsed;
  return parsed.success.hasCredentials ? Result.fail(BROWSER_CREDENTIALS_REFUSED) : parsed;
};
