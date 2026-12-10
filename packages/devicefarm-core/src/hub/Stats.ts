import type { Platform } from "@onicode/devicefarm-contracts/domain";
import type {
  DeviceUsage,
  PrincipalUsage,
  Usage,
  UsagePoint,
} from "@onicode/devicefarm-contracts/views";

/** A lease as analytics sees it. */
export interface Span {
  readonly device_id: string;
  readonly principal: string;
  readonly principal_kind: string;
  readonly created_at: number;
  readonly ended_at: number | null;
  readonly sticky_hit: number;
  readonly end_reason: string | null;
}

/** At most this many points per series; wider windows get wider buckets. */
export const MAX_POINTS = 500;

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);
const floorDiv = (a: number, b: number) => Math.floor(a / b);
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The bucket for a window: the asked one, widened to keep `MAX_POINTS`, at least a minute. */
export const bucketFor = (from: number, to: number, asked: number | undefined): number => {
  const span = Math.max(to - from, 1);
  const auto =
    span <= 6 * 3600 ? 300 : span <= 2 * 86400 ? 3600 : span <= 31 * 86400 ? 6 * 3600 : 86400;
  return Math.max(asked ?? auto, 60, ceilDiv(span, MAX_POINTS));
};

/** Usage of the window `[from, to)`. Active leases count up to `now`. */
export const usage = (
  spans: ReadonlyArray<Span>,
  platforms: ReadonlyMap<string, Platform>,
  from: number,
  to: number,
  askedBucket: number,
  now: number,
): Usage => {
  const bucket = Math.max(askedBucket, 1);
  const first = floorDiv(from, bucket) * bucket;
  const points = ceilDiv(Math.max(to - first, 0), bucket);
  const series: Array<{ t: number; android: number; ios: number }> = Array.from(
    { length: points },
    (_, index) => ({ t: first + index * bucket, android: 0, ios: 0 }),
  );
  const totals = { leases: 0, seconds: 0, principals: 0, sticky_hits: 0, failed: 0 };
  const devices = new Map<string, { seconds: number; leases: number; principals: Set<string> }>();
  const holders = new Map<
    string,
    {
      kind: string;
      seconds: number;
      leases: number;
      devices: Set<string>;
      sticky_hits: number;
      last_at: number;
    }
  >();

  for (const span of spans) {
    const startedHere = span.created_at >= from && span.created_at < to;
    if (span.end_reason === "prepare-failed") {
      if (startedHere) totals.failed += 1;
      continue;
    }
    const start = Math.max(span.created_at, from);
    const end = Math.min(span.ended_at ?? now, to);
    const seconds = Math.max(end - start, 0);
    if (seconds === 0 && !startedHere) continue;
    totals.seconds += seconds;
    let device = devices.get(span.device_id);
    if (device === undefined) {
      device = { seconds: 0, leases: 0, principals: new Set() };
      devices.set(span.device_id, device);
    }
    device.seconds += seconds;
    device.principals.add(span.principal);
    let who = holders.get(span.principal);
    if (who === undefined) {
      who = {
        kind: span.principal_kind,
        seconds: 0,
        leases: 0,
        devices: new Set(),
        sticky_hits: 0,
        last_at: 0,
      };
      holders.set(span.principal, who);
    }
    who.seconds += seconds;
    who.devices.add(span.device_id);
    who.last_at = Math.max(who.last_at, Math.min(span.ended_at ?? now, now));
    if (startedHere) {
      totals.leases += 1;
      device.leases += 1;
      who.leases += 1;
      if (span.sticky_hit !== 0) {
        totals.sticky_hits += 1;
        who.sticky_hits += 1;
      }
    }

    const ios = platforms.get(span.device_id) === "ios";
    let t = start;
    while (t < end) {
      const point = series[floorDiv(t - first, bucket)];
      if (point === undefined) break;
      const upto = Math.min(point.t + bucket, end);
      if (ios) point.ios += upto - t;
      else point.android += upto - t;
      t = upto;
    }
  }
  totals.principals = holders.size;

  const deviceUsage: Array<DeviceUsage> = [...devices.entries()]
    .map(([deviceId, entry]) => ({
      device_id: deviceId,
      seconds: entry.seconds,
      leases: entry.leases,
      principals: entry.principals.size,
    }))
    .sort(
      (left, right) => right.seconds - left.seconds || compare(left.device_id, right.device_id),
    );
  const principalUsage: Array<PrincipalUsage> = [...holders.entries()]
    .map(([name, entry]) => ({
      principal: name,
      kind: entry.kind,
      seconds: entry.seconds,
      leases: entry.leases,
      devices: entry.devices.size,
      sticky_hits: entry.sticky_hits,
      last_at: entry.last_at,
    }))
    .sort(
      (left, right) => right.seconds - left.seconds || compare(left.principal, right.principal),
    );

  return {
    from,
    to,
    bucket,
    totals,
    devices: deviceUsage,
    principals: principalUsage,
    series: series satisfies ReadonlyArray<UsagePoint>,
  };
};
