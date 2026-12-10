import * as HostProcess from "@onicode/shared/HostProcess";
import * as Duration from "effect/Duration";

import type { BehavioralProfile } from "../core/Behavior.ts";
import type { LaunchFactsState } from "../core/LaunchFacts.ts";
import type { RngState } from "../core/Rng.ts";
import type { ObuEnv } from "../core/WorkerConfig.ts";
import { normalizeLocale } from "./locale.ts";

export interface PathPoint {
  readonly x: number;
  readonly y: number;
  readonly delayMs: number;
}

export interface StealthFeatureFlags {
  readonly seed: number;
  readonly noise: boolean;
  readonly rtc: boolean;
  readonly media: boolean;
  readonly perms: boolean;
  readonly spoofGl: boolean;
  readonly locale: string | undefined;
  readonly audioEnabled: boolean;
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

export const standardNormal = (rng: RngState): number => {
  const u1 = Math.max(rng.uniform(), Number.MIN_VALUE);
  const u2 = rng.uniform();
  const r = Math.sqrt(-2.0 * Math.log(u1));
  return r * Math.cos(2.0 * Math.PI * u2);
};

export const gaussian = (rng: RngState, mean: number, std: number): number =>
  mean + std * standardNormal(rng);

export const logNormalMs = (rng: RngState, meanMs: number, sigma: number): number => {
  const lnMean = Math.log(Math.max(meanMs, 1.0));
  const val = Math.exp(lnMean + sigma * standardNormal(rng));
  const cap = Math.max(meanMs * 4.5, 50.0);
  return Math.trunc(clamp(val, 10.0, cap));
};

export const logNormal = (rng: RngState, meanMs: number, sigma: number): Duration.Duration =>
  Duration.millis(logNormalMs(rng, meanMs, sigma));

export const mousePath = (
  start: readonly [number, number],
  target: readonly [number, number],
  profile: BehavioralProfile,
  rng: RngState,
): ReadonlyArray<PathPoint> => {
  const clickX = gaussian(rng, target[0], profile.clickPrecision);
  const clickY = gaussian(rng, target[1], profile.clickPrecision);
  const dx = clickX - start[0];
  const dy = clickY - start[1];
  const dist = Math.hypot(dx, dy);
  const safeDist = Math.max(dist, 1.0);
  const perpX = -dy / safeDist;
  const perpY = dx / safeDist;

  const curveAmount = Math.min(dist * profile.curveFactor, 80.0);
  const cp1Offset = gaussian(rng, 0.0, curveAmount);
  const cp2Offset = gaussian(rng, 0.0, curveAmount * 0.7);
  const cp1X = start[0] + dx * 0.3 + perpX * cp1Offset;
  const cp1Y = start[1] + dy * 0.3 + perpY * cp1Offset;
  const cp2X = start[0] + dx * 0.7 + perpX * cp2Offset;
  const cp2Y = start[1] + dy * 0.7 + perpY * cp2Offset;

  const steps = Math.trunc(clamp(Math.round(dist / 24.0), 4.0, 22.0));
  const totalMs = clamp(dist * 0.26 + 45.0, 45.0, 360.0);
  const stepMs = totalMs / steps;
  const points: Array<PathPoint> = [];

  for (let i = 1; i <= steps; i += 1) {
    const u = i / steps;
    const t = u * u * u * (10.0 - 15.0 * u + 6.0 * u * u);
    const mt = 1.0 - t;
    const x =
      mt * mt * mt * start[0] +
      3.0 * mt * mt * t * cp1X +
      3.0 * mt * t * t * cp2X +
      t * t * t * clickX;
    const y =
      mt * mt * mt * start[1] +
      3.0 * mt * mt * t * cp1Y +
      3.0 * mt * t * t * cp2Y +
      t * t * t * clickY;
    const jitter = Math.max(gaussian(rng, stepMs, stepMs * 0.15), 5.0);
    points.push({ x, y, delayMs: Math.trunc(jitter) });
  }

  if (dist >= 15.0) {
    const overshootDist = rng.range(profile.overshootMin, profile.overshootMax);
    const overX = clickX + (dx / safeDist) * overshootDist;
    const overY = clickY + (dy / safeDist) * overshootDist;
    points.push({ x: overX, y: overY, delayMs: logNormalMs(rng, 18.0, 0.35) });
    points.push({ x: clickX, y: clickY, delayMs: logNormalMs(rng, 32.0, 0.3) });
  } else {
    const last = points[points.length - 1];
    if (last !== undefined) {
      points[points.length - 1] = { ...last, delayMs: last.delayMs + logNormalMs(rng, 22.0, 0.3) };
    }
  }
  return points;
};

export const clickTarget = (path: ReadonlyArray<PathPoint>): readonly [number, number] => {
  const last = path[path.length - 1];
  return last === undefined ? [0, 0] : [last.x, last.y];
};

export const typingCadence = (
  text: string,
  profile: BehavioralProfile,
  rng: RngState,
): ReadonlyArray<number> => {
  const delays: Array<number> = [];
  for (const ch of text) {
    if (ch === " ") {
      delays.push(logNormalMs(rng, 70.0, 0.25));
    } else if (rng.uniform() < 0.012) {
      delays.push(logNormalMs(rng, 420.0, 0.4));
    } else {
      delays.push(logNormalMs(rng, profile.typingMeanMs, profile.typingSigma));
    }
  }
  return delays;
};

export const actionGapMs = (profile: BehavioralProfile, rng: RngState): number =>
  logNormalMs(rng, profile.actionGapMeanMs, profile.actionGapSigma);

const parseAudioOverride = (raw: string | undefined): boolean | undefined => {
  const value = raw?.trim().toLowerCase();
  if (value === "1" || value === "on" || value === "true" || value === "yes") return true;
  if (value === "0" || value === "off" || value === "false" || value === "no") return false;
  return undefined;
};

export const resolveStealthFlags = (input: {
  readonly seed: number;
  readonly env: ObuEnv;
  readonly facts: LaunchFactsState;
  readonly spoofGl: boolean;
  readonly mediaDevices?: number | undefined;
  readonly localeOverride?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): StealthFeatureFlags => {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  const mediaCount = input.mediaDevices ?? -1;
  const media =
    input.env.media === "patch"
      ? true
      : input.env.media === "real"
        ? false
        : platform === "darwin"
          ? mediaCount === 0
          : mediaCount <= 0;
  const perms =
    input.env.perms === "patch"
      ? true
      : input.env.perms === "real"
        ? false
        : input.facts.launchedHeadless;
  const rawLocale =
    input.localeOverride !== undefined && input.localeOverride.length > 0
      ? input.localeOverride
      : input.env.locale !== undefined && input.env.locale.length > 0
        ? input.env.locale
        : undefined;
  const locale = rawLocale === undefined ? undefined : normalizeLocale(rawLocale);
  return {
    seed: ((input.seed >>> 0) | 1) >>> 0,
    noise: input.env.noise === "1",
    rtc: input.env.proxy !== undefined && input.env.proxy.length > 0,
    media,
    perms,
    spoofGl: input.spoofGl,
    locale,
    audioEnabled: parseAudioOverride(input.env.audio) ?? false,
  };
};
