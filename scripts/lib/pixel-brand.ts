// The app icon's pixel art and the raster helpers the brand export shares. Colours are packed for a
// little-endian `Uint32Array` over RGBA bytes, as in `@onicode/shared/oniSplashScene`; 0 is clear.
import { ONI_MARK_ROWS } from "@onicode/shared/oniMark";
import {
  ONI_SCENE_COLORS as C,
  oniBayer,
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

const triangle = (value: number) => Math.abs((((value % 2) + 2) % 2) - 1);

export const ICON_GRID = 128;
/** Where the oni sits in the 128-px icon, and its cell size there: 62% of the tile, dead centre. */
const ICON_ONI = { x: 24, y: 30, unit: 5 } as const;

// The landscape is drawn on a 64-cell grid, 2 px per cell at full size, so it reads finer than the
// oni. Only low rolling hills sit behind the oni: a peak there would echo its horns and swallow it.
const SCENE = { crest: 50, horizon: 43 } as const;
const BANDS = 6;
const SKY = oniSkyBands(BANDS).map(packRgb);
const WHITE = packRgb(C.white);
const INK = packRgb(C.ink);
const HILLS = packRgb(C.mountain[0]);
const HILLS_EDGE = packRgb(C.snow[1]);
const RIDGE = packRgb(C.ridgeFar);
const HILL = packRgb(C.hill);
const RIM = packRgb(C.rim);
const SUN = packRgb(C.sun);
const HALO = packRgb(C.halo);
const ICON_SUN = { x: 12, y: 13.5, r: 5.7 } as const;

const groundY = (x: number) => SCENE.crest + Math.round(((x + 0.5 - 32) / 32) ** 2 * 6);
const ridgeY = (x: number) =>
  SCENE.crest - 4 - Math.round(3.5 * triangle(x * 0.057 + 0.3) + 1.2 * triangle(x * 0.155));
const hillsY = (x: number) =>
  SCENE.horizon -
  5 -
  Math.round(5 * triangle((x + 0.5) / 29 + 0.55) + 2 * triangle(x * 0.17 + 0.4));

function skyPixel(x: number, y: number, horizon: number) {
  const position = Math.max(0, Math.min(0.999, y / horizon)) * BANDS;
  const index = Math.floor(position);
  const blend = position - index;
  return SKY[
    Math.min(BANDS - 1, index + (blend > 0.65 && oniBayer(x, y) < (blend - 0.65) / 0.35 ? 1 : 0))
  ]!;
}

function oniPixel(x: number, y: number, left: number, top: number, unit: number) {
  if (x < left || y < top) return 0;
  const cell = ONI_MARK_ROWS[Math.floor((y - top) / unit)]?.[Math.floor((x - left) / unit)];
  return cell === "#" ? WHITE : cell === "e" ? INK : 0;
}

/** The landscape on its 64-cell grid. It is defined past the tile, for Android's adaptive bleed. */
function sceneCell(x: number, y: number) {
  const ground = groundY(x);
  if (y >= ground) return y === ground ? RIM : HILL;
  if (y >= ridgeY(x)) return RIDGE;
  const hills = hillsY(x);
  if (y >= hills) return y === hills ? HILLS_EDGE : HILLS;
  const fromSun = Math.hypot(x + 0.5 - ICON_SUN.x, y + 0.5 - ICON_SUN.y);
  if (fromSun <= ICON_SUN.r) return SUN;
  if (fromSun <= ICON_SUN.r + 2.5 && oniBayer(x, y) < 0.5) return HALO;
  return skyPixel(x, y, SCENE.horizon);
}

/** The oni alone on the icon's grid; clear elsewhere. */
export const iconOniPixel = (x: number, y: number) =>
  oniPixel(x, y, ICON_ONI.x, ICON_ONI.y, ICON_ONI.unit);
export const iconScenePixel = (x: number, y: number) => sceneCell(x >> 1, y >> 1);
export const iconPixel = (x: number, y: number) => iconOniPixel(x, y) || iconScenePixel(x, y);

/** The icon as an SVG: one path of horizontal runs per colour. */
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

/** 64 px: the landscape at 1 px per cell and the oni at 2. */
export const icon64 = () =>
  raster(64, 64, (x, y) => oniPixel(x, y, 16, SCENE.crest - 28, 2) || sceneCell(x, y));

// Below 64 px the hills turn to noise, so the small sizes keep the sky's bands, a strip of ground,
// a dot of sun where there is room, and the oni as large as it fits.
function smallIcon(
  size: number,
  oni: { readonly rows: ReadonlyArray<string>; readonly x: number; readonly y: number },
  crest: number,
  sun: ReadonlyArray<readonly [number, number]>,
) {
  const bands = [SKY[0]!, SKY[2]!, SKY[3]!, SKY[5]!];
  return raster(size, size, (x, y) => {
    const cell = oni.rows[y - oni.y]?.[x - oni.x];
    if (cell === "#") return WHITE;
    if (cell === "e") return INK;
    if (y >= crest) return y === crest ? RIM : HILL;
    if (y === crest - 1) return RIDGE;
    if (sun.some(([sunX, sunY]) => sunX === x && sunY === y)) return SUN;
    return bands[Math.min(3, Math.floor((y / (crest - 1)) * 4))]!;
  });
}

const SMALL_SUN = [
  [5, 4],
  [4, 5],
  [5, 5],
  [6, 5],
  [5, 6],
] as const;
export const icon32 = () => smallIcon(32, { rows: ONI_MARK_ROWS, x: 8, y: 9 }, 23, SMALL_SUN);
export const icon24 = () => smallIcon(24, { rows: ONI_MARK_ROWS, x: 4, y: 6 }, 20, []);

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
export const icon16 = () => smallIcon(16, { rows: MICRO_ROWS, x: 2, y: 4 }, 14, []);

/** The mark on a clear canvas, `unit` pixels per cell, centred. Eyes are inked or left as holes. */
export function markRaster(size: number, unit: number, eyes: "ink" | "hole", body = WHITE) {
  const left = Math.round((size - 16 * unit) / 2);
  const top = Math.round((size - ONI_MARK_ROWS.length * unit) / 2);
  return raster(size, size, (x, y) => {
    const cell = ONI_MARK_ROWS[Math.floor((y - top) / unit)]?.[Math.floor((x - left) / unit)];
    return cell === "#" ? body : cell === "e" && eyes === "ink" ? INK : 0;
  });
}
