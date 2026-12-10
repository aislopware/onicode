import type { DeviceCapabilities } from "@onicode/devicefarm-contracts/domain";
import {
  hasCapability,
  hasNoCapabilities,
  parseDeviceKind,
} from "@onicode/devicefarm-contracts/domain";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";

import type { DevEntry } from "./model.ts";
import { eqIgnoreAsciiCase } from "./util.ts";

export const TOMBSTONE_SECS = 24 * 3600;
const U32_MAX = 0xffff_ffff;

export interface Affinity {
  readonly principal: string;
  readonly device_id: string;
  readonly last_used: number;
  readonly uses: number;
}

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Picks one of `free`. Sticky: the device `me` used most recently (ties to the smaller id).
 * Otherwise the device least recently used by anyone else, then the least used, then by id.
 */
export const choose = (
  free: ReadonlyArray<string>,
  history: ReadonlyArray<Affinity>,
  me: string,
  sticky: boolean,
): readonly [deviceId: string, stickyHit: boolean] | undefined => {
  const mine = new Map<string, number>();
  const others = new Map<string, number>();
  const uses = new Map<string, number>();
  for (const row of history) {
    uses.set(row.device_id, (uses.get(row.device_id) ?? 0) + row.uses);
    const target = row.principal === me ? mine : others;
    target.set(row.device_id, Math.max(target.get(row.device_id) ?? 0, row.last_used));
  }
  if (sticky) {
    let best: readonly [number, string] | undefined;
    for (const device of free) {
      const lastUsed = mine.get(device);
      if (lastUsed === undefined) continue;
      if (
        best === undefined ||
        lastUsed > best[0] ||
        (lastUsed === best[0] && compareStrings(device, best[1]) < 0)
      ) {
        best = [lastUsed, device];
      }
    }
    if (best !== undefined) return [best[1], true];
  }
  const sorted = [...free].sort((left, right) => {
    const byOthers = (others.get(left) ?? 0) - (others.get(right) ?? 0);
    if (byOthers !== 0) return byOthers;
    const byUses = (uses.get(left) ?? 0) - (uses.get(right) ?? 0);
    return byUses !== 0 ? byUses : compareStrings(left, right);
  });
  const first = sorted[0];
  return first === undefined ? undefined : [first, false];
};

type Version = readonly [number, number, number];

/** The first dotted numeric run, e.g. `iOS 18.5` → `[18, 5, 0]` with depth 2. */
export const parseVersionTuple = (
  text: string,
): readonly [major: number, minor: number, patch: number, depth: number] | undefined => {
  const start = text.search(/[0-9]/);
  if (start < 0) return undefined;
  const tail = text.slice(start);
  const end = tail.search(/[^0-9.]/);
  const run = (end < 0 ? tail : tail.slice(0, end)).replace(/\.+$/, "");
  const parts = run.split(".").filter((part) => part !== "");
  const parsePart = (part: string | undefined) => {
    if (part === undefined) return undefined;
    const value = Number(part);
    return Number.isSafeInteger(value) && value <= U32_MAX ? value : undefined;
  };
  const major = parsePart(parts[0]);
  if (major === undefined) return undefined;
  const minor = parsePart(parts[1]);
  const patch = parsePart(parts[2]);
  const depth = 1 + (minor === undefined ? 0 : 1) + (patch === undefined ? 0 : 1);
  return [major, minor ?? 0, patch ?? 0, depth];
};

export const osMajor = (version: string): number => parseVersionTuple(version)?.[0] ?? 0;

const compareVersions = (left: Version, right: Version): number => {
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

const upperBound = (major: number, minor: number, patch: number, depth: number): Version =>
  depth === 1
    ? [major, U32_MAX, U32_MAX]
    : depth === 2
      ? [major, minor, U32_MAX]
      : [major, minor, patch];

const splitOnce = (text: string, separator: string): readonly [string, string] | undefined => {
  const index = text.indexOf(separator);
  return index < 0 ? undefined : [text.slice(0, index), text.slice(index + separator.length)];
};

/**
 * Matches an OS version against a selector. Comma-separated clauses are ANDed: a prefix
 * (`18`, `18.5`), a comparator (`>=17`, `<=19`, `>17.2`, `<19`, `=18.5`, `==18.5`) or a range
 * (`17..19` is `>=17, <19`; `17..=19` is `>=17, <=19`).
 */
export const osMatches = (actual: string, expression: string): boolean => {
  const parsed = parseVersionTuple(actual);
  if (parsed === undefined) return false;
  const [amaj, amin, apat] = parsed;
  const av: Version = [amaj, amin, apat];
  for (const rawClause of expression.split(",")) {
    const clause = rawClause.trim();
    if (clause === "") continue;
    let matched: boolean;
    const inclusive = splitOnce(clause, "..=");
    const exclusive = inclusive === undefined ? splitOnce(clause, "..") : undefined;
    if (inclusive !== undefined) {
      const lo = parseVersionTuple(inclusive[0]);
      const hi = parseVersionTuple(inclusive[1]);
      matched =
        lo !== undefined &&
        hi !== undefined &&
        compareVersions(av, [lo[0], lo[1], lo[2]]) >= 0 &&
        compareVersions(av, upperBound(hi[0], hi[1], hi[2], hi[3])) <= 0;
    } else if (exclusive !== undefined) {
      const lo = parseVersionTuple(exclusive[0]);
      const hi = parseVersionTuple(exclusive[1]);
      matched =
        lo !== undefined &&
        hi !== undefined &&
        compareVersions(av, [lo[0], lo[1], lo[2]]) >= 0 &&
        compareVersions(av, [hi[0], hi[1], hi[2]]) < 0;
    } else if (clause.startsWith(">=")) {
      const v = parseVersionTuple(clause.slice(2));
      matched = v !== undefined && compareVersions(av, [v[0], v[1], v[2]]) >= 0;
    } else if (clause.startsWith("<=")) {
      const v = parseVersionTuple(clause.slice(2));
      matched = v !== undefined && compareVersions(av, upperBound(v[0], v[1], v[2], v[3])) <= 0;
    } else if (clause.startsWith(">")) {
      const v = parseVersionTuple(clause.slice(1));
      matched = v !== undefined && compareVersions(av, [v[0], v[1], v[2]]) > 0;
    } else if (clause.startsWith("<")) {
      const v = parseVersionTuple(clause.slice(1));
      matched = v !== undefined && compareVersions(av, [v[0], v[1], v[2]]) < 0;
    } else {
      const clean = clause.startsWith("==")
        ? clause.slice(2)
        : clause.startsWith("=")
          ? clause.slice(1)
          : clause;
      const v = parseVersionTuple(clean);
      matched =
        v !== undefined &&
        (v[3] === 1
          ? amaj === v[0]
          : v[3] === 2
            ? amaj === v[0] && amin === v[1]
            : compareVersions(av, [v[0], v[1], v[2]]) === 0);
    }
    if (!matched) return false;
  }
  return true;
};

/** `undefined` when `id` is a valid custom lease id, else the 400 message. */
export const validateLeaseId = (id: string): string | undefined => {
  if (id.length === 0 || new TextEncoder().encode(id).length > 128) {
    return "lease_id must be 1..=128 characters";
  }
  if (!/^[A-Za-z0-9\-_.]+$/.test(id)) {
    return "lease_id may contain only ASCII letters, digits, '-', '_' and '.'";
  }
  return undefined;
};

/** Device capabilities with the defaults older agents imply, plus agent-level agent-device. */
export const effectiveCapabilities = (
  device: DevEntry,
  agentCapabilities: DeviceCapabilities | undefined,
): DeviceCapabilities => {
  const own = device.info.capabilities;
  const base = hasNoCapabilities(own)
    ? { ...own, adb: device.info.platform === "android", screenshot: true }
    : own;
  return agentCapabilities?.agent_device === true ? { ...base, agent_device: true } : base;
};

/** Why `device` cannot serve `request` right now, or `undefined` when it is eligible and free. */
export const refusalReason = (
  device: DevEntry,
  agentCapabilities: DeviceCapabilities | undefined,
  drainedAgents: ReadonlySet<string>,
  busy: ReadonlyMap<string, string>,
  request: LeaseRequest,
): string | undefined => {
  const info = device.info;
  if (!device.online) return "offline";
  if (device.disabled) return "disabled";
  switch (info.state) {
    case "ready":
      break;
    case "stopped":
      if (info.kind !== "virtual") return "stopped";
      break;
    case "unavailable":
      return info.detail ?? "unavailable";
  }
  if (request.platform !== null && !eqIgnoreAsciiCase(request.platform, info.platform)) {
    return `platform ${info.platform}`;
  }
  if (request.kind !== null && parseDeviceKind(request.kind) !== info.kind) {
    return `kind ${info.kind}`;
  }
  if (
    request.class !== null &&
    !(info.class !== undefined && eqIgnoreAsciiCase(info.class, request.class))
  ) {
    return `class ${info.class ?? "unspecified"}`;
  }
  if (
    request.device !== null &&
    request.device !== info.id &&
    request.device !== info.serial &&
    request.device !== info.name
  ) {
    return "different device";
  }
  if (
    request.exclude_devices.some(
      (excluded) => excluded === info.id || excluded === info.serial || excluded === info.name,
    )
  ) {
    return "excluded by request";
  }
  if (request.model !== null) {
    const needle = request.model.toLowerCase();
    if (!info.model.toLowerCase().includes(needle) && !info.name.toLowerCase().includes(needle)) {
      return `model ${info.model}`;
    }
  }
  if (request.min_os !== null && osMajor(info.os_version) < request.min_os) {
    return `os ${info.os_version} < ${request.min_os}`;
  }
  if (request.os !== null && !osMatches(info.os_version, request.os)) {
    return `os ${info.os_version} != ${request.os}`;
  }
  if (request.image_tag !== null) {
    const tag = request.image_tag;
    const prop = info.props.image_tag;
    const hasProp = prop !== undefined && eqIgnoreAsciiCase(prop, tag);
    const hasTag = info.tags.some((candidate) => eqIgnoreAsciiCase(candidate, tag));
    if (!hasProp && !hasTag) return `missing image_tag ${tag}`;
  }
  if (request.agent_device && request.device === null) {
    if (!effectiveCapabilities(device, agentCapabilities).agent_device) {
      return "missing capability agent-device";
    }
  }
  if (request.requires.length > 0) {
    const caps = effectiveCapabilities(device, agentCapabilities);
    for (const need of request.requires) {
      const capOk = hasCapability(caps, need);
      const tagOk = info.tags.some((tag) => eqIgnoreAsciiCase(tag, need));
      const driverOk = info.driver !== undefined && eqIgnoreAsciiCase(info.driver, need);
      if (!capOk && !tagOk && !driverOk) return `missing requirement ${need}`;
    }
  }
  if (drainedAgents.has(device.agent)) return `agent '${device.agent}' is drained`;
  const holder = busy.get(info.id);
  if (holder !== undefined) return `leased by ${holder}`;
  return undefined;
};
