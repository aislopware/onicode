// The app icon's sunset colours and dither, shared by the brand export. Colours are packed for a
// little-endian `Uint32Array` over RGBA bytes; 0 is transparent.

type Oklch = readonly [number, number, number];
type Rgb = readonly [number, number, number];

const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((row) => row.map((value) => (value + 0.5) / 16));

/** The 4×4 ordered-dither threshold at a pixel, in (0, 1). */
export const oniBayer = (x: number, y: number) => BAYER[y & 3]![x & 3]!;

function oklchToRgb([lightness, chroma, hue]: Oklch): Rgb {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channel = (value: number) =>
    Math.round(
      255 *
        Math.max(
          0,
          Math.min(1, value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055),
        ),
    );
  return [
    channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export const packRgb = ([r, g, b]: Rgb) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
// A high-key sunset, coral to apricot. The sky stays mid-light where the white oni stands in front
// of it: a pale horizon would swallow the mark.
const SKY_KEYS: ReadonlyArray<Oklch> = [
  [0.66, 0.17, 8],
  [0.71, 0.16, 22],
  [0.76, 0.15, 38],
  [0.81, 0.13, 55],
  [0.86, 0.11, 72],
];

export function oniSkyBands(count: number): Rgb[] {
  return Array.from({ length: count }, (_, index) => {
    const position = (index / (count - 1)) * 4;
    const key = Math.min(3, Math.floor(position));
    const from = SKY_KEYS[key]!;
    const to = SKY_KEYS[key + 1]!;
    const amount = position - key;
    return oklchToRgb([
      from[0] + (to[0] - from[0]) * amount,
      from[1] + (to[1] - from[1]) * amount,
      from[2] + (to[2] - from[2]) * amount,
    ]);
  });
}

export const ONI_SCENE_COLORS = {
  white: [255, 255, 255],
  ink: oklchToRgb([0.25, 0.06, 340]),
  // A backlit silhouette: any red gate sinks into the red hill it stands on.
  torii: oklchToRgb([0.33, 0.1, 355]),
  ridge: oklchToRgb([0.71, 0.11, 348]),
  ridgeFar: oklchToRgb([0.64, 0.15, 2]),
  hill: oklchToRgb([0.56, 0.18, 10]),
  rim: oklchToRgb([0.66, 0.17, 15]),
  mountain: [oklchToRgb([0.75, 0.08, 338]), oklchToRgb([0.66, 0.1, 312])],
  snow: [oklchToRgb([0.99, 0.01, 90]), oklchToRgb([0.92, 0.04, 40])],
  sun: oklchToRgb([0.98, 0.05, 95]),
  halo: oklchToRgb([0.92, 0.1, 85]),
} as const satisfies Record<string, Rgb | ReadonlyArray<Rgb>>;
