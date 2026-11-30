import {
  ONI_BRAND_RED,
  ONI_LOCKUP_GAP,
  ONI_MARK_HEIGHT,
  ONI_MARK_PATHS,
  ONI_MARK_WIDTH,
  ONI_WORDMARK_CODE,
  ONI_WORDMARKS,
  type OniWordmarkText,
} from "@onicode/shared/oniMark";
import type { SVGProps } from "react";

const MARK_STYLE = { transformBox: "fill-box" } as const;

const markPaths = (
  <g data-oni-mark="" style={MARK_STYLE}>
    <path data-oni-eyes="closed" d={ONI_MARK_PATHS.body} />
    <path data-oni-eyes="open" d={ONI_MARK_PATHS.openBody} display="none" />
  </g>
);

/**
 * The pixel oni in the text colour, with its eyes left as holes. It is 16 × 14 cells: size it a
 * whole number of pixels per cell (`h-3.5` is one) so the cells stay square and sharp.
 */
export function OniMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox={`0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}`}
      fill="currentColor"
      shapeRendering="crispEdges"
      overflow="visible"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      {markPaths}
    </svg>
  );
}

/** The mark beside the wordmark, both in the text colour: "oni", a quieter "code", a red dot. */
export function OniLockup({
  text = "onicode",
  ...props
}: SVGProps<SVGSVGElement> & { text?: OniWordmarkText }) {
  const word = ONI_WORDMARKS[text];
  const wordX = ONI_MARK_WIDTH + ONI_LOCKUP_GAP;
  return (
    <svg
      viewBox={`0 0 ${wordX + word.width} ${ONI_MARK_HEIGHT}`}
      fill="currentColor"
      shapeRendering="crispEdges"
      overflow="visible"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      {markPaths}
      <g transform={`translate(${wordX})`}>
        <path d={word.ink} />
        <path d={word.muted} opacity={0.5} />
        <path d={word.dot} fill={ONI_BRAND_RED} />
      </g>
    </svg>
  );
}

/** "code" alone, to sit after an "oni" lockup in a row that drops it when it does not fit. */
export function OniWordmarkCode(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox={`0 0 ${ONI_WORDMARK_CODE.width} ${ONI_MARK_HEIGHT}`}
      fill="currentColor"
      shapeRendering="crispEdges"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d={ONI_WORDMARK_CODE.muted} opacity={0.5} />
    </svg>
  );
}

const CELL = 100 / ONI_MARK_HEIGHT;
const up = (cells: number) => `translateY(${-cells * CELL}%)`;
// Steps, not eases: the mark moves a whole cell at a time, like the splash it comes from.
const HOP: Keyframe[] = [0, 3, 4, 2, 0].map((cells, i, all) => ({
  transform: up(cells),
  offset: i / (all.length - 1),
  easing: "step-end",
}));
const HOP_MS = 332;
const PEEK_MS = 240;

/**
 * Ref callback for an element containing an `OniMark` or `OniLockup`: now and then the oni opens
 * its eyes or hops. Idle time is a plain timer so nothing animates between moves.
 */
export function animateOniIdle(root: Element | null) {
  // React calls a ref with null on detach when it returned no cleanup.
  if (!root) return;
  const mark = root.querySelector("[data-oni-mark]");
  const closed = root.querySelector('[data-oni-eyes="closed"]');
  const open = root.querySelector('[data-oni-eyes="open"]');
  if (!mark || !closed || !open) return;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer: ReturnType<typeof setTimeout>;
  let peekTimer: ReturnType<typeof setTimeout>;

  const setEyes = (opened: boolean) => {
    closed.setAttribute("display", opened ? "none" : "inline");
    open.setAttribute("display", opened ? "inline" : "none");
  };
  const peek = (duration = PEEK_MS) => {
    setEyes(true);
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => setEyes(false), duration);
  };
  const moves = [
    { weight: 3, run: () => peek() },
    {
      weight: 1,
      run: () => {
        peek(HOP_MS);
        mark.animate(HOP, { duration: HOP_MS });
      },
    },
  ];
  const totalWeight = moves.reduce((sum, move) => sum + move.weight, 0);

  const act = () => {
    if (!document.hidden && !reducedMotion.matches) {
      let pick = Math.random() * totalWeight;
      const move = moves.find((candidate) => (pick -= candidate.weight) < 0) ?? moves[0]!;
      move.run();
    }
    timer = setTimeout(act, 4_000 + Math.random() * 6_000);
  };

  timer = setTimeout(act, 4_000 + Math.random() * 6_000);
  return () => {
    clearTimeout(timer);
    clearTimeout(peekTimer);
    setEyes(false);
  };
}
