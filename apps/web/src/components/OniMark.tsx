import { ONI_MARK_HEIGHT, ONI_MARK_PATHS, ONI_MARK_WIDTH } from "@onicode/shared/oniMark";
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
