// The app icon's pixel art and the raster helpers the brand export shares. Colours are packed for a
// little-endian `Uint32Array` over RGBA bytes, as in `@onicode/shared/oniSplashScene`; 0 is clear.
import { ONI_MARK_ROWS } from "@onicode/shared/oniMark";
import {
  ONI_SCENE_COLORS as C,
  oniBayer,
  oniHash,
  oniSkyBands,
  packRgb,
} from "@onicode/shared/oniSplashScene";

export interface Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint32Array;
}

export function raster(
  width: number,
  height: number,
  pixel: (x: number, y: number) => number,
): Raster {
  const data = new Uint32Array(width * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) data[y * width + x] = pixel(x, y);
  return { width, height, data };
}

/** Nearest-neighbour upscale by a whole factor, so every source pixel stays a square. */
export const scaleRaster = (source: Raster, factor: number) =>
  raster(
    source.width * factor,
    source.height * factor,
    (x, y) => source.data[Math.floor(y / factor) * source.width + Math.floor(x / factor)]!,
  );

/** A square tile with its corners cut in pixel steps, for platforms that show icons unmasked. */
export function roundCorners(source: Raster, radius: number): Raster {
  const { width, height } = source;
  return raster(width, height, (x, y) => {
    const dx = Math.max(radius - x, x - (width - 1 - radius)) - 0.5;
    const dy = Math.max(radius - y, y - (height - 1 - radius)) - 0.5;
    return dx > 0 && dy > 0 && dx * dx + dy * dy > radius * radius
      ? 0
      : source.data[y * width + x]!;
  });
}

export const rasterBytes = (source: Raster) =>
  Buffer.from(source.data.buffer, source.data.byteOffset, source.data.byteLength);

const hex = (value: string) =>
  packRgb([
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ]);

const triangle = (value: number) => Math.abs((((value % 2) + 2) % 2) - 1);
type Rgb = readonly [number, number, number];
const mix = (from: Rgb, to: Rgb, amount: number) =>
  packRgb([
    Math.round(from[0] + (to[0] - from[0]) * amount),
    Math.round(from[1] + (to[1] - from[1]) * amount),
    Math.round(from[2] + (to[2] - from[2]) * amount),
  ]);

export const ICON_GRID = 64;
/** Where the oni sits in the 64-px icon, and its cell size there. */
export const ICON_ONI = { x: 18, y: 28, unit: 2 } as const;

const BANDS = 7;
const HORIZON = 46;
const SKY_RGB = oniSkyBands(BANDS);
const SKY = SKY_RGB.map(packRgb);
const WHITE = packRgb(C.white);
const INK = packRgb(C.ink);
const RED = packRgb(C.red);
const RIDGE = packRgb(C.ridge);
const HAZE = mix(C.ridge, SKY_RGB[BANDS - 1]!, 0.4);
const RIDGE_FAR = packRgb(C.ridgeFar);
const HILL = packRgb(C.hill);
const RIM = packRgb(C.rim);
const MOUNTAIN = C.mountain.map(packRgb);
const SNOW = C.snow.map(packRgb);
const STAR = packRgb(C.star);
const PEAK = { x: 47, y: 11, slope: 36 / 30 ** 0.85 } as const;
const SNOW_TONGUES = [0, 1, 3, 2, 0, 2, 4, 1];
const TORII = [
  "#########",
  ".#######.",
  "..#...#..",
  ".#######.",
  "..#...#..",
  "..#...#..",
  "..#...#..",
];

const nearY = (x: number) => 56 + Math.round(((x - 34) / 32) ** 2 * 6);
const ridgeFarY = (x: number) =>
  52 - Math.round(3.5 * triangle(x * 0.045 + 1.3) + triangle(x * 0.13));
const ridgeY = (x: number) =>
  47 - Math.round(5 * triangle(x * 0.03 + 0.25) + 2 * triangle(x * 0.09 + 0.9));
const peakY = (x: number) =>
  PEAK.y + Math.round(PEAK.slope * Math.max(0, Math.abs(x - PEAK.x) - 1) ** 0.85);
const TORII_X = 5;
const TORII_Y = ridgeFarY(9) - TORII.length + 1;

/** The oni alone on the icon's grid; clear elsewhere. */
export function iconOniPixel(x: number, y: number) {
  const cellX = Math.floor((x - ICON_ONI.x) / ICON_ONI.unit);
  const cellY = Math.floor((y - ICON_ONI.y) / ICON_ONI.unit);
  const cell = ONI_MARK_ROWS[cellY]?.[cellX];
  return cell === "#" ? WHITE : cell === "e" ? INK : 0;
}

/**
 * The icon's landscape. It is defined past the 64-px tile too, which is the bleed Android's
 * adaptive icon needs around the part it shows.
 */
export function iconScenePixel(x: number, y: number) {
  const ground = nearY(x);
  if (y >= ground) return y === ground ? RIM : HILL;
  if (TORII[y - TORII_Y]?.[x - TORII_X] === "#") return RED;
  if (y >= ridgeFarY(x)) return RIDGE_FAR;
  const ridge = ridgeY(x);
  if (y >= ridge) return y - ridge > 1 && oniBayer(x, y) < (y - ridge - 1) / 7 ? HAZE : RIDGE;
  const slope = peakY(x);
  if (y >= slope) {
    const depth = y - PEAK.y;
    const lit = x < PEAK.x - depth * 0.12 ? 0 : 1;
    const tongue = SNOW_TONGUES[x & 7]!;
    return y - slope < 3 + tongue && depth < 10 + tongue ? SNOW[lit]! : MOUNTAIN[lit]!;
  }
  const position = Math.max(0, Math.min(0.999, y / HORIZON)) * BANDS;
  const index = Math.floor(position);
  const blend = position - index;
  const band = Math.min(
    BANDS - 1,
    index + (blend > 0.6 && oniBayer(x, y) < (blend - 0.6) / 0.4 ? 1 : 0),
  );
  return band < 2 && oniHash(x, y) > 0.985 ? STAR : SKY[band]!;
}

export const iconPixel = (x: number, y: number) => iconOniPixel(x, y) || iconScenePixel(x, y);

/** The 64-px icon as an SVG: one path of horizontal runs per colour. */
export function iconSvg() {
  const paths = new Map<number, string>();
  for (let y = 0; y < ICON_GRID; y += 1) {
    for (let x = 0; x < ICON_GRID;) {
      const colour = iconPixel(x, y);
      let end = x + 1;
      while (end < ICON_GRID && iconPixel(end, y) === colour) end += 1;
      paths.set(colour, `${paths.get(colour) ?? ""}M${x} ${y}h${end - x}v1h${x - end}z`);
      x = end;
    }
  }
  const hexByte = (value: number) => (value & 255).toString(16).padStart(2, "0");
  const body = [...paths]
    .map(
      ([colour, d]) =>
        `<path fill="#${hexByte(colour)}${hexByte(colour >> 8)}${hexByte(colour >> 16)}" d="${d}"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_GRID} ${ICON_GRID}" shape-rendering="crispEdges">${body}</svg>`;
}

// Below 64 px the scene turns to noise, so the two small sizes are drawn by hand: the sky's bands,
// a strip of ground, and the oni as large as it fits.
const ICON_32_COLORS: Record<string, number> = {
  a: hex("#0d0216"),
  b: hex("#2a0029"),
  c: hex("#590034"),
  d: WHITE,
  e: hex("#8f0d35"),
  f: hex("#27091e"),
  g: hex("#cc5824"),
  h: hex("#1b0d21"),
  i: hex("#0b020f"),
};
const ICON_32_ROWS = [
  ...Array.from({ length: 5 }, () => "a".repeat(32)),
  ...Array.from({ length: 5 }, () => "b".repeat(32)),
  "cccccccccccccccccccccccccccccccc",
  "cccccccccccccccccccccccccccccccc",
  "cccccccccccccdccccdccccccccccccc",
  "ccccccccccccddccccddcccccccccccc",
  "cccccccccccddddddddddccccccccccc",
  "eeeeeeeeeeddddddddddddeeeeeeeeee",
  "eeeeeeeeeddddddddddddddeeeeeeeee",
  "eeeeeeeeddddddddddddddddeeeeeeee",
  "eeeeeeeedddffddddddffdddeeeeeeee",
  "eeeeeeeeddfddfddddfddfddeeeeeeee",
  "ggggggggddddddddddddddddgggggggg",
  "ggggggggddddddddddddddddgggggggg",
  "gggggggggddddddddddddddggggggggg",
  "gggggggggddddddddddddddggggggggg",
  "ggggggggggddddddddddddgggggggggg",
  "ggggggggggggddddddddgggggggggggg",
  "gggggggggghhhhhhhhhhhhhggggggggg",
  "ggggghhhhhiiiiiiiiiiiiihhhhhgggg",
  "gghhhiiiiiiiiiiiiiiiiiiiiiiihhhg",
  "hhiiiiiiiiiiiiiiiiiiiiiiiiiiiiih",
  "iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii",
  "iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii",
];
export const icon32 = () => raster(32, 32, (x, y) => ICON_32_COLORS[ICON_32_ROWS[y]![x]!]!);

// 24 px: the 32-px drawing's bands and ground, four rows each, behind the full mark.
const ICON_24_BANDS = ["a", "b", "c", "e", "g"].map((key) => ICON_32_COLORS[key]!);
export const icon24 = () =>
  raster(24, 24, (x, y) => {
    const cell = ONI_MARK_ROWS[y - 7]?.[x - 4];
    if (cell === "#") return WHITE;
    if (cell === "e") return ICON_32_COLORS.f!;
    if (y >= 21) return ICON_32_COLORS[y === 21 ? "h" : "i"]!;
    return ICON_24_BANDS[Math.min(4, y >> 2)]!;
  });

// 12 wide: closed-arc eyes do not survive under 16 px, bar eyes do.
const MICRO_ROWS = [
  "...#....#...",
  "..##....##..",
  ".##########.",
  "############",
  "###e####e###",
  "###e####e###",
  "############",
  "############",
  ".##########.",
  "..########..",
];
const ICON_16_BANDS = ["#2a0f33", "#4a1238", "#7a1d3a", "#c85a2a"].map(hex);
const ICON_16_GROUND = hex("#170a1c");
const ICON_16_EYE = hex("#2a1626");
export const icon16 = () =>
  raster(16, 16, (x, y) => {
    const cell = MICRO_ROWS[y - 4]?.[x - 2];
    if (cell === "#") return WHITE;
    if (cell === "e") return ICON_16_EYE;
    if (y >= 14) return ICON_16_GROUND;
    return ICON_16_BANDS[y < 5 ? 0 : y < 8 ? 1 : y < 11 ? 2 : 3]!;
  });

/** The mark on a clear canvas, `unit` pixels per cell, centred. Eyes are inked or left as holes. */
export function markRaster(size: number, unit: number, eyes: "ink" | "hole", body = WHITE) {
  const left = Math.round((size - 16 * unit) / 2);
  const top = Math.round((size - ONI_MARK_ROWS.length * unit) / 2);
  return raster(size, size, (x, y) => {
    const cell = ONI_MARK_ROWS[Math.floor((y - top) / unit)]?.[Math.floor((x - left) / unit)];
    return cell === "#" ? body : cell === "e" && eyes === "ink" ? INK : 0;
  });
}
