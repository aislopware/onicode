import type { SVGProps } from "react";

import { OniMark } from "./OniMark";

/** Onicode's mark, where the product name follows as text. */
export function OniWordmark(props: SVGProps<SVGSVGElement>) {
  return <OniMark {...props} />;
}
