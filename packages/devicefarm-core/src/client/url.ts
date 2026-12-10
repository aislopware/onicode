import * as Result from "effect/Result";

const asciiLowercase = (value: string): string =>
  value.replace(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * Split an authority into host and optional port: `"name"`, `"name:port"`, `"[v6]"`, `"[v6]:port"`.
 * IPv6 brackets stay on the host so it can be placed back into a URL.
 */
export const splitHost = (authority: string): readonly [host: string, port: string | undefined] => {
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return [authority, undefined];
    const tail = authority.slice(closeIdx + 1);
    if (tail.startsWith(":")) {
      return [authority.slice(0, closeIdx + 1), tail.slice(1)];
    }
    return [authority, undefined];
  }
  const colonIdx = authority.lastIndexOf(":");
  if (colonIdx >= 0) {
    const host = authority.slice(0, colonIdx);
    if (!host.includes(":")) {
      return [host, authority.slice(colonIdx + 1)];
    }
  }
  return [authority, undefined];
};

const parseIpv4 = (raw: string): readonly [number, number, number, number] | undefined => {
  const parts = raw.split(".");
  if (parts.length !== 4) return undefined;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    if (part.length > 1 && part.startsWith("0")) return undefined;
    const num = Number(part);
    if (num > 255) return undefined;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
};

const isValidIpv6 = (raw: string): boolean => {
  if (!raw.includes(":")) return false;
  const halves = raw.split("::");
  if (halves.length > 2) return false;
  const parseSide = (side: string, allowIpv4Tail: boolean): number | undefined => {
    if (side === "") return 0;
    const parts = side.split(":");
    let count = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        if (parseIpv4(part) === undefined) return undefined;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        count += 1;
      } else {
        return undefined;
      }
    }
    return count;
  };
  if (halves.length === 1) {
    return parseSide(halves[0]!, true) === 8;
  }
  const left = parseSide(halves[0]!, false);
  const right = parseSide(halves[1]!, true);
  return left !== undefined && right !== undefined && left + right < 8;
};

const isIpv6Loopback = (raw: string): boolean => {
  const lower = asciiLowercase(raw);
  if (lower === "::1") return true;
  if (lower.startsWith("::ffff:")) {
    const v4 = parseIpv4(lower.slice("::ffff:".length));
    return v4 !== undefined && v4[0] === 127;
  }
  const expanded = lower.split(":");
  if (expanded.length === 8) {
    for (let i = 0; i < 7; i++) {
      if (!/^0{1,4}$/.test(expanded[i]!)) return false;
    }
    return /^0{0,3}1$/.test(expanded[7]!);
  }
  return false;
};

export const isLoopbackUrl = (url: string): boolean => {
  let rest = url;
  const lowerPrefix = asciiLowercase(url);
  for (const prefix of ["http://", "https://", "ws://", "wss://"]) {
    if (lowerPrefix.startsWith(prefix)) {
      rest = url.slice(prefix.length);
      break;
    }
  }
  const slashIdx = rest.indexOf("/");
  const authorityRaw = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const atIdx = authorityRaw.lastIndexOf("@");
  const authority = atIdx >= 0 ? authorityRaw.slice(atIdx + 1) : authorityRaw;
  const [host] = splitHost(authority);
  const low = asciiLowercase(host);
  return low === "127.0.0.1" || low === "localhost" || low === "[::1]" || low === "::1";
};

export const isBridgeAdbTarget = (serial: string): boolean => serial.includes(":");

export const normalizeHubUrl = (raw: string): Result.Result<string, string> => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Result.fail("hub URL cannot be empty");
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return Result.fail(`hub URL \`${trimmed}\` must not contain whitespace or control characters`);
  }
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) {
    return Result.fail(`hub URL \`${trimmed}\` must start with \`http://\` or \`https://\``);
  }
  const scheme = asciiLowercase(trimmed.slice(0, schemeIdx));
  if (scheme !== "http" && scheme !== "https") {
    return Result.fail(`hub URL \`${trimmed}\` must use \`http://\` or \`https://\``);
  }
  const rest = trimmed.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const pathTail = slashIdx >= 0 ? rest.slice(slashIdx) : "";
  if (authority.length === 0) {
    return Result.fail(`hub URL \`${trimmed}\` is missing a host`);
  }
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const [host, port] = splitHost(hostPort);
  if (host.length === 0 || host === "[]") {
    return Result.fail(`hub URL \`${trimmed}\` is missing a host`);
  }
  if (host.startsWith("[") && !host.endsWith("]")) {
    return Result.fail(`hub URL \`${trimmed}\` has an unterminated IPv6 literal`);
  }
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host)) {
    return Result.fail(`hub URL \`${trimmed}\` has an invalid host \`${host}\``);
  }
  if (port !== undefined) {
    if (!/^\d+$/.test(port)) {
      return Result.fail(`hub URL \`${trimmed}\` has an invalid port \`${port}\``);
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
      return Result.fail(`hub URL \`${trimmed}\` has an invalid port \`${port}\``);
    }
  }
  const cleanPath = pathTail.replace(/\/+$/, "");
  return Result.succeed(`${scheme}://${authority}${cleanPath}`);
};

export const canonicalUrlForMatch = (url: string): string => {
  const normalized = normalizeHubUrl(url);
  return Result.isSuccess(normalized) ? normalized.success : url.trim().replace(/\/+$/, "");
};

export const validateHubName = (name: string): Result.Result<string, string> => {
  if (name.length === 0 || name.length > 48) {
    return Result.fail(`hub profile name \`${name}\` must be 1..=48 characters`);
  }
  if (asciiLowercase(name) === "local") {
    return Result.fail("hub profile name `local` is reserved for the embedded local daemon");
  }
  if (name === "." || name === ".." || name.includes("..")) {
    return Result.fail(`hub profile name \`${name}\` must not contain \`..\``);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return Result.fail(
      `hub profile name \`${name}\` may only contain ASCII letters, digits, \`.\`, \`_\`, and \`-\``,
    );
  }
  return Result.succeed(name);
};

export const deriveHubName = (url: string): string => {
  const trimmed = url.trim();
  const schemeIdx = trimmed.indexOf("://");
  const rest = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const [host] = splitHost(hostPort);
  const bare = host.replace(/^\[+/, "").replace(/\]+$/, "");

  const ipv4 = parseIpv4(bare);
  let rawLabel: string;
  if (ipv4 !== undefined) {
    rawLabel = ipv4[0] === 127 ? "loopback" : bare.replaceAll(".", "-");
  } else if (isValidIpv6(bare)) {
    rawLabel = isIpv6Loopback(bare) ? "loopback" : bare.replace(/[.:]/g, "-");
  } else {
    const dotIdx = bare.indexOf(".");
    rawLabel = dotIdx >= 0 ? bare.slice(0, dotIdx) : bare;
  }

  let clean = "";
  let lastDash = false;
  for (const ch of rawLabel) {
    const low = asciiLowercase(ch);
    if (/^[a-z0-9_]$/.test(low)) {
      clean += low;
      lastDash = false;
    } else if (!lastDash && clean.length > 0) {
      clean += "-";
      lastDash = true;
    }
    if (clean.length >= 48) break;
  }
  clean = clean.replace(/^-+/, "").replace(/-+$/, "");
  if (clean.length === 0) return "hub";
  if (clean === "local") return "local-hub";
  return clean;
};

/**
 * Upgrade proxy-downgraded `http://` / `ws://` access URLs when the client reaches the same hub
 * over `https://` and the returned URL targets the same host with no port or port 80.
 */
export const normalizeProxyUrl = (clientBase: string, returned: string): string => {
  const baseTrimmed = clientBase.trim().replace(/\/+$/, "");
  if (!asciiLowercase(baseTrimmed).startsWith("https://")) {
    return returned;
  }
  const baseRest = baseTrimmed.slice("https://".length);
  const baseSlashIdx = baseRest.indexOf("/");
  const baseAuthority = baseSlashIdx >= 0 ? baseRest.slice(0, baseSlashIdx) : baseRest;
  const [baseHost] = splitHost(baseAuthority);
  if (baseHost.length === 0) return returned;

  const retTrimmed = returned.trim();
  const retLow = asciiLowercase(retTrimmed);
  let targetScheme: "https" | "wss";
  let retRest: string;
  if (retLow.startsWith("http://")) {
    targetScheme = "https";
    retRest = retTrimmed.slice("http://".length);
  } else if (retLow.startsWith("ws://")) {
    targetScheme = "wss";
    retRest = retTrimmed.slice("ws://".length);
  } else {
    return returned;
  }

  const tailMatch = /[/?#]/.exec(retRest);
  const splitIdx = tailMatch === null ? retRest.length : tailMatch.index;
  const retAuthority = retRest.slice(0, splitIdx);
  const retTail = retRest.slice(splitIdx);
  const [retHost, retPort] = splitHost(retAuthority);
  if (
    asciiLowercase(retHost) !== asciiLowercase(baseHost) ||
    (retPort !== undefined && retPort !== "80")
  ) {
    return returned;
  }
  return `${targetScheme}://${baseAuthority}${retTail}`;
};

export const urlencode = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let out = "";
  for (const byte of bytes) {
    const isUnreserved =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e;
    out += isUnreserved
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
};

export const parseRangeSecs = (spec: string): Result.Result<number, string> => {
  const s = spec.trim();
  if (s.length === 0) {
    return Result.fail("empty duration range");
  }
  let numStr: string;
  let mult: number;
  if (s.endsWith("d")) {
    numStr = s.slice(0, -1);
    mult = 86_400;
  } else if (s.endsWith("h")) {
    numStr = s.slice(0, -1);
    mult = 3_600;
  } else if (s.endsWith("m")) {
    numStr = s.slice(0, -1);
    mult = 60;
  } else if (s.endsWith("s")) {
    numStr = s.slice(0, -1);
    mult = 1;
  } else {
    return Result.fail(`invalid range \`${spec}\` (expected e.g. 24h, 7d, 30d)`);
  }
  if (!/^-?\d+$/.test(numStr)) {
    return Result.fail(`invalid number in range \`${spec}\``);
  }
  const n = Number(numStr);
  if (!Number.isSafeInteger(n)) {
    return Result.fail(`range \`${spec}\` overflows`);
  }
  if (n <= 0) {
    return Result.fail(`range \`${spec}\` must be positive`);
  }
  const total = n * mult;
  if (!Number.isSafeInteger(total)) {
    return Result.fail(`range \`${spec}\` overflows`);
  }
  return Result.succeed(total);
};

export const nonEmptyTrimmed = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const REQUESTER_ENV_VARS = [
  "FARM_AGENT_ID",
  "ONICODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_SESSION_ID",
  "PI_SESSION_ID",
] as const;

export const resolveRequester = (
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  fallbackPid: number,
): string => {
  const explicit = nonEmptyTrimmed(flag);
  if (explicit !== undefined) return explicit;
  for (const key of REQUESTER_ENV_VARS) {
    const val = nonEmptyTrimmed(env[key]);
    if (val !== undefined) return val;
  }
  return `pid:${fallbackPid}`;
};

export const resolveRunId = (
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const explicit = nonEmptyTrimmed(flag);
  if (explicit !== undefined) return explicit;
  const farmRun = nonEmptyTrimmed(env.FARM_RUN_ID);
  if (farmRun !== undefined) return farmRun;
  const ghRun = nonEmptyTrimmed(env.GITHUB_RUN_ID);
  if (ghRun !== undefined) {
    const attempt = nonEmptyTrimmed(env.GITHUB_RUN_ATTEMPT);
    return attempt !== undefined ? `${ghRun}-${attempt}` : ghRun;
  }
  return nonEmptyTrimmed(env.CI_PIPELINE_ID);
};
