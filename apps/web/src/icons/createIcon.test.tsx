import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { createIcon } from "./createIcon";

const TestIcon = createIcon([
  [
    "path",
    {
      d: "M5 14L8.5 17.5L19 6.5",
      stroke: "currentColor",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      strokeWidth: "1.5",
      key: "0",
    },
  ],
]);

describe("createIcon", () => {
  it("sets stroke weight on the svg so props and CSS reach every path", () => {
    const markup = renderToStaticMarkup(<TestIcon strokeWidth={2.25} className="size-4" />);

    expect(markup).toContain('stroke-width="2.25"');
    expect(markup).toContain('class="lucide size-4"');
    expect(markup).toContain('<path d="M5 14L8.5 17.5L19 6.5" stroke="currentColor"></path>');
  });

  it("hides decorative icons but keeps labelled ones in the accessibility tree", () => {
    expect(renderToStaticMarkup(<TestIcon />)).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<TestIcon aria-label="Done" />)).not.toContain("aria-hidden");
  });
});
