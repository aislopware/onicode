import { ONI_MARK_HEIGHT, ONI_MARK_PATHS, ONI_MARK_WIDTH } from "@onicode/shared/oniMark";
import { ONI_SPLASH_COLORS } from "@onicode/shared/oniSplashScene";
import type { Plugin } from "vite-plus";

const PLACEHOLDER = "<!-- boot-splash-mark -->";
const MARK = `<style>#boot-splash{background:${ONI_SPLASH_COLORS.hidden}}</style><svg id="boot-splash-mark" viewBox="0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}" shape-rendering="crispEdges" aria-hidden="true"><path fill="#fff" d="${ONI_MARK_PATHS.body}"/><path fill="${ONI_SPLASH_COLORS.eye}" d="${ONI_MARK_PATHS.eyes}"/></svg>`;

/**
 * Writes the oni and its backdrop into index.html's splash, so the first paint has them before any
 * script loads and the page keeps no copy of the mark's cells or the scene's colours.
 */
export function bootSplashMarkPlugin(): Plugin {
  return {
    name: "onicode:boot-splash-mark",
    transformIndexHtml: (html) => html.replace(PLACEHOLDER, MARK),
  };
}
