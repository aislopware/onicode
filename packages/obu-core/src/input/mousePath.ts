import type { BehavioralProfile } from "../core/Behavior.ts";
import type { RngState } from "../core/Rng.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface BoundingBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PathPoint {
  readonly x: number;
  readonly y: number;
  readonly delayMs: number;
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

export const snapPoint = (x: number, y: number): Point => ({
  x: Math.round(x),
  y: Math.round(y),
});

export const gaussian = (rng: RngState): number => {
  const u1 = Math.max(1e-12, rng.uniform());
  const u2 = rng.uniform();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
};

export const logNormalMs = (
  rng: RngState,
  meanMs: number,
  sigma: number,
  minMs: number,
  maxMs: number,
): number => {
  const sampled = meanMs * Math.exp(gaussian(rng) * sigma);
  return Math.round(clamp(sampled, minMs, maxMs));
};

export const boundedClickPoint = (
  rng: RngState,
  box: BoundingBox,
  clickPrecision: number,
): Point => {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  if (box.width <= 4 || box.height <= 4) return snapPoint(cx, cy);
  const spreadX = Math.min(box.width * 0.22, clickPrecision * 2.2);
  const spreadY = Math.min(box.height * 0.22, clickPrecision * 2.2);
  const insetX = Math.min(box.width * 0.15, Math.max(2, box.width * 0.1));
  const insetY = Math.min(box.height * 0.15, Math.max(2, box.height * 0.1));
  const x = clamp(cx + gaussian(rng) * spreadX, box.x + insetX, box.x + box.width - insetX);
  const y = clamp(cy + gaussian(rng) * spreadY, box.y + insetY, box.y + box.height - insetY);
  return snapPoint(x, y);
};

export const clickTargetOf = (
  rng: RngState,
  x: number,
  y: number,
  bounds: BoundingBox | undefined,
  clickPrecision: number,
): Point =>
  bounds === undefined ? snapPoint(x, y) : boundedClickPoint(rng, bounds, clickPrecision);

const minJerk = (t: number): number => {
  const t2 = t * t;
  const t3 = t2 * t;
  return t3 * (10 - 15 * t + 6 * t2);
};

const cubicBezier = (p0: number, p1: number, p2: number, p3: number, t: number): number => {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
};

export const generateMousePath = (
  rng: RngState,
  profile: BehavioralProfile,
  from: Point,
  to: Point,
): ReadonlyArray<PathPoint> => {
  const start = snapPoint(from.x, from.y);
  const end = snapPoint(to.x, to.y);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return [];

  const steps = clamp(Math.round(dist / 22), 4, 34);
  const ux = dx / dist;
  const uy = dy / dist;
  const px = -uy;
  const py = ux;

  const side = rng.uniform() < 0.5 ? -1 : 1;
  const curveAmp = dist * profile.curveFactor * (0.5 + rng.uniform() * 0.8) * side;
  const c1Frac = 0.25 + rng.uniform() * 0.15;
  const c2Frac = 0.65 + rng.uniform() * 0.15;

  const overshoot = dist > 80 && rng.uniform() < 0.35;
  const overshootPx = overshoot
    ? rng.range(profile.overshootMin, Math.max(profile.overshootMin, profile.overshootMax))
    : 0;
  const aimX = end.x + ux * overshootPx;
  const aimY = end.y + uy * overshootPx;

  const cp1x = start.x + (aimX - start.x) * c1Frac + px * curveAmp;
  const cp1y = start.y + (aimY - start.y) * c1Frac + py * curveAmp;
  const cp2x = start.x + (aimX - start.x) * c2Frac + px * (curveAmp * 0.45);
  const cp2y = start.y + (aimY - start.y) * c2Frac + py * (curveAmp * 0.45);

  const totalDurationMs = clamp(Math.round(90 + Math.sqrt(dist) * 14 + rng.range(0, 45)), 65, 520);
  const points: Array<PathPoint> = [];

  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    const eased = minJerk(frac);
    const isLastMain = i === steps;
    const jitter = isLastMain ? 0 : Math.sin(Math.PI * frac) * 0.8;
    const rawX = cubicBezier(start.x, cp1x, cp2x, aimX, eased) + gaussian(rng) * jitter;
    const rawY = cubicBezier(start.y, cp1y, cp2y, aimY, eased) + gaussian(rng) * jitter;
    const pt = isLastMain && !overshoot ? end : snapPoint(rawX, rawY);
    const speedFactor = 0.75 + Math.abs(0.5 - frac);
    const delayMs = Math.max(3, Math.round((totalDurationMs / steps) * speedFactor));
    points.push({ x: pt.x, y: pt.y, delayMs });
  }

  if (overshoot) {
    const corrSteps = rng.range(2, 4);
    const overPt = points[points.length - 1] ?? { x: aimX, y: aimY, delayMs: 8 };
    for (let j = 1; j <= corrSteps; j += 1) {
      const f = minJerk(j / corrSteps);
      const pt =
        j === corrSteps
          ? end
          : snapPoint(overPt.x + (end.x - overPt.x) * f, overPt.y + (end.y - overPt.y) * f);
      points.push({ x: pt.x, y: pt.y, delayMs: rng.range(8, 16) });
    }
  }

  return points;
};

export const typingCadenceMs = (
  rng: RngState,
  profile: BehavioralProfile,
  ch: string,
  prevCh: string | undefined,
): number => {
  let mean = profile.typingMeanMs;
  if (ch === " " || ch === "\n" || ch === "." || ch === "," || ch === "!" || ch === "?") {
    mean *= 1.15;
  } else if (prevCh !== undefined && prevCh === ch) {
    mean *= 0.85;
  }
  return logNormalMs(rng, mean, profile.typingSigma, 18, 260);
};

export const actionGapMs = (rng: RngState, profile: BehavioralProfile): number =>
  logNormalMs(rng, profile.actionGapMeanMs, profile.actionGapSigma, 120, 1200);

export const pickStartPoint = (rng: RngState, width = 1280, height = 720): Point =>
  snapPoint(
    rng.range(Math.round(width * 0.2), Math.round(width * 0.8)),
    rng.range(Math.round(height * 0.2), Math.round(height * 0.8)),
  );
