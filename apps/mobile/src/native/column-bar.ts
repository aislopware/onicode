import { createContext, use } from "react";

// Where a column's content starts before UIKit reports it, from the bar its route draws.
export const NativeColumnEstimatedTopContext = createContext<number | null>(null);

export function useNativeColumnEstimatedTop() {
  return use(NativeColumnEstimatedTopContext);
}

// Whether a stack draws in a sheet, which has no status bar above its bar. Nested stacks inherit it.
export const NativeSheetStackContext = createContext(false);

export function isSheetPresentation(presentation: string | undefined) {
  return presentation === "modal" || presentation === "formSheet" || presentation === "pageSheet";
}

/** Where a route's bar sits: under the status bar on a page, at the top of a sheet. */
export function nativeColumnBar(
  options: { readonly headerShown?: boolean },
  sheet: boolean,
): "page" | "sheet" | undefined {
  if (options.headerShown === false) return undefined;
  return sheet ? "sheet" : "page";
}
