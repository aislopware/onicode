import {
  ONI_BRAND_RED,
  ONI_LOCKUP_GAP,
  ONI_MARK_HEIGHT,
  ONI_MARK_PATHS,
  ONI_MARK_WIDTH,
  ONI_WORDMARKS,
  type OniWordmarkText,
} from "@onicode/shared/oniMark";
import type { SVGProps } from "react";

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
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d={ONI_MARK_PATHS.body} />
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
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d={ONI_MARK_PATHS.body} />
      <g transform={`translate(${wordX})`}>
        <path d={word.ink} />
        <path d={word.muted} opacity={0.5} />
        <path d={word.dot} fill={ONI_BRAND_RED} />
      </g>
    </svg>
  );
}
