/**
 * The pixel oni and its wordmark, shared by every surface that draws the brand. A sprite is rows of
 * cells on one unit grid: "." is empty, any other character is a layer key. Mark and wordmark share
 * a 14-row grid, so a lockup is a plain row-by-row join.
 */
export const ONI_BRAND_RED = "#FF2D55";

/** `#` is the body and horns, `e` the eyes. */
export const ONI_MARK_ROWS = [
  ".....#....#.....",
  "....##....##....",
  "...##########...",
  "..############..",
  ".##############.",
  "################",
  "###ee######ee###",
  "##e##e####e##e##",
  "################",
  "################",
  ".##############.",
  ".##############.",
  "..############..",
  "....########....",
] as const;

const OPEN_EYES = "###ee######ee###";

/** The same sprite with its eyes open, for blinks and hops. */
export const ONI_MARK_OPEN_ROWS = ONI_MARK_ROWS.map((row, y) =>
  y === 6 || y === 7 ? OPEN_EYES : row,
);

export const ONI_MARK_WIDTH = 16;
export const ONI_MARK_HEIGHT = 14;
/** Units between the mark and the wordmark in a lockup. */
export const ONI_LOCKUP_GAP = 4;

const repeat = (row: string, count: number) => Array.from({ length: count }, () => row);

// 2-unit strokes. The x-height is rows 4-11: 8 of the mark's 14, the share a wordmark usually has
// beside its mark, and centred a row under the mark's middle. Ascenders start at row 1.
const GLYPHS: Record<string, ReadonlyArray<string>> = {
  o: [...repeat("", 4), ".######.", "########", ...repeat("##....##", 4), "########", ".######."],
  n: [...repeat("", 4), "#######.", "########", ...repeat("##....##", 6)],
  i: ["", "dd", "dd", "", ...repeat("##", 8)],
  c: [
    ...repeat("", 4),
    ".######.",
    "########",
    "##....##",
    "##......",
    "##......",
    "##....##",
    "########",
    ".######.",
  ],
  d: [
    "",
    ...repeat("......##", 3),
    ".#######",
    "########",
    ...repeat("##....##", 4),
    "########",
    ".#######",
  ],
  e: [
    ...repeat("", 4),
    ".######.",
    "########",
    "##....##",
    "########",
    "########",
    "##......",
    "########",
    ".######.",
  ],
};
const LETTER_GAP = 2;

export type OniWordmarkText = "oni" | "onicode";

/** Wordmark rows: `#` is "oni", `m` the muted "code", `d` the red dot of the i. */
export function oniWordmarkRows(text: OniWordmarkText): string[] {
  const rows = Array.from({ length: ONI_MARK_HEIGHT }, () => "");
  [...text].forEach((letter, index) => {
    const glyph = GLYPHS[letter]!;
    const width = Math.max(...glyph.map((row) => row.length));
    for (let y = 0; y < rows.length; y += 1) {
      const cell = (glyph[y] ?? "").padEnd(width, ".");
      rows[y] +=
        (index >= 3 ? cell.replaceAll("#", "m") : cell) +
        (index < text.length - 1 ? ".".repeat(LETTER_GAP) : "");
    }
  });
  return rows;
}

/**
 * One SVG path for every cell of `key`, as horizontal runs. A single path has no seams between
 * cells at fractional scales, which separate rects would show.
 */
export function oniPixelPath(rows: ReadonlyArray<string>, key: string, offsetX = 0): string {
  let path = "";
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== key) {
        x += 1;
        continue;
      }
      let end = x;
      while (row[end] === key) end += 1;
      path += `M${x + offsetX} ${y}h${end - x}v1h${x - end}z`;
      x = end;
    }
  });
  return path;
}

/** The mark alone: its body with the eyes left as holes, and the eyes for surfaces that ink them. */
export const ONI_MARK_PATHS = {
  body: oniPixelPath(ONI_MARK_ROWS, "#"),
  eyes: oniPixelPath(ONI_MARK_ROWS, "e"),
  openBody: oniPixelPath(ONI_MARK_OPEN_ROWS, "#"),
  openEyes: oniPixelPath(ONI_MARK_OPEN_ROWS, "e"),
} as const;

function wordmark(text: OniWordmarkText) {
  const rows = oniWordmarkRows(text);
  return {
    width: rows[0]!.length,
    ink: oniPixelPath(rows, "#"),
    muted: oniPixelPath(rows, "m"),
    dot: oniPixelPath(rows, "d"),
  };
}

/** The wordmark's paths in its own units, starting at x 0. */
export const ONI_WORDMARKS = { oni: wordmark("oni"), onicode: wordmark("onicode") } as const;

/** Cells a lockup of the mark and `text` spans. */
export const oniLockupWidth = (text: OniWordmarkText) =>
  ONI_MARK_WIDTH + ONI_LOCKUP_GAP + ONI_WORDMARKS[text].width;

const CODE_FROM = ONI_WORDMARKS.oni.width + LETTER_GAP;
const CODE_ROWS = oniWordmarkRows("onicode").map((row) => row.slice(CODE_FROM));

/** The "code" half on its own, for a row that drops it when "onicode" does not fit. */
export const ONI_WORDMARK_CODE = {
  width: CODE_ROWS[0]!.length,
  /** Cells between "oni" and "code". */
  gap: LETTER_GAP,
  muted: oniPixelPath(CODE_ROWS, "m"),
} as const;
