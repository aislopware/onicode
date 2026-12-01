/**
 * The splash scene: the app icon's sunset landscape at 1 px, with the oni and the wordmark on a
 * coarser grid. Pure pixel functions, so the desktop boot splash draws them on a canvas and the
 * asset export writes the mobile layers from the same code. Colours are packed for a little-endian
 * `Uint32Array` over RGBA bytes; 0 is transparent.
 */
import { ONI_MARK_HEIGHT, ONI_MARK_OPEN_ROWS, ONI_MARK_ROWS, oniWordmarkRows } from "./oniMark.ts";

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
const mixRgb = (from: Rgb, to: Rgb, amount: number): Rgb => [
  Math.round(from[0] + (to[0] - from[0]) * amount),
  Math.round(from[1] + (to[1] - from[1]) * amount),
  Math.round(from[2] + (to[2] - from[2]) * amount),
];
const color = (oklch: Oklch) => packRgb(oklchToRgb(oklch));

/** A stable pseudo-random value in [0, 1) for a pixel. */
function oniHash(x: number, y: number) {
  let n = (x * 374761393 + y * 668265263) | 0;
  // A plain multiply, not `Math.imul`: its float rounding is part of where the stars sit.
  n = (n ^ (n >> 13)) * 1274126177;
  return ((n ^ (n >> 16)) >>> 0) / 4294967296;
}
const triangle = (value: number) => Math.abs((((value % 2) + 2) % 2) - 1);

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

const C = ONI_SCENE_COLORS;
const TORII_COLOR = packRgb(C.torii);
const WHITE = packRgb(C.white);
const INK = packRgb(C.ink);
const RIDGE = packRgb(C.ridge);
const RIDGE_FAR = packRgb(C.ridgeFar);
const HILL = packRgb(C.hill);
const RIM = packRgb(C.rim);
const MOUNTAIN = C.mountain.map(packRgb);
const SNOW = C.snow.map(packRgb);
const FOREGROUND = [0, 1, 2].map((step) =>
  color([0.52 - step * 0.03, 0.17 - step * 0.01, 8 - step * 2]),
);
const FAR_PEAK = color([0.76, 0.1, 350]);
const SUN = packRgb(C.sun);
const HALO = packRgb(C.halo);
const MIST = [color([0.9, 0.07, 60]), color([0.84, 0.1, 40])];
const FIREFLY = color([0.97, 0.1, 98]);
const FIREFLY_DIM = color([0.75, 0.1, 60]);
const CREAM_RGB = oklchToRgb([0.99, 0.01, 90]);
const CREAM = packRgb(CREAM_RGB);
const MUTED_RGB = oklchToRgb([0.84, 0.06, 20]);
const MUTED = packRgb(MUTED_RGB);
// The i's dot takes the sun's yellow here: brand red vanishes into the red hill under the word.
const DOT_RGB = oklchToRgb([0.93, 0.15, 92]);
const DOT = packRgb(DOT_RGB);

const hex = (rgb: Rgb) => `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;

// What the scene blooms out of, and so the first frame every surface paints before it: the hill's
// colour. A colour of the scene's own reads as a held breath, where brand red read as loud.
const HIDDEN_RGB = C.hill;
const HIDDEN = packRgb(HIDDEN_RGB);

/** The splash's colours for surfaces that draw the first frame, the oni, or the wordmark themselves. */
export const ONI_SPLASH_COLORS = {
  hidden: hex(HIDDEN_RGB),
  eye: hex(C.ink),
  word: hex(CREAM_RGB),
  wordMuted: hex(MUTED_RGB),
  dot: hex(DOT_RGB),
} as const;

const TORII = [
  ".#############.",
  "###############",
  "..##.......##..",
  ".#############.",
  "..##.......##..",
  "..##.......##..",
  "..##.......##..",
  "..##.......##..",
  "..##.......##..",
];
const SNOW_TONGUES = [0, 1, 3, 2, 0, 2, 4, 1];

export interface OniSplashFrame {
  /** How far the scene has bloomed out of the backdrop; 9 is fully shown. */
  reveal: number;
  /** Rows the near ground and the far land still sit below their place. */
  near: number;
  rise: number;
  flies: boolean;
  hop: number;
  squash: boolean;
  open: boolean;
  wordColumns: number;
  twinkle: number;
  /** How much of the splash has dissolved, 0 to 1. */
  exit: number;
}

export const ONI_SPLASH_STEP_MS = 83;
export const ONI_SPLASH_IDLE_MS = 500;
export const ONI_SPLASH_EXIT_STEP_MS = 70;
export const ONI_SPLASH_EXIT_STEPS = 4;
/** Intro steps in which the scene blooms and settles; the oni and the word move after them. */
export const ONI_SPLASH_REVEAL_STEPS = 8;
export const ONI_SPLASH_INTRO_STEPS = 23;
export const ONI_SPLASH_NEAR_DROP = [28, 28, 24, 16, 10, 4, 2, 0] as const;
export const ONI_SPLASH_RISE_DROP = [18, 18, 13, 9, 5, 3, 1, 0] as const;
/** Units the oni leaves the ground on each hop step, and the steps on which it squashes. */
export const ONI_SPLASH_HOP = { from: 10, heights: [3, 4, 2], squashAt: [9, 13] } as const;
export const ONI_SPLASH_WORD = { from: 14, columnsPerStep: 7 } as const;
/** How wide the dithered edge of the reveal is, as a share of the reveal's reach. */
export const ONI_SPLASH_REVEAL_EDGE = 0.22;

export const oniSplashReveal = (step: number) =>
  step < 1 ? 0 : step >= ONI_SPLASH_REVEAL_STEPS ? 9 : (step / 7) * 1.25;

export const oniSplashSettled = (): OniSplashFrame => ({
  reveal: 9,
  near: 0,
  rise: 0,
  flies: true,
  hop: 0,
  squash: false,
  open: false,
  wordColumns: 999,
  twinkle: 0,
  exit: 0,
});

const last = <T>(list: ReadonlyArray<T>, index: number) => list[Math.min(index, list.length - 1)]!;

/** The intro's frame at a step; step 0 is the backdrop with the mark. Null once it is over. */
export function oniSplashIntroFrame(step: number): OniSplashFrame | null {
  if (step >= ONI_SPLASH_INTRO_STEPS) return null;
  const hopStep = step - ONI_SPLASH_HOP.from;
  const hopping = hopStep >= 0 && hopStep < ONI_SPLASH_HOP.heights.length;
  return {
    ...oniSplashSettled(),
    reveal: oniSplashReveal(step),
    near: last(ONI_SPLASH_NEAR_DROP, step),
    rise: last(ONI_SPLASH_RISE_DROP, step),
    squash: ONI_SPLASH_HOP.squashAt.some((at) => at === step),
    hop: hopping ? ONI_SPLASH_HOP.heights[hopStep]! : 0,
    open: hopping,
    wordColumns:
      step < ONI_SPLASH_WORD.from
        ? 0
        : (step - ONI_SPLASH_WORD.from + 1) * ONI_SPLASH_WORD.columnsPerStep,
    flies: step >= 16,
    twinkle: step,
  };
}

export type OniSplashLayer = "sky" | "back" | "mid" | "front";

/**
 * A scene laid out for a `width` × `height` frame, with the oni centred. `unit` is the oni's cell in
 * scene pixels. Pixels outside the frame are valid too: `extent` says how far the caller will read,
 * so the fireflies cover that area.
 */
export function createOniSplashScene(input: {
  readonly width: number;
  readonly height: number;
  readonly unit: number;
  readonly extent?: { readonly left: number; readonly right: number; readonly bottom: number };
}) {
  const { width: w, height: h, unit: u } = input;
  const tall = h > w;
  const cx = Math.floor(w / 2);
  const crest = Math.round(h / 2) + 7 * u;
  const word = oniWordmarkRows("onicode");
  const wordUnit = Math.max(1, u - 1);
  const wordWidth = word[0]!.length;
  const oniX = cx - 8 * u;
  const wordX = cx - Math.floor((wordWidth * wordUnit) / 2);
  const wordY = crest + 4 * u;
  const bandCount = tall ? 9 : 7;
  const horizon = crest - 10;
  const skyRgb = oniSkyBands(bandCount);
  const sky = skyRgb.map(packRgb);
  const haze = packRgb(mixRgb(C.ridge, skyRgb[bandCount - 1]!, 0.4));

  const nearY = (x: number) => crest + Math.round(((x - cx) / (w * 0.5)) ** 2 * (tall ? 10 : 16));
  const foregroundY = (x: number) =>
    crest + (tall ? 46 : 36) + Math.round(6 * triangle(x * 0.018 + 0.6));
  const ridgeFarY = (x: number) =>
    crest - 4 - Math.round(7 * triangle(x * 0.019 + 1.3) + 2 * triangle(x * 0.06));
  const ridgeY = (x: number) =>
    crest - 9 - Math.round(11 * triangle(x * 0.0125 + 0.25) + 4 * triangle(x * 0.041 + 0.9));
  const peak = {
    x: cx + Math.round(w * (tall ? 0.2 : 0.17)),
    y: crest - (tall ? 70 : 62),
    half: Math.round(w * (tall ? 0.62 : 0.34)),
  };
  // A lower, hazier peak on the other side balances the frame and sets the big one back.
  const far = {
    x: cx - Math.round(w * (tall ? 0.42 : 0.4)),
    y: crest - (tall ? 38 : 34),
    half: Math.round(w * (tall ? 0.4 : 0.2)),
  };
  const farSlope = (crest - far.y) / far.half ** 0.9;
  const farY = (x: number) =>
    far.y + Math.round(farSlope * Math.max(0, Math.abs(x - far.x) - 1) ** 0.9);
  const peakSlope = (crest + 4 - peak.y) / peak.half ** 0.85;
  const peakY = (x: number) =>
    peak.y + Math.round(peakSlope * Math.max(0, Math.abs(x - peak.x) - 1) ** 0.85);
  const sun = {
    x: tall ? Math.round(w * 0.23) : cx - Math.round(w * 0.2),
    y: crest - (tall ? 34 : 20),
    r: tall ? 8 : 9,
  };
  const bars = (
    [
      [0.02, 0.5, 0.3, 0],
      [0.62, 0.2, 0.26, 0],
      [0.7, 0.6, 0.16, 1],
    ] as const
  ).map(
    ([x, y, length, tone]) =>
      [Math.round(w * x), Math.round(horizon * y), Math.round(w * length), tone] as const,
  );
  const toriiWidth = TORII[0]!.length * u;
  const toriiX = cx - Math.round(w * (tall ? 0.33 : 0.36)) - (toriiWidth >> 1);
  const toriiY = nearY(toriiX + (toriiWidth >> 1)) - TORII.length * u + 1;
  const reach = Math.hypot(Math.max(cx, w - cx), h / 2);

  const extent = input.extent ?? { left: 0, right: w, bottom: h };
  const span = extent.right - extent.left;
  const inWord = (x: number, y: number) =>
    x > wordX - 6 &&
    x < wordX + wordWidth * wordUnit + 6 &&
    y > wordY - 6 &&
    y < wordY + word.length * wordUnit + 6;
  const flies: Array<readonly [number, number, number]> = [];
  const flyCount = Math.round(((tall ? 10 : 8) * span) / w);
  for (let i = 0; flies.length < flyCount && i < flyCount * 8; i += 1) {
    const x = extent.left + 4 + Math.floor(oniHash(i, 11) * (span - 8));
    const y = crest + 6 + Math.floor(oniHash(i, 23) * (extent.bottom - crest - 12));
    if (y > nearY(x) + 3 && !inWord(x, y)) flies.push([x, y, Math.floor(oniHash(i, 37) * 6)]);
  }

  function front(x: number, y: number, s: OniSplashFrame) {
    const groundY = nearY(x) + s.near;
    const depth = y - foregroundY(x) - s.near;
    if (depth >= 0) {
      const step = tall ? 26 : 18;
      const fade = depth % step > step - 4 && oniBayer(x, y) < ((depth % step) - (step - 4)) / 4;
      return FOREGROUND[Math.min(2, Math.floor(depth / step) + (fade ? 1 : 0))]!;
    }
    if (s.flies) {
      for (const [flyX, flyY, phase] of flies) {
        const beat = (s.twinkle + phase) % 6;
        const distance = Math.abs(x - flyX) + Math.abs(y - flyY - s.near - (beat > 2 ? 1 : 0));
        if (beat === 5 || distance > 1) continue;
        if (distance === 0) return beat < 3 ? FIREFLY : FIREFLY_DIM;
        if (beat < 2) return FIREFLY_DIM;
      }
    }
    if (y >= groundY) return y === groundY ? RIM : HILL;
    const cellX = Math.floor((x - toriiX) / u);
    const cellY = Math.floor((y - toriiY - s.near) / u);
    if (x >= toriiX && y >= toriiY + s.near && TORII[cellY]?.[cellX] === "#") return TORII_COLOR;
    return 0;
  }

  function mid(x: number, y: number, s: OniSplashFrame) {
    if (y >= ridgeFarY(x) + s.rise) return RIDGE_FAR;
    const top = ridgeY(x) + s.rise;
    if (y < top) return 0;
    return y - top > 2 && oniBayer(x, y) < (y - top - 2) / 10 ? haze : RIDGE;
  }

  function back(x: number, y: number, s: OniSplashFrame) {
    const top = peakY(x) + s.rise * 2;
    if (y >= top) {
      const depth = y - peak.y - s.rise * 2;
      const lit = x < peak.x - depth * 0.12 ? 0 : 1;
      const tongue = SNOW_TONGUES[x & 7]!;
      return y - top < 4 + tongue && depth < 14 + tongue ? SNOW[lit]! : MOUNTAIN[lit]!;
    }
    for (const [barX, barY, length, tone] of bars) {
      const lap = w + 40;
      const drift = (s.twinkle >> 1) * (tone ? -1 : 1);
      const along = (((x - barX - drift) % lap) + lap) % lap;
      const down = y - barY - s.rise;
      if (down >= 0 && down < (tone ? 1 : 2) && along < length) return MIST[tone]!;
    }
    if (y >= farY(x) + s.rise * 2) return FAR_PEAK;
    const fromSun = Math.hypot(x - sun.x, y - sun.y - s.rise * 2);
    if (fromSun <= sun.r + 0.3) return SUN;
    if (fromSun <= sun.r + 6 && oniBayer(x, y) < 1 - (fromSun - sun.r) / 6) return HALO;
    return 0;
  }

  function skyAt(x: number, y: number) {
    const position = Math.max(0, Math.min(0.999, y / horizon)) * bandCount;
    const index = Math.floor(position);
    const blend = position - index;
    const band = Math.min(
      bandCount - 1,
      index + (blend > 0.6 && oniBayer(x, y) < (blend - 0.6) / 0.4 ? 1 : 0),
    );
    return sky[band]!;
  }

  function oniAt(x: number, y: number, s: OniSplashFrame) {
    const rows = s.open ? ONI_MARK_OPEN_ROWS : ONI_MARK_ROWS;
    const top = crest - ONI_MARK_HEIGHT * u + ((s.squash ? 1 : 0) - s.hop) * u;
    const cellX = Math.floor((x - oniX) / u);
    const cellY = Math.floor((y - top) / u);
    if (x < oniX || y < top || cellX > 15 || cellY >= rows.length || (s.squash && cellY === 0))
      return 0;
    const cell = rows[cellY]![cellX];
    return cell === "#" ? WHITE : cell === "e" ? INK : 0;
  }

  function wordAt(x: number, y: number, s: OniSplashFrame) {
    if (x < wordX || y < wordY) return 0;
    const cellX = Math.floor((x - wordX) / wordUnit);
    const cellY = Math.floor((y - wordY) / wordUnit);
    if (cellY >= word.length || cellX >= wordWidth || cellX >= s.wordColumns) return 0;
    const cell = word[cellY]![cellX];
    return cell === "#" ? CREAM : cell === "m" ? MUTED : cell === "d" ? DOT : 0;
  }

  // The reveal and the dissolve step in 2-px cells so they read as one material with the mark.
  const hidden = (x: number, y: number, s: OniSplashFrame) =>
    s.reveal < 9 &&
    Math.hypot(x - cx, y - h / 2) / reach +
      (oniBayer(x >> 1, y >> 1) - 0.5) * ONI_SPLASH_REVEAL_EDGE >=
      s.reveal;

  return {
    layout: { centerX: cx, crest, oniX, wordX, wordY, wordUnit, wordWidth },
    /** One landscape layer on its own, transparent where it has nothing. */
    layer(name: OniSplashLayer, x: number, y: number, s: OniSplashFrame) {
      if (name === "front") return front(x, y, s);
      if (name === "mid") return mid(x, y, s);
      return name === "back" ? back(x, y, s) : skyAt(x, y);
    },
    /** The finished splash pixel: mark, reveal, wordmark, landscape, then the dissolve. */
    pixel(x: number, y: number, s: OniSplashFrame) {
      if (s.exit > 0 && oniBayer(x >> 1, y >> 1) < s.exit) return 0;
      return (
        oniAt(x, y, s) ||
        (hidden(x, y, s)
          ? HIDDEN
          : wordAt(x, y, s) || front(x, y, s) || mid(x, y, s) || back(x, y, s) || skyAt(x, y))
      );
    },
  };
}
