import {
  moonPhaseAt,
  seededRandom,
  skyBodyAt,
  skyEventSeconds,
  skyPaletteAt,
  type SkyColor,
  type SkyEvent,
  type SkyPalette,
  type SolarHours,
} from "./sky";
import type { SkyAtmosphere } from "./skyWeatherModel";

export const SKY_HEIGHT = 104;
const HORIZON = 64;
const SUN_CLIMB = 16;
const BODY_RADIUS = 5;
const DOT_PITCH = 2.5;
const IDLE_FRAMES_PER_SECOND = 1;
const DOT_SCREEN_BUCKETS = 16;
const DOT_BUCKET_STYLES = Array.from(
  { length: DOT_SCREEN_BUCKETS },
  (_, index) =>
    `rgb(255 255 255 / ${(0.08 + 0.18 * ((index + 0.5) / DOT_SCREEN_BUCKETS)).toFixed(3)})`,
);
const LIGHTNING_SLOT_SECONDS = 16;
const LIGHTNING_DURATION_SECONDS = 0.42;

export interface SkyScene {
  readonly width: number;
  readonly dark: boolean;
  readonly hour: number;
  readonly epochMs: number;
  readonly atmosphere: SkyAtmosphere;
  readonly still?: boolean | undefined;
}

type Painter = CanvasRenderingContext2D;
type Fill = Painter["fillStyle"];

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const round3 = (value: number) => Math.round(value * 1000) / 1000;

const oklch = (lightness: number, chroma: number, hue: number, alpha = 1) =>
  `oklch(${lightness} ${chroma} ${hue} / ${alpha})`;

function mixHue(hue: number, target: number, amount: number): number {
  const norm = ((hue % 360) + 360) % 360;
  const diff = ((target - norm + 540) % 360) - 180;
  return (((norm + diff * amount) % 360) + 360) % 360;
}

const solarOf = (atmosphere: SkyAtmosphere): SolarHours => ({
  sunriseHour: atmosphere.sunriseHour,
  sunsetHour: atmosphere.sunsetHour,
  polarMode: atmosphere.polarMode,
});

/**
 * Applies weather mood to the time-of-day OKLCH palette while preserving chromatic richness
 * and luminous horizon contrast so overcast, rain, fog, and storm skies remain a clear focal
 * accent instead of sinking into the dark or light sidebar surface.
 */
export function weatherPaletteAt(hour: number, atmosphere: SkyAtmosphere): SkyPalette {
  const base = skyPaletteAt(hour, solarOf(atmosphere));
  if (
    !atmosphere.live &&
    atmosphere.gloom === 0 &&
    atmosphere.fog === 0 &&
    atmosphere.chill === 0 &&
    atmosphere.rain === 0 &&
    atmosphere.snow === 0 &&
    !atmosphere.thunder
  ) {
    return base;
  }

  const gloom = clamp(atmosphere.gloom, 0, 1);
  const chill = clamp(atmosphere.chill, 0, 1);
  const fog = clamp(atmosphere.fog, 0, 1);
  const rain = clamp(atmosphere.rain, 0, 1);
  const weatherHue = atmosphere.thunder
    ? 268
    : rain > 0.2
      ? base.night > 0.5
        ? 256
        : 243
      : base.night > 0.5
        ? 260
        : 248;

  const sky: SkyColor[] = base.sky.map(([lightness, chroma, hue], stopIndex) => {
    const upperWeight = 1 - stopIndex / 4;
    const chromaRetention = 1 - 0.34 * gloom - 0.16 * fog;
    const minChroma = atmosphere.thunder
      ? 0.085
      : rain > 0.15
        ? 0.078
        : atmosphere.snow > 0.15
          ? 0.085
          : 0.065 * gloom;
    let nextChroma = Math.max(chroma * chromaRetention, minChroma * (0.72 + 0.38 * upperWeight));
    if (atmosphere.snow > 0.1) {
      nextChroma = Math.max(nextChroma, 0.075 + 0.035 * upperWeight);
    }

    const hueBlend = gloom * (0.35 + 0.35 * upperWeight);
    let nextHue = mixHue(hue, weatherHue, hueBlend);
    if (chill > 0) {
      nextHue = mixHue(nextHue, 236, chill * (0.32 * upperWeight + 0.14) * (1 - base.night * 0.45));
    }

    let nextLightness =
      lightness * (1 - (0.16 * upperWeight + 0.05) * gloom * (1 - base.night * 0.6));
    if (atmosphere.thunder) {
      const stormFloor = [0.22, 0.27, 0.34, 0.44, 0.54][stopIndex] ?? 0.3;
      nextLightness = Math.max(nextLightness, stormFloor);
    } else if (rain > 0.2) {
      const rainFloor = [0.24, 0.31, 0.4, 0.52, 0.62][stopIndex] ?? 0.35;
      nextLightness = Math.max(nextLightness, rainFloor * (1 - base.night * 0.38));
    }

    if (fog > 0) {
      const fogTarget = base.night > 0.5 ? 0.38 : 0.7;
      nextLightness += (fogTarget - nextLightness) * fog * (0.16 + 0.36 * (1 - upperWeight));
    }

    if (atmosphere.snow > 0 && stopIndex >= 2) {
      nextLightness = Math.min(
        0.86,
        nextLightness + (0.04 + 0.04 * (stopIndex - 2)) * atmosphere.snow * (1 - base.night * 0.55),
      );
    }

    return [clamp(nextLightness, 0.14, 0.89), clamp(nextChroma, 0.04, 0.22), nextHue];
  });

  const [ridgeL, ridgeC, ridgeH] = base.farRidge;
  let farL = ridgeL * (1 - 0.1 * gloom * (1 - base.night * 0.55));
  if (atmosphere.thunder) farL = Math.max(0.24, farL);
  if (fog > 0) {
    const fogRidge = base.night > 0.5 ? 0.32 : 0.52;
    farL += (fogRidge - farL) * fog * 0.38;
  }
  const farC = Math.max(ridgeC * (1 - 0.28 * gloom) * (1 - 0.2 * fog), 0.075);
  const farH = mixHue(mixHue(ridgeH, weatherHue, gloom * 0.5), 238, chill * 0.3);

  return {
    sky,
    farRidge: [clamp(farL, 0.18, 0.62), clamp(farC, 0.05, 0.17), farH],
    night: base.night,
  };
}

// On a light sidebar the whole picture is lifted so dark skies never sit like a hole, while moody
// overcast/fog states keep slightly more body so the white foreground ridge cuts crisply against them.
const lifted = (scene: SkyScene, lightness: number) => {
  if (scene.dark) return lightness;
  const moodWeight = clamp(scene.atmosphere.gloom * 0.65 + scene.atmosphere.fog * 0.6, 0, 1);
  const baseLift = lightness * 0.6 + 0.33;
  const moodLift = lightness * 0.56 + 0.25;
  return baseLift + (moodLift - baseLift) * moodWeight;
};

const paint = (scene: SkyScene, [lightness, chroma, hue]: SkyColor, alpha = 1) =>
  oklch(lifted(scene, lightness), chroma, hue, alpha);

const farRidgeAt = (x: number) =>
  HORIZON - 9 * Math.sin(x / 31 + 1.1) - 5 * Math.sin(x / 12.5 + 0.3) - 3 * Math.sin(x / 5.7);

const nearRidgeAt = (x: number) =>
  HORIZON + 12 - 7 * Math.sin(x / 44 + 4.2) - 3 * Math.sin(x / 15 + 1);

interface CachedRidgePaths {
  readonly width: number;
  readonly farClip: Path2D;
  readonly farFill: Path2D;
  readonly farStroke: Path2D;
  readonly nearFill: Path2D;
}

let cachedRidgePaths: CachedRidgePaths | null = null;

function ridgePathsFor(width: number): CachedRidgePaths | null {
  if (typeof Path2D === "undefined") return null;
  if (cachedRidgePaths !== null && cachedRidgePaths.width === width) return cachedRidgePaths;
  const farClip = new Path2D();
  farClip.moveTo(0, 0);
  farClip.lineTo(width, 0);
  for (let x = width; x >= 0; x--) farClip.lineTo(x, farRidgeAt(x));
  farClip.closePath();

  const farFill = new Path2D();
  farFill.moveTo(0, SKY_HEIGHT);
  for (let x = 0; x <= width; x++) farFill.lineTo(x, farRidgeAt(x));
  farFill.lineTo(width, SKY_HEIGHT);
  farFill.closePath();

  const farStroke = new Path2D();
  for (let x = 0; x <= width; x++) {
    const y = farRidgeAt(x);
    if (x === 0) farStroke.moveTo(x, y);
    else farStroke.lineTo(x, y);
  }

  const nearFill = new Path2D();
  nearFill.moveTo(0, SKY_HEIGHT);
  for (let x = 0; x <= width; x++) nearFill.lineTo(x, nearRidgeAt(x));
  nearFill.lineTo(width, SKY_HEIGHT);
  nearFill.closePath();

  cachedRidgePaths = { width, farClip, farFill, farStroke, nearFill };
  return cachedRidgePaths;
}

function traceRidge(painter: Painter, width: number, ridgeAt: (x: number) => number) {
  painter.beginPath();
  painter.moveTo(0, SKY_HEIGHT);
  for (let x = 0; x <= width; x++) painter.lineTo(x, ridgeAt(x));
  painter.lineTo(width, SKY_HEIGHT);
  painter.closePath();
}

function glow(
  painter: Painter,
  x: number,
  y: number,
  radiusX: number,
  radiusY: number,
  core: string,
  middle: string,
) {
  painter.save();
  painter.translate(x, y);
  painter.scale(radiusX, radiusY);
  const gradient = painter.createRadialGradient(0, 0, 0, 0, 0, 1);
  gradient.addColorStop(0, core);
  gradient.addColorStop(0.5, middle);
  gradient.addColorStop(1, "transparent");
  painter.fillStyle = gradient;
  painter.fillRect(-1, -1, 2, 2);
  painter.restore();
}

const SUN_HALO = BODY_RADIUS * 3.2;
const MOON_HALO = BODY_RADIUS * 4;

function bodyOf(scene: SkyScene) {
  const { sun, progress } = skyBodyAt(scene.hour, solarOf(scene.atmosphere));
  const elevation = Math.sin(Math.PI * progress);
  return {
    sun,
    elevation,
    x: 16 + progress * (scene.width - 32),
    y: HORIZON + 5 - elevation * (SUN_CLIMB + 5),
    reach: (sun ? SUN_HALO : MOON_HALO) + DOT_PITCH,
  };
}

export function bodyVisibilityOf(atmosphere: SkyAtmosphere): number {
  if (!atmosphere.live) return 1;
  return clamp(
    1 -
      Math.max(0, atmosphere.cloudCover - 0.35) * 1.25 -
      atmosphere.fog * 0.65 -
      atmosphere.rain * 0.88 -
      (atmosphere.thunder ? 1 : 0),
    0,
    1,
  );
}

function paintSunGlow(painter: Painter, x: number, elevation: number, visibility: number) {
  const low = 1 - elevation;
  glow(
    painter,
    x,
    HORIZON + 4,
    70 + 40 * low,
    26 + 16 * low,
    oklch(0.93, 0.11, 70, (0.3 + 0.5 * low) * visibility),
    oklch(0.8, 0.16, 40, (0.08 + 0.26 * low) * visibility),
  );
}

function paintSun(painter: Painter, x: number, y: number, elevation: number, visibility: number) {
  glow(
    painter,
    x,
    y,
    SUN_HALO,
    SUN_HALO,
    oklch(0.98, 0.05, 95, 0.55 * visibility),
    oklch(0.95, 0.08, 80, 0.16 * visibility),
  );
  if (visibility <= 0.16) return;
  const discAlpha = clamp((visibility - 0.12) / 0.55, 0, 1);
  painter.fillStyle = oklch(
    0.82 + 0.16 * elevation,
    0.16 - 0.1 * elevation,
    50 + 45 * elevation,
    discAlpha,
  );
  painter.beginPath();
  painter.arc(x, y, BODY_RADIUS, 0, Math.PI * 2);
  painter.fill();
}

function paintMoon(painter: Painter, x: number, y: number, phase: number, visibility: number) {
  glow(
    painter,
    x,
    y,
    MOON_HALO,
    MOON_HALO,
    oklch(0.9, 0.04, 250, 0.3 * visibility),
    oklch(0.8, 0.06, 255, 0.1 * visibility),
  );
  if (visibility <= 0.16) return;
  const discAlpha = clamp((visibility - 0.12) / 0.55, 0, 1);
  const radius = BODY_RADIUS * 0.9;
  // 1 at new moon, -1 at full: how far the shadow's edge bulges across the disc.
  const terminator = Math.cos(2 * Math.PI * phase);
  painter.save();
  painter.globalAlpha = discAlpha;
  painter.translate(x, y);
  if (phase >= 0.5) painter.scale(-1, 1);
  painter.fillStyle = oklch(0.95, 0.02, 95, 0.13);
  painter.beginPath();
  painter.arc(0, 0, radius, 0, Math.PI * 2);
  painter.fill();
  painter.fillStyle = oklch(0.96, 0.03, 95);
  painter.beginPath();
  painter.arc(0, 0, radius, -Math.PI / 2, Math.PI / 2);
  if (terminator > 0) {
    painter.ellipse(0, 0, radius * terminator, radius, 0, Math.PI / 2, -Math.PI / 2, true);
  } else {
    painter.ellipse(0, 0, -radius * terminator, radius, 0, Math.PI / 2, (3 * Math.PI) / 2);
  }
  painter.fill();
  painter.restore();
}

function paintSunshowerRainbow(painter: Painter, scene: SkyScene, alpha: number) {
  if (alpha <= 0.02) return;
  const cx = scene.width * 0.68;
  const cy = HORIZON + 18;
  const bands: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.74, 0.17, 25, 43],
    [0.82, 0.16, 85, 41.2],
    [0.78, 0.15, 150, 39.4],
    [0.72, 0.15, 230, 37.6],
    [0.66, 0.15, 295, 35.8],
  ];
  painter.save();
  for (const [lightness, chroma, hue, radius] of bands) {
    const gradient = painter.createLinearGradient(cx - radius, cy - radius, cx + radius, cy);
    const tint = oklch(
      scene.dark ? lightness : Math.min(0.84, lightness * 0.76 + 0.12),
      chroma,
      hue,
      alpha * (scene.dark ? 0.42 : 0.36),
    );
    gradient.addColorStop(0, "transparent");
    gradient.addColorStop(0.24, tint);
    gradient.addColorStop(0.76, tint);
    gradient.addColorStop(1, "transparent");
    painter.strokeStyle = gradient;
    painter.lineWidth = 2;
    painter.beginPath();
    painter.arc(cx, cy, radius, Math.PI * 1.06, Math.PI * 1.9);
    painter.stroke();
  }
  painter.restore();
}

/** A screen of white dots, larger where the picture under them is brighter. */
function paintDotScreen(
  painter: Painter,
  width: number,
  bounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
) {
  const pixelsPerPoint = painter.canvas.width / width;
  const minX = Math.max(0, bounds?.minX ?? 0);
  const maxX = Math.min(width, bounds?.maxX ?? width);
  const minY = Math.max(0, bounds?.minY ?? 0);
  const maxY = Math.min(SKY_HEIGHT, bounds?.maxY ?? SKY_HEIGHT);
  const pxStart = Math.max(0, Math.floor(minX * pixelsPerPoint));
  const pyStart = Math.max(0, Math.floor(minY * pixelsPerPoint));
  const pxWidth = Math.max(
    1,
    Math.min(painter.canvas.width - pxStart, Math.ceil(maxX * pixelsPerPoint) - pxStart),
  );
  const pyHeight = Math.max(
    1,
    Math.min(painter.canvas.height - pyStart, Math.ceil(maxY * pixelsPerPoint) - pyStart),
  );
  const picture = painter.getImageData(pxStart, pyStart, pxWidth, pyHeight);
  const buckets: Array<Array<number>> = Array.from({ length: DOT_SCREEN_BUCKETS }, () => []);
  const firstY =
    DOT_PITCH / 2 + Math.max(0, Math.floor((minY - DOT_PITCH / 2) / DOT_PITCH)) * DOT_PITCH;
  const firstX =
    DOT_PITCH / 2 + Math.max(0, Math.floor((minX - DOT_PITCH / 2) / DOT_PITCH)) * DOT_PITCH;
  for (let y = firstY; y < maxY; y += DOT_PITCH) {
    const py = Math.min(pyHeight - 1, Math.max(0, Math.floor(y * pixelsPerPoint) - pyStart));
    const rowOffset = py * picture.width;
    for (let x = firstX; x < maxX; x += DOT_PITCH) {
      const px = Math.min(pxWidth - 1, Math.max(0, Math.floor(x * pixelsPerPoint) - pxStart));
      const pixel = (rowOffset + px) * 4;
      const brightness =
        ((picture.data[pixel] ?? 0) * 0.3 +
          (picture.data[pixel + 1] ?? 0) * 0.59 +
          (picture.data[pixel + 2] ?? 0) * 0.11) /
        255;
      const bucket = Math.min(
        DOT_SCREEN_BUCKETS - 1,
        Math.max(0, Math.floor(brightness * DOT_SCREEN_BUCKETS)),
      );
      const radius = (0.25 + 0.75 * brightness) * DOT_PITCH * 0.42;
      buckets[bucket]!.push(x, y, radius);
    }
  }
  for (let bucket = 0; bucket < DOT_SCREEN_BUCKETS; bucket++) {
    const dots = buckets[bucket]!;
    if (dots.length === 0) continue;
    painter.fillStyle = DOT_BUCKET_STYLES[bucket]!;
    painter.beginPath();
    for (let i = 0; i < dots.length; i += 3) {
      const x = dots[i]!;
      const y = dots[i + 1]!;
      const r = dots[i + 2]!;
      painter.moveTo(x + r, y);
      painter.arc(x, y, r, 0, Math.PI * 2);
    }
    painter.fill();
  }
}

/** Stable key segment for backdrop cache invalidation when atmosphere changes. */
export function skyAtmosphereBackdropKey(atmosphere: SkyAtmosphere): string {
  const round = (value: number) => Math.round(value * 20);
  const rise = atmosphere.sunriseHour !== null ? Math.round(atmosphere.sunriseHour * 10) : -1;
  const set = atmosphere.sunsetHour !== null ? Math.round(atmosphere.sunsetHour * 10) : -1;
  return [
    atmosphere.live ? 1 : 0,
    atmosphere.condition,
    round(atmosphere.cloudCover),
    round(atmosphere.fog),
    round(atmosphere.rain),
    round(atmosphere.snow),
    round(atmosphere.gloom),
    round(atmosphere.chill),
    atmosphere.thunder ? 1 : 0,
    rise,
    set,
    atmosphere.polarMode ?? "",
    atmosphere.utcOffsetSeconds ?? "",
  ].join(":");
}

/**
 * Colours for controls that sit on the scene, as CSS custom properties: a disc in the far ridge's
 * tone, and the sun's or moon's light with a dark ink for the control under the pointer.
 */
export function skyControlColors(scene: SkyScene): Record<string, string> {
  const palette = weatherPaletteAt(scene.hour, scene.atmosphere);
  const [ridgeLightness, ridgeChroma, ridgeHue] = palette.farRidge;
  const [topLightness, topChroma, topHue] = palette.sky[0] ?? palette.farRidge;
  const sun = skyBodyAt(scene.hour, solarOf(scene.atmosphere)).sun;
  // At night the ridge is as dark as the sky behind the controls, so the disc steps away from it.
  const nightStep = palette.night * (scene.dark ? 0.08 : -0.04);
  const discLightness = clamp(
    lifted(scene, ridgeLightness) - (scene.dark ? 0 : 0.06) + nightStep,
    0.2,
    scene.dark ? 0.48 : 0.52,
  );
  return {
    "--sky-ridge": oklch(round3(discLightness), round3(ridgeChroma), round3(ridgeHue), 0.92),
    "--sky-body": sun ? oklch(0.93, 0.11, 80) : oklch(0.95, 0.03, 95),
    "--sky-body-glow": sun ? oklch(0.9, 0.14, 70, 0.7) : oklch(0.9, 0.05, 250, 0.6),
    "--sky-ink": oklch(
      round3(Math.min(0.32, lifted(scene, topLightness) * 0.75)),
      round3(Math.min(0.12, topChroma)),
      round3(topHue),
    ),
  };
}

function paintBackdrop(
  painter: Painter,
  scene: SkyScene,
  withBody: boolean,
  dotBounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
) {
  const { atmosphere } = scene;
  const palette = weatherPaletteAt(scene.hour, atmosphere);
  const sky = painter.createLinearGradient(0, 0, 0, HORIZON + 10);
  const stops = [0, 0.4, 0.68, 0.88, 1];
  palette.sky.forEach((color, index) => sky.addColorStop(stops[index] ?? 1, paint(scene, color)));
  painter.fillStyle = sky;
  painter.fillRect(0, 0, scene.width, SKY_HEIGHT);

  // Charged atmospheric horizon glow in rain/storms so moody skies stay luminous and sculpted.
  if (atmosphere.thunder) {
    glow(
      painter,
      scene.width * 0.55,
      HORIZON + 2,
      scene.width * 0.55,
      28,
      oklch(scene.dark ? 0.68 : 0.74, 0.14, 272, scene.dark ? 0.34 : 0.24),
      oklch(scene.dark ? 0.52 : 0.64, 0.12, 265, scene.dark ? 0.14 : 0.1),
    );
  } else if (atmosphere.rain > 0.3) {
    glow(
      painter,
      scene.width * 0.48,
      HORIZON + 4,
      scene.width * 0.58,
      26,
      oklch(scene.dark ? 0.72 : 0.78, 0.1, 232, (scene.dark ? 0.26 : 0.2) * atmosphere.rain),
      oklch(scene.dark ? 0.58 : 0.68, 0.09, 240, (scene.dark ? 0.1 : 0.08) * atmosphere.rain),
    );
  }

  const body = bodyOf(scene);
  const visibility = bodyVisibilityOf(atmosphere);
  if (body.sun && visibility > 0.04) paintSunGlow(painter, body.x, body.elevation, visibility);
  if (withBody && visibility > 0.04) {
    if (body.sun) paintSun(painter, body.x, body.y, body.elevation, visibility);
    else paintMoon(painter, body.x, body.y, moonPhaseAt(scene.epochMs), visibility);
  }

  if (
    body.sun &&
    body.elevation > 0.12 &&
    atmosphere.rain > 0.08 &&
    atmosphere.rain < 0.65 &&
    atmosphere.cloudCover < 0.78
  ) {
    const rainbowAlpha =
      clamp((0.78 - atmosphere.cloudCover) * 2.2, 0, 1) * clamp(atmosphere.rain * 2.5, 0, 1);
    paintSunshowerRainbow(painter, scene, rainbowAlpha);
  }

  const [ridgeLightness, ridgeChroma, ridgeHue] = palette.farRidge;
  const cachedPaths = ridgePathsFor(scene.width);
  painter.fillStyle = oklch(
    lifted(scene, ridgeLightness) - (scene.dark ? 0 : 0.06),
    ridgeChroma,
    ridgeHue,
  );
  if (cachedPaths) {
    painter.fill(cachedPaths.farFill);
  } else {
    traceRidge(painter, scene.width, farRidgeAt);
    painter.fill();
  }

  // Subtle ridge contour highlight: frost rim in snow, crisp silver-indigo sheen in rain/storm.
  if (atmosphere.snow > 0.1 || atmosphere.rain > 0.35 || atmosphere.thunder) {
    painter.save();
    if (atmosphere.snow > 0.1) {
      painter.strokeStyle = scene.dark
        ? oklch(0.94, 0.03, 232, 0.3 + 0.38 * atmosphere.snow)
        : oklch(0.99, 0.015, 232, 0.55 + 0.35 * atmosphere.snow);
      painter.lineWidth = 1.25;
    } else {
      painter.strokeStyle = scene.dark
        ? oklch(0.84, 0.07, atmosphere.thunder ? 270 : 238, 0.22 + 0.14 * atmosphere.rain)
        : oklch(0.94, 0.04, 240, 0.35);
      painter.lineWidth = 0.85;
    }
    if (cachedPaths) {
      painter.stroke(cachedPaths.farStroke);
    } else {
      painter.beginPath();
      for (let x = 0; x <= scene.width; x++) {
        const y = farRidgeAt(x);
        if (x === 0) painter.moveTo(x, y);
        else painter.lineTo(x, y);
      }
      painter.stroke();
    }
    painter.restore();
  }

  const [hazeLightness, hazeChroma, hazeHue] = palette.sky[3] ?? palette.farRidge;
  const hazeAlpha = Math.min(
    0.65,
    (scene.dark ? 0.18 : 0.26) +
      atmosphere.fog * (scene.dark ? 0.24 : 0.22) +
      atmosphere.rain * (scene.dark ? 0.14 : 0.12),
  );
  const hazeTop = HORIZON - 6 - atmosphere.fog * 8;
  const haze = painter.createLinearGradient(0, hazeTop, 0, HORIZON + 18);
  haze.addColorStop(0, "transparent");
  haze.addColorStop(1, oklch(lifted(scene, hazeLightness), hazeChroma * 0.62, hazeHue, hazeAlpha));
  painter.fillStyle = haze;
  // To the foot of the picture: the near ridge dips below where the haze stops thickening.
  painter.fillRect(0, hazeTop, scene.width, SKY_HEIGHT - hazeTop);

  paintDotScreen(painter, scene.width, dotBounds);
}

/** The part that changes at most once a minute (or on weather updates): sky, sun/moon, far ridge, haze. */
export function paintSkyBackdrop(painter: Painter, scene: SkyScene) {
  paintBackdrop(painter, scene, true);
}

/**
 * The backdrop as it would look without the sun or moon, kept only around the body. Pale shapes
 * fill their outline with it first, so they cover the body instead of fading into its light.
 */
export function paintSkyBehindBody(painter: Painter, scene: SkyScene) {
  const body = bodyOf(scene);
  const pad = DOT_PITCH * 2;
  paintBackdrop(painter, scene, false, {
    minX: body.x - body.reach - pad,
    maxX: body.x + body.reach + pad,
    minY: body.y - body.reach - pad,
    maxY: body.y + body.reach + pad,
  });
  painter.globalCompositeOperation = "destination-in";
  painter.beginPath();
  painter.arc(body.x, body.y, body.reach, 0, Math.PI * 2);
  painter.fill();
  painter.globalCompositeOperation = "source-over";
}

function paintStars(painter: Painter, scene: SkyScene, night: number, seconds: number) {
  const { atmosphere } = scene;
  const visibility = atmosphere.live
    ? night * clamp(1 - atmosphere.cloudCover * 0.9 - atmosphere.fog * 0.85 - atmosphere.rain, 0, 1)
    : night;
  if (visibility <= 0.02) return;
  const random = seededRandom(3);
  const count = Math.round((34 * scene.width) / 255);
  for (let star = 0; star < count; star++) {
    const x = random() * scene.width;
    const y = random() * random() * (HORIZON - 14);
    const radius = 0.3 + random() * 0.5;
    const twinkle = 0.7 + 0.3 * Math.sin(seconds * (0.5 + random() * 1.6) + random() * 7);
    painter.fillStyle = `rgb(255 255 255 / ${0.85 * visibility * twinkle})`;
    painter.beginPath();
    painter.arc(x, y, radius, 0, Math.PI * 2);
    painter.fill();
  }
}

function paintThunderLightning(painter: Painter, scene: SkyScene, seconds: number): number {
  if (!scene.atmosphere.thunder || scene.still) return 0;
  const slot = Math.floor(seconds / LIGHTNING_SLOT_SECONDS);
  const random = seededRandom(Math.imul(slot, 1_597_334_677) + 91);
  if (random() > 0.65) return 0;
  const offset = 2 + random() * (LIGHTNING_SLOT_SECONDS - 4);
  const age = seconds - (slot * LIGHTNING_SLOT_SECONDS + offset);
  if (age < 0 || age > LIGHTNING_DURATION_SECONDS) return 0;

  // Natural double-pulse sheet lightning: bright first flash followed by a softer re-strike.
  const firstPulse = age < 0.16 ? Math.sin((Math.PI * age) / 0.16) : 0;
  const secondPulse =
    age > 0.19 && age < LIGHTNING_DURATION_SECONDS
      ? 0.58 * Math.sin((Math.PI * (age - 0.19)) / (LIGHTNING_DURATION_SECONDS - 0.19))
      : 0;
  const strength = Math.max(firstPulse, secondPulse);
  if (strength <= 0.02) return 0;

  const lx = scene.width * (0.24 + random() * 0.52);
  const drawBolt = random() < 0.62;
  const kinkA = (random() - 0.5) * 6;
  const kinkB = (random() - 0.5) * 7;
  const kinkC = (random() - 0.5) * 8;
  const branchDir = random() < 0.5 ? 1 : -1;

  glow(
    painter,
    lx,
    22,
    120,
    48,
    oklch(0.95, 0.08, 268, (scene.dark ? 0.38 : 0.28) * strength),
    oklch(0.82, 0.12, 275, (scene.dark ? 0.16 : 0.11) * strength),
  );

  if (!drawBolt) return 18;
  const ridgeY = farRidgeAt(lx) + 3;

  painter.save();
  painter.lineCap = "round";
  painter.lineJoin = "round";

  painter.beginPath();
  painter.moveTo(lx, 13);
  painter.lineTo(lx + kinkA * 0.6, 22);
  painter.lineTo(lx + kinkB * 0.5, 29);
  painter.lineTo(lx + kinkA, 38);
  painter.lineTo(lx + kinkC * 0.7, 45);
  painter.lineTo(lx + kinkC, ridgeY);
  painter.strokeStyle = oklch(0.86, 0.13, 272, 0.42 * strength);
  painter.lineWidth = 2.8;
  painter.stroke();
  painter.strokeStyle = `rgb(255 255 255 / ${0.95 * strength})`;
  painter.lineWidth = 0.85;
  painter.stroke();

  painter.beginPath();
  painter.moveTo(lx + kinkA, 38);
  painter.lineTo(lx + kinkA + branchDir * 5.5, 45);
  painter.lineTo(lx + kinkA + branchDir * 8, 51);
  painter.strokeStyle = oklch(0.86, 0.13, 272, 0.42 * strength);
  painter.lineWidth = 1.6;
  painter.stroke();
  painter.strokeStyle = `rgb(255 255 255 / ${0.6 * strength})`;
  painter.lineWidth = 0.55;
  painter.stroke();

  painter.restore();
  return 18;
}

function paintFarWeatherPrecipitation(painter: Painter, scene: SkyScene, seconds: number) {
  const { atmosphere } = scene;
  const widthScale = scene.width / 255;

  if (atmosphere.snow > 0.04) {
    const random = seededRandom(atmosphere.seed + 101);
    const count = Math.round((12 + 30 * atmosphere.snow) * widthScale);
    const windDx = clamp(atmosphere.wind * 1.8, -14, 14);
    const fallSpeed = 7 + 5 * atmosphere.snow;
    const spanY = HORIZON + 8;
    const spanX = scene.width + 40;
    painter.beginPath();
    for (let flake = 0; flake < count; flake++) {
      const x0 = random() * spanX - 20;
      const y0 = random() * spanY;
      const phase = random() * 7;
      const speedMul = 0.75 + random() * 0.5;
      const radius = 0.5 + random() * 0.32;
      const y = ((((y0 + seconds * fallSpeed * speedMul) % spanY) + spanY) % spanY) - 4;
      const x =
        ((((x0 + seconds * windDx * speedMul + Math.sin(seconds * 1.4 + phase) * 2.2) % spanX) +
          spanX) %
          spanX) -
        20;
      painter.moveTo(x + radius, y);
      painter.arc(x, y, radius, 0, Math.PI * 2);
    }
    painter.fillStyle = scene.dark
      ? `rgb(235 247 255 / ${0.38 + 0.2 * atmosphere.snow})`
      : `rgb(255 255 255 / ${0.52 + 0.24 * atmosphere.snow})`;
    painter.fill();
  }

  if (atmosphere.rain > 0.2) {
    const random = seededRandom(atmosphere.seed + 201);
    const count = Math.round((16 + 36 * atmosphere.rain) * widthScale);
    const speed = 95 + 95 * atmosphere.rain;
    const baseLength = 5.5 + 9.5 * atmosphere.rain;
    const slant = clamp(atmosphere.wind * 0.11, -0.32, 0.32);
    const spanY = HORIZON + 20;
    const spanX = scene.width + 40;
    painter.beginPath();
    for (let drop = 0; drop < count; drop++) {
      const x0 = random() * spanX - 20;
      const y0 = random() * spanY;
      const speedMul = 0.8 + random() * 0.4;
      const length = baseLength * (0.75 + random() * 0.5);
      const y = ((((y0 + seconds * speed * speedMul) % spanY) + spanY) % spanY) - 12;
      const x = ((((x0 + seconds * speed * speedMul * slant) % spanX) + spanX) % spanX) - 20;
      painter.moveTo(x, y);
      painter.lineTo(x + length * slant, y + length);
    }
    painter.lineWidth = 0.55;
    painter.lineCap = "round";
    painter.strokeStyle = scene.dark
      ? oklch(0.9, 0.04, 232, 0.18 + 0.16 * atmosphere.rain)
      : oklch(0.28, 0.07, 248, 0.16 + 0.14 * atmosphere.rain);
    painter.stroke();
  }
}

function traceRoundedRects(painter: Painter, rects: readonly number[]) {
  painter.beginPath();
  for (let i = 0; i < rects.length; i += 5) {
    painter.roundRect(rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!, rects[i + 4]!);
  }
}

function paintClouds(
  painter: Painter,
  scene: SkyScene,
  palette: SkyPalette,
  seconds: number,
  behindBody: Fill,
) {
  const { atmosphere } = scene;
  const maxClouds = atmosphere.live ? 10 : 6;
  const cloudCount = Math.round(atmosphere.cloudCover * maxClouds * (scene.width / 255));
  if (cloudCount <= 0) return;

  const random = seededRandom(atmosphere.seed);
  const [lightness, chroma, hue] = palette.sky[4] ?? palette.farRidge;
  const shaded = atmosphere.cloudDarkness > 0.2;
  const useBehindBody = behindBody !== "transparent";
  const upperRects: number[] = [];
  const lowerRects: number[] = [];
  const rimRects: number[] = [];
  const underRects: number[] = [];

  for (let cloud = 0; cloud < cloudCount; cloud++) {
    const isDeck = atmosphere.live && atmosphere.cloudCover > 0.6 && cloud % 2 === 0;
    const length = (isDeck ? 42 : 26) + random() * (isDeck ? 62 : 46);
    const thickness = (isDeck ? 3.8 : 2.6) + random() * (isDeck ? 3.2 : 2.2);
    // Keep the middle header controls band clearer while letting overcast decks span the sky cleanly.
    const y = isDeck
      ? cloud % 4 === 0
        ? 1 + random() * 6
        : 34 + random() * 14
      : cloud % 3 === 2
        ? 3 + random() * 5
        : 40 + random() * 12;
    const speed = (isDeck ? 0.35 : 0.5 + random() * 0.9) * atmosphere.wind;
    const lap = scene.width + length + 56;
    const x = ((((random() * lap + speed * seconds) % lap) + lap) % lap) - length - 28;
    const rounding = thickness / 2;
    const target = isDeck ? upperRects : lowerRects;
    const bump1X = x + length * (0.12 + random() * 0.2);
    const bump1Len = length * (0.3 + random() * 0.25);
    const bump2X = x + length * (0.45 + random() * 0.2);
    const bump2Len = length * (0.2 + random() * 0.25);

    target.push(
      x,
      y,
      length,
      thickness,
      rounding,
      bump1X,
      y - thickness * 0.62,
      bump1Len,
      thickness,
      rounding,
      bump2X,
      y + thickness * 0.58,
      bump2Len,
      thickness,
      rounding,
    );

    if (shaded) {
      rimRects.push(bump1X, y - thickness * 0.68, bump1Len, thickness * 0.48, rounding * 0.5);
      underRects.push(
        x + length * 0.08,
        y + thickness * 0.42,
        length * 0.84,
        thickness * 0.68,
        rounding * 0.75,
      );
    }
  }

  const cloudL = scene.dark
    ? clamp(lifted(scene, lightness) + 0.14 - 0.22 * atmosphere.cloudDarkness, 0.32, 0.95)
    : clamp(lifted(scene, lightness) + 0.12 - 0.16 * atmosphere.cloudDarkness, 0.58, 0.97);
  const cloudC = Math.max(
    chroma * (0.68 - 0.25 * atmosphere.cloudDarkness),
    0.04 * atmosphere.cloudDarkness,
  );
  const cloudH = mixHue(hue, atmosphere.thunder ? 268 : 246, atmosphere.cloudDarkness * 0.55);
  const baseAlpha = 0.22 + 0.38 * (1 - palette.night * 0.5) + 0.16 * atmosphere.cloudDarkness;

  if (upperRects.length > 0) {
    traceRoundedRects(painter, upperRects);
    if (useBehindBody) {
      painter.fillStyle = behindBody;
      painter.fill();
    }
    painter.fillStyle = oklch(cloudL, cloudC, cloudH, Math.min(0.7, baseAlpha * 0.78));
    painter.fill();
  }

  if (lowerRects.length > 0) {
    traceRoundedRects(painter, lowerRects);
    if (useBehindBody) {
      painter.fillStyle = behindBody;
      painter.fill();
    }
    painter.fillStyle = oklch(
      Math.min(0.97, cloudL + 0.06),
      cloudC,
      cloudH,
      Math.min(0.8, baseAlpha),
    );
    painter.fill();
  }

  if (shaded) {
    traceRoundedRects(painter, rimRects);
    painter.fillStyle = oklch(
      Math.min(0.96, cloudL + 0.18),
      cloudC * 0.5,
      cloudH,
      (scene.dark ? 0.26 : 0.36) * atmosphere.cloudDarkness,
    );
    painter.fill();

    const underL = scene.dark ? Math.max(0.18, cloudL - 0.14) : Math.max(0.42, cloudL - 0.15);
    traceRoundedRects(painter, underRects);
    painter.fillStyle = oklch(
      underL,
      Math.max(0.06, cloudC * 0.95),
      atmosphere.thunder ? 270 : 252,
      0.28 * atmosphere.cloudDarkness,
    );
    painter.fill();
  }
}

function paintFogRibbons(painter: Painter, scene: SkyScene, palette: SkyPalette, seconds: number) {
  const { atmosphere } = scene;
  if (atmosphere.fog <= 0.25) return;
  const random = seededRandom(atmosphere.seed + 303);
  const [fogL, fogC, fogH] = palette.sky[4] ?? palette.farRidge;
  const mistL = scene.dark
    ? clamp(lifted(scene, fogL) + 0.2, 0.48, 0.85)
    : clamp(lifted(scene, fogL) + 0.08, 0.82, 0.94);
  const windSign = atmosphere.wind >= 0 ? 1 : -1;
  const windMag = clamp(Math.abs(atmosphere.wind), 0.4, 1.5);

  for (let band = 0; band < 3; band++) {
    const bandWidth = scene.width * (0.72 + random() * 0.55);
    const bandHeight = 9 + random() * 8;
    const bandY = HORIZON - 11 + band * 7.5 + random() * 2.5;
    const lap = scene.width + bandWidth + 40;
    const speed = (0.4 + band * 0.25) * windSign * windMag;
    const bandX = ((((random() * lap + speed * seconds) % lap) + lap) % lap) - bandWidth * 0.5 - 20;
    glow(
      painter,
      bandX + bandWidth * 0.5,
      bandY,
      bandWidth * 0.5,
      bandHeight,
      oklch(mistL, Math.max(0.03, fogC * 0.38), fogH, (scene.dark ? 0.3 : 0.42) * atmosphere.fog),
      oklch(mistL, Math.max(0.02, fogC * 0.28), fogH, (scene.dark ? 0.12 : 0.16) * atmosphere.fog),
    );
  }
}

function paintNearWeatherPrecipitation(
  painter: Painter,
  scene: SkyScene,
  seconds: number,
  behindBody: Fill,
): number {
  const { atmosphere } = scene;
  const widthScale = scene.width / 255;
  let wantedFps = 0;

  if (atmosphere.rain > 0.04) {
    const random = seededRandom(atmosphere.seed + 404);
    const drops = Math.round((15 + 55 * atmosphere.rain) * widthScale);
    const speed = 78 + 148 * atmosphere.rain;
    const baseLength = 5.5 + 13.5 * atmosphere.rain;
    const slant = clamp(atmosphere.wind * 0.12, -0.35, 0.35);
    const spanY = SKY_HEIGHT + 24;
    const spanX = scene.width + 50;

    painter.beginPath();
    for (let drop = 0; drop < drops; drop++) {
      const x0 = random() * spanX - 25;
      const y0 = random() * spanY;
      const speedMul = 0.82 + random() * 0.38;
      const length = baseLength * (0.72 + random() * 0.56);
      const y = ((((y0 + seconds * speed * speedMul) % spanY) + spanY) % spanY) - 16;
      const x = ((((x0 + seconds * speed * speedMul * slant) % spanX) + spanX) % spanX) - 25;
      painter.moveTo(x, y);
      painter.lineTo(x + length * slant, y + length);
    }
    painter.lineCap = "round";
    painter.lineWidth = 0.65 + 0.35 * atmosphere.rain;
    painter.strokeStyle = scene.dark
      ? oklch(0.93, 0.045, 228, 0.34 + 0.36 * atmosphere.rain)
      : oklch(0.28, 0.08, 250, 0.32 + 0.28 * atmosphere.rain);
    painter.stroke();

    // Subtle raindrop splashes along the foreground ridge crest during moderate/heavy rain.
    if (atmosphere.rain > 0.45) {
      const splashCount = Math.round((7 + 10 * atmosphere.rain) * widthScale);
      const splashRandom = seededRandom(atmosphere.seed + 455);
      painter.beginPath();
      for (let splash = 0; splash < splashCount; splash++) {
        const sx = 8 + splashRandom() * Math.max(8, scene.width - 16);
        const period = 0.55 + splashRandom() * 0.55;
        const phase = (seconds / period + splashRandom()) % 1;
        if (phase > 0.38) continue;
        const progress = phase / 0.38;
        const sy = nearRidgeAt(sx) - 0.5;
        const spread = 1.6 + progress * 2.2;
        const lift = Math.sin(progress * Math.PI) * 2.2;
        painter.moveTo(sx - spread, sy - lift);
        painter.lineTo(sx - spread * 0.5, sy - lift * 0.3);
        painter.moveTo(sx + spread, sy - lift);
        painter.lineTo(sx + spread * 0.5, sy - lift * 0.3);
      }
      painter.lineWidth = 0.65;
      painter.strokeStyle = scene.dark
        ? oklch(0.95, 0.03, 228, 0.38 * atmosphere.rain)
        : oklch(0.3, 0.07, 250, 0.28 * atmosphere.rain);
      painter.stroke();
    }

    wantedFps = Math.max(wantedFps, atmosphere.rain >= 0.55 ? 12 : 10);
  }

  if (atmosphere.snow > 0.04) {
    const random = seededRandom(atmosphere.seed + 505);
    const flakes = Math.round((16 + 40 * atmosphere.snow) * widthScale);
    const windDx = clamp(atmosphere.wind * 2.5, -18, 18);
    const fallSpeed = 11 + 8 * atmosphere.snow;
    const spanY = SKY_HEIGHT + 12;
    const spanX = scene.width + 50;
    const useBehindBody = behindBody !== "transparent";

    const softFlakes: number[] = [];
    const brightFlakes: number[] = [];
    for (let flake = 0; flake < flakes; flake++) {
      const x0 = random() * spanX - 25;
      const y0 = random() * spanY;
      const phase = random() * 7;
      const speedMul = 0.72 + random() * 0.56;
      const radius = 0.85 + random() * 0.75;
      const y = ((((y0 + seconds * fallSpeed * speedMul) % spanY) + spanY) % spanY) - 6;
      const sway = (2.2 + random() * 2.4) * Math.sin(seconds * (1.3 + random() * 0.9) + phase);
      const x = ((((x0 + seconds * windDx * speedMul + sway) % spanX) + spanX) % spanX) - 25;
      const bucket = flake % 2 === 0 ? brightFlakes : softFlakes;
      bucket.push(x, y, radius);
    }

    if (softFlakes.length > 0) {
      painter.beginPath();
      for (let i = 0; i < softFlakes.length; i += 3) {
        const x = softFlakes[i]!;
        const y = softFlakes[i + 1]!;
        const r = softFlakes[i + 2]!;
        painter.moveTo(x + r, y);
        painter.arc(x, y, r, 0, Math.PI * 2);
      }
      if (useBehindBody) {
        painter.fillStyle = behindBody;
        painter.fill();
      }
      painter.fillStyle = `rgb(255 255 255 / ${scene.dark ? 0.62 : 0.74})`;
      painter.fill();
    }

    if (brightFlakes.length > 0) {
      painter.beginPath();
      for (let i = 0; i < brightFlakes.length; i += 3) {
        const x = brightFlakes[i]!;
        const y = brightFlakes[i + 1]!;
        const r = brightFlakes[i + 2]!;
        painter.moveTo(x + r, y);
        painter.arc(x, y, r, 0, Math.PI * 2);
      }
      if (useBehindBody) {
        painter.fillStyle = behindBody;
        painter.fill();
      }
      if (!scene.dark) {
        painter.strokeStyle = oklch(0.46, 0.07, 246, 0.28);
        painter.lineWidth = 0.75;
        painter.stroke();
      }
      painter.fillStyle = `rgb(255 255 255 / ${scene.dark ? 0.94 : 0.98})`;
      painter.fill();
    }

    wantedFps = Math.max(wantedFps, 8);
  }

  return wantedFps;
}

interface LiveEvent {
  readonly scene: SkyScene;
  readonly age: number;
  readonly lasts: number;
  readonly random: () => number;
  readonly behindBody: Fill;
}

/** Paints one event's current frame and returns the frame rate it needs. */
type EventPainter = (painter: Painter, event: LiveEvent) => number;

const fadeInOut = (event: LiveEvent, seconds: number) =>
  Math.min(1, event.age / seconds, (event.lasts - event.age) / seconds);

const paintAurora: EventPainter = (painter, event) => {
  const { scene, age, random } = event;
  const strength = fadeInOut(event, 8);
  const drift = random() * 50;
  painter.globalCompositeOperation = "lighter";
  const curtains = [
    { offset: 0, hue: 160, hueSpan: 35, top: 30, length: 30, alpha: 0.5 },
    { offset: 31, hue: 290, hueSpan: 35, top: 22, length: 26, alpha: 0.3 },
  ];
  for (const curtain of curtains) {
    for (let x = 0; x < scene.width; x++) {
      const band =
        0.5 +
        0.5 *
          Math.sin(x / 23 + curtain.offset + drift + age * 0.07) *
          Math.cos(x / 57 - age * 0.05 + curtain.offset);
      const rays = 0.6 + 0.4 * Math.sin(x / 3.1 + curtain.offset * 2 + age * 0.25);
      const light = Math.max(0, band * 1.5 - 0.4) * rays * strength;
      if (light < 0.02) continue;
      const top = curtain.top + 7 * Math.sin(x / 37 + curtain.offset + age * 0.04);
      const hue = curtain.hue + curtain.hueSpan * (x / scene.width);
      const ray = painter.createLinearGradient(0, top + curtain.length, 0, top - 8);
      ray.addColorStop(0, oklch(0.85, 0.18, hue, curtain.alpha * light));
      ray.addColorStop(0.3, oklch(0.72, 0.19, hue + 12, curtain.alpha * light * 0.6));
      ray.addColorStop(1, "transparent");
      painter.fillStyle = ray;
      painter.fillRect(x, top - 8, 1.05, curtain.length + 8);
    }
  }
  painter.globalCompositeOperation = "source-over";
  return 6;
};

const paintMeteor: EventPainter = (painter, { scene, age, lasts, random }) => {
  const progress = age / lasts;
  const startX = 24 + random() * (scene.width - 85);
  const startY = 3 + random() * 14;
  const direction = random() < 0.5 ? 1 : -1;
  const angle = 0.32 + random() * 0.3;
  const travelled = 72 * (1 - (1 - progress) ** 2);
  const brightness = Math.sin(Math.PI * progress);
  const headX = startX + direction * Math.cos(angle) * travelled;
  const headY = startY + Math.sin(angle) * travelled;
  const tailX = headX - direction * Math.cos(angle) * 24 * brightness;
  const tailY = headY - Math.sin(angle) * 24 * brightness;
  const trail = painter.createLinearGradient(headX, headY, tailX, tailY);
  trail.addColorStop(0, `rgb(255 255 255 / ${brightness})`);
  trail.addColorStop(1, "rgb(255 255 255 / 0)");
  painter.strokeStyle = trail;
  painter.lineWidth = 0.9;
  painter.lineCap = "round";
  painter.beginPath();
  painter.moveTo(headX, headY);
  painter.lineTo(tailX, tailY);
  painter.stroke();
  return 30;
};

const paintSatellite: EventPainter = (painter, { scene, age, lasts, random }) => {
  const progress = age / lasts;
  const startY = 4 + random() * 8;
  const slope = (random() - 0.3) * 0.12;
  const x = -5 + (scene.width + 10) * progress;
  painter.fillStyle = `rgb(255 255 255 / ${0.85 * Math.sin(Math.PI * progress) ** 0.6})`;
  painter.beginPath();
  painter.arc(x, startY + slope * x, 0.5, 0, Math.PI * 2);
  painter.fill();
  return 8;
};

const inkOf = (scene: SkyScene) => (scene.dark ? oklch(0.1, 0.03, 280) : oklch(0.26, 0.07, 285));

const paintFlock: EventPainter = (painter, { scene, age, lasts, random }) => {
  const birds = 3 + Math.floor(random() * 6);
  const direction = random() < 0.5 ? 1 : -1;
  const startY = 45 + random() * 9;
  const speed = (scene.width + 90) / lasts;
  const leaderX = direction > 0 ? -25 + speed * age : scene.width + 25 - speed * age;
  const leaderY = startY - age * 0.35 + Math.sin(age * 0.8) * 1.2;
  painter.strokeStyle = inkOf(scene);
  painter.lineWidth = 0.75;
  painter.lineCap = "round";
  painter.lineJoin = "round";
  for (let bird = 0; bird < birds; bird++) {
    // A loose V: birds alternate sides, each pair one rank further back.
    const side = bird % 2 ? 1 : -1;
    const rank = Math.ceil(bird / 2);
    const x = leaderX - direction * rank * (5 + random()) + random() * 1.5;
    const y = leaderY + side * rank * (2.4 + random() * 0.6) + Math.sin(age * 1.3 + bird) * 0.5;
    const gliding = Math.sin(age * 0.5 + bird * 0.7) > 0.6;
    const lift = gliding ? 0.3 : Math.sin((age / 0.5) * 2 * Math.PI + bird * 0.9);
    const wing = 2.5 + random() * 0.5;
    painter.beginPath();
    painter.moveTo(x - wing, y - lift * wing * 0.7);
    painter.quadraticCurveTo(x - wing * 0.45, y - lift * wing * 0.85 - 0.5, x, y);
    painter.quadraticCurveTo(
      x + wing * 0.45,
      y - lift * wing * 0.85 - 0.5,
      x + wing,
      y - lift * wing * 0.7,
    );
    painter.stroke();
  }
  return 24;
};

const WIND_SEGMENTS = 26;

const paintWind: EventPainter = (painter, { scene, age, random, behindBody }) => {
  painter.lineCap = "round";
  for (let streak = 0; streak < 3; streak++) {
    const streakAge = age - streak * 0.4;
    const startX = -30 + random() * Math.max(40, scene.width - 145);
    const startY = 43 + random() * 14;
    const length = 130 + random() * 40;
    const wobble = random() * 6;
    const head = (streakAge / 1.6) * 1.35;
    if (streakAge < 0 || head > 1.35) continue;
    // The streak runs along a line that curls into one loop halfway.
    const pointAt = (along: number): [number, number] => {
      const loop = Math.min(1, Math.max(0, (along - 0.5) / 0.16));
      return [
        startX + length * along - 4 * Math.sin(2 * Math.PI * loop),
        startY + 2.5 * Math.sin(along * 5 + wobble) - 4 * (1 - Math.cos(2 * Math.PI * loop)),
      ];
    };
    const tail = Math.max(0, head - 0.32);
    const tip = Math.min(1, head);
    if (tip <= tail) continue;
    painter.strokeStyle = behindBody;
    painter.lineWidth = 0.85;
    painter.beginPath();
    painter.moveTo(...pointAt(tail));
    for (let along = tail; along < tip; along += 0.32 / WIND_SEGMENTS) {
      painter.lineTo(...pointAt(along));
    }
    painter.lineTo(...pointAt(tip));
    painter.stroke();
    for (let segment = 0; segment < WIND_SEGMENTS; segment++) {
      const from = head - 0.32 + (0.32 * segment) / WIND_SEGMENTS;
      const to = from + 0.32 / WIND_SEGMENTS;
      if (from < 0 || to > 1) continue;
      const fresh = segment / WIND_SEGMENTS;
      const [fromX, fromY] = pointAt(from);
      const [toX, toY] = pointAt(to);
      painter.strokeStyle = `rgb(255 255 255 / ${0.6 * fresh})`;
      painter.lineWidth = 0.35 + 0.5 * fresh;
      painter.beginPath();
      painter.moveTo(fromX, fromY);
      painter.lineTo(toX, toY);
      painter.stroke();
    }
  }
  return 30;
};

const BALLOON_HUES = [25, 255, 150, 60];

const paintBalloon: EventPainter = (painter, { scene, age, lasts, random }) => {
  const direction = random() < 0.5 ? 1 : -1;
  const travelled = ((scene.width + 24) * age) / lasts;
  const x = direction > 0 ? -12 + travelled : scene.width + 12 - travelled;
  const y = 49 + random() * 5 + Math.sin(age * 0.35) * 1.6 - age * 0.04;
  const hue = BALLOON_HUES[Math.floor(random() * BALLOON_HUES.length)] ?? 25;
  const ink = inkOf(scene);
  painter.save();
  painter.translate(x, y);
  painter.strokeStyle = ink;
  painter.lineWidth = 0.3;
  painter.beginPath();
  painter.moveTo(-1.6, 3);
  painter.lineTo(-0.7, 5.6);
  painter.moveTo(1.6, 3);
  painter.lineTo(0.7, 5.6);
  painter.stroke();
  painter.fillStyle = ink;
  painter.fillRect(-0.9, 5.4, 1.8, 1.3);
  painter.beginPath();
  painter.moveTo(0, -4.4);
  painter.bezierCurveTo(4.6, -4.4, 4.4, 1, 1.5, 3.4);
  painter.lineTo(-1.5, 3.4);
  painter.bezierCurveTo(-4.4, 1, -4.6, -4.4, 0, -4.4);
  painter.clip();
  painter.fillStyle = oklch(0.96, 0.03, 90);
  painter.fillRect(-5, -5, 10, 9);
  painter.fillStyle = oklch(0.66, 0.2, hue);
  for (const stripe of [-4.6, -1.1, 2.4]) painter.fillRect(stripe, -5, 1.75, 9);
  painter.restore();
  return 6;
};

const paintFireflies: EventPainter = (painter, event) => {
  const { scene, age, random } = event;
  const strength = fadeInOut(event, 4);
  for (let fly = 0; fly < 13; fly++) {
    const homeX = 10 + random() * (scene.width - 20);
    const homeY = HORIZON - 3 + random() * 13;
    const swayA = random() * 7;
    const swayB = random() * 7;
    const x = homeX + 6 * Math.sin(age * 0.3 + swayA) + 3 * Math.sin(age * 0.71 + swayB);
    const y = homeY + 2.5 * Math.sin(age * 0.43 + swayA + swayB);
    const pulse = Math.max(0, Math.sin(age * (0.9 + random() * 0.8) + random() * 7)) ** 2;
    const light = pulse * strength;
    if (light < 0.02) continue;
    glow(
      painter,
      x,
      y,
      4,
      4,
      oklch(0.93, 0.19, 115, 0.9 * light),
      oklch(0.86, 0.2, 120, 0.3 * light),
    );
    painter.fillStyle = oklch(0.98, 0.1, 110, light);
    painter.beginPath();
    painter.arc(x, y, 0.7, 0, Math.PI * 2);
    painter.fill();
  }
  return 10;
};

const paintDrift =
  (kind: "petals" | "leaves" | "snow"): EventPainter =>
  (painter, { scene, age, lasts, random, behindBody }) => {
    const snow = kind === "snow";
    const flakes = snow ? 46 : 16;
    const life = snow ? 9 : 7;
    for (let flake = 0; flake < flakes; flake++) {
      const flakeAge = age - random() * (lasts - life);
      const startX = random() * (scene.width + 80) - 80;
      const flutter = random() * 7;
      const size = 0.7 + random() * 0.5;
      const leafHue = 30 + random() * 45;
      if (flakeAge < 0 || flakeAge > life) continue;
      const fallen = flakeAge / life;
      const x =
        startX + (snow ? 5 : 21) * flakeAge + (snow ? 2 : 4) * Math.sin(flakeAge * 2.2 + flutter);
      const y = -3 + (HORIZON + 12) * fallen + (snow ? 0 : 3 * Math.sin(flakeAge * 1.4 + flutter));
      const alpha = Math.min(1, fallen * 6, (1 - fallen) * 4);
      if (snow) {
        painter.beginPath();
        painter.arc(x, y, size * 0.7, 0, Math.PI * 2);
        painter.fillStyle = behindBody;
        painter.fill();
        painter.fillStyle = `rgb(255 255 255 / ${0.85 * alpha})`;
        painter.fill();
        continue;
      }
      painter.save();
      painter.translate(x, y);
      painter.rotate(flakeAge * 3 + flutter);
      painter.fillStyle =
        kind === "petals"
          ? oklch(0.9, 0.08, 355, 0.95 * alpha)
          : oklch(0.72, 0.17, leafHue, 0.95 * alpha);
      painter.beginPath();
      // The short radius swings as the petal tumbles, so it reads as turning over.
      const turned = size * 0.75 * Math.abs(Math.cos(flakeAge * 2.3 + flutter)) + 0.25;
      painter.ellipse(0, 0, size * 1.5, turned, 0, 0, Math.PI * 2);
      painter.fill();
      painter.restore();
    }
    return 10;
  };

const paintLanterns: EventPainter = (painter, { scene, age, random }) => {
  for (let lantern = 0; lantern < 8; lantern++) {
    const lanternAge = age - random() * 22;
    const startX = 14 + random() * (scene.width - 28);
    const sway = random() * 7;
    const rise = 0.75 + random() * 0.4;
    if (lanternAge < 0) continue;
    const x =
      startX + scene.atmosphere.wind * 0.9 * lanternAge + 1.5 * Math.sin(lanternAge * 0.5 + sway);
    const y = HORIZON + 8 - rise * lanternAge;
    // Lanterns fade out before they reach the header's controls.
    const alpha = Math.min(1, lanternAge / 3, Math.max(0, (y - 38) / 8));
    if (alpha <= 0.01) continue;
    glow(
      painter,
      x,
      y,
      6,
      6,
      oklch(0.82, 0.17, 55, 0.55 * alpha),
      oklch(0.75, 0.18, 45, 0.16 * alpha),
    );
    painter.fillStyle = oklch(0.9, 0.14, 70, alpha);
    painter.beginPath();
    painter.roundRect(x - 1.1, y - 1.5, 2.2, 2.9, 0.7);
    painter.fill();
    painter.fillStyle = oklch(0.98, 0.07, 90, alpha);
    painter.fillRect(x - 0.5, y + 0.2, 1, 0.9);
  }
  return 8;
};

const FIREWORK_HUES = [85, 20, 200, 330, 140];
const FIREWORK_SPARKS = 24;

const paintFireworks: EventPainter = (painter, { scene, age, random }) => {
  painter.globalCompositeOperation = "lighter";
  for (let shell = 0; shell < 5; shell++) {
    const shellAge = age - (shell * 1.5 + random() * 0.5);
    const x = 16 + random() * (scene.width - 32);
    const burstY = 48 + random() * 6;
    const hue = FIREWORK_HUES[Math.floor(random() * FIREWORK_HUES.length)] ?? 85;
    const reach = 10 + random() * 4;
    const sparks = Array.from({ length: FIREWORK_SPARKS }, () => ({
      wobble: random() * 0.2,
      speed: 0.75 + random() * 0.3,
    }));
    if (shellAge < 0) continue;
    if (shellAge < 0.5) {
      const climbed = 1 - (1 - shellAge / 0.5) ** 2;
      const y = HORIZON + 4 - (HORIZON + 4 - burstY) * climbed;
      painter.strokeStyle = oklch(0.95, 0.06, 90, 0.7);
      painter.lineWidth = 0.5;
      painter.beginPath();
      painter.moveTo(x, y);
      painter.lineTo(x, y + 3);
      painter.stroke();
      continue;
    }
    const burstAge = shellAge - 0.5;
    if (burstAge > 1.7) continue;
    const radius = reach * (1 - Math.exp(-3.2 * burstAge));
    const alpha = Math.max(0, 1 - burstAge / 1.7) ** 1.4;
    const fall = 2.2 * burstAge * burstAge;
    sparks.forEach((spark, index) => {
      const angle = (index / FIREWORK_SPARKS) * 2 * Math.PI + spark.wobble;
      const sparkX = x + Math.cos(angle) * radius * spark.speed;
      const sparkY = burstY + Math.sin(angle) * radius * spark.speed + fall;
      const flicker = 0.6 + 0.4 * Math.sin(burstAge * 22 + index * 2.4);
      painter.fillStyle = oklch(0.93, 0.15, hue, alpha * flicker);
      painter.beginPath();
      painter.arc(sparkX, sparkY, 0.75, 0, Math.PI * 2);
      painter.fill();
      painter.strokeStyle = oklch(0.85, 0.18, hue, alpha * 0.5);
      painter.lineWidth = 0.45;
      painter.beginPath();
      painter.moveTo(sparkX, sparkY);
      painter.lineTo(
        sparkX - Math.cos(angle) * radius * 0.4,
        sparkY - Math.sin(angle) * radius * 0.4,
      );
      painter.stroke();
      if (index % 2 === 1) return;
      painter.fillStyle = oklch(0.96, 0.08, hue + 60, alpha * 0.9);
      painter.beginPath();
      painter.arc(
        x + Math.cos(angle + 0.13) * radius * 0.5,
        burstY + Math.sin(angle + 0.13) * radius * 0.5 + fall * 0.55,
        0.5,
        0,
        Math.PI * 2,
      );
      painter.fill();
    });
  }
  painter.globalCompositeOperation = "source-over";
  return 15;
};

/** Events that belong to the sky and are hidden by the far ridge. */
const SKY_PAINTERS: Partial<Record<SkyEvent["kind"], EventPainter>> = {
  aurora: paintAurora,
  meteor: paintMeteor,
  satellite: paintSatellite,
};

/** Events in front of the far ridge. */
const AIR_PAINTERS: Partial<Record<SkyEvent["kind"], EventPainter>> = {
  flock: paintFlock,
  wind: paintWind,
  balloon: paintBalloon,
  fireflies: paintFireflies,
  petals: paintDrift("petals"),
  leaves: paintDrift("leaves"),
  snow: paintDrift("snow"),
  lanterns: paintLanterns,
  fireworks: paintFireworks,
};

function paintEvents(
  painter: Painter,
  scene: SkyScene,
  painters: Partial<Record<SkyEvent["kind"], EventPainter>>,
  events: readonly SkyEvent[],
  epochSeconds: number,
  behindBody: Fill,
): number {
  let framesPerSecond = 0;
  for (const event of events) {
    const paintEvent = painters[event.kind];
    const age = epochSeconds - event.startedAt;
    const lasts = skyEventSeconds(event.kind);
    if (!paintEvent || age < 0 || age > lasts) continue;
    const random = seededRandom(event.seed);
    const wanted = paintEvent(painter, { scene, age, lasts, random, behindBody });
    framesPerSecond = Math.max(framesPerSecond, wanted);
  }
  return framesPerSecond;
}

/**
 * The part that moves, drawn over the backdrop: stars, weather clouds, fog, rain/snow, lightning
 * and the events in the air. It ends by cutting the near ridge out of the picture, so the sidebar
 * itself is the ground. Returns the frame rate the motion needs, 0 when nothing in the picture
 * moves. `behindBody` is a fill made from `paintSkyBehindBody`.
 */
export function paintSkyLife(
  painter: Painter,
  scene: SkyScene,
  events: readonly SkyEvent[],
  behindBody: Fill,
): number {
  const epochSeconds = scene.epochMs / 1000;
  const { atmosphere } = scene;
  const palette = weatherPaletteAt(scene.hour, atmosphere);

  const cachedPaths = ridgePathsFor(scene.width);
  painter.save();
  if (cachedPaths) {
    painter.clip(cachedPaths.farClip);
  } else {
    painter.beginPath();
    painter.moveTo(0, 0);
    painter.lineTo(scene.width, 0);
    for (let x = scene.width; x >= 0; x--) painter.lineTo(x, farRidgeAt(x));
    painter.closePath();
    painter.clip();
  }
  paintStars(painter, scene, palette.night, epochSeconds);
  const lightningFrames = paintThunderLightning(painter, scene, epochSeconds);
  const skyFrames = paintEvents(painter, scene, SKY_PAINTERS, events, epochSeconds, behindBody);
  paintFarWeatherPrecipitation(painter, scene, epochSeconds);
  paintClouds(painter, scene, palette, epochSeconds, behindBody);
  painter.restore();

  paintFogRibbons(painter, scene, palette, epochSeconds);
  const weatherFrames = paintNearWeatherPrecipitation(painter, scene, epochSeconds, behindBody);
  const airFrames = paintEvents(painter, scene, AIR_PAINTERS, events, epochSeconds, behindBody);

  painter.globalCompositeOperation = "destination-out";
  painter.fillStyle = "#000";
  if (cachedPaths) {
    painter.fill(cachedPaths.nearFill);
  } else {
    traceRidge(painter, scene.width, nearRidgeAt);
    painter.fill();
  }
  painter.globalCompositeOperation = "source-over";

  // Stars twinkle, clouds and dense fog drift, precipitation falls; a cloudless dry day holds still.
  const drifting = palette.night > 0.02 || atmosphere.cloudCover > 0.05 || atmosphere.fog > 0.25;
  return Math.max(
    drifting ? IDLE_FRAMES_PER_SECOND : 0,
    lightningFrames,
    weatherFrames,
    skyFrames,
    airFrames,
  );
}
