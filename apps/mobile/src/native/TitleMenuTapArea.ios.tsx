import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ViewProps } from "react-native";

function resolveTitleMenuTapArea() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly OniNativeControls_TitleMenuTapArea?: unknown };
    }>("OniNativeControls");
    if (!module?.ViewPrototypes?.OniNativeControls_TitleMenuTapArea) return null;
    return requireNativeView<ViewProps>("OniNativeControls", "TitleMenuTapArea");
  } catch {
    return null;
  }
}
const NativeTitleMenuTapArea = resolveTitleMenuTapArea();

/** Lets the whole title block of this screen's navigation bar open its title menu. */
export function TitleMenuTapArea() {
  return NativeTitleMenuTapArea ? (
    <NativeTitleMenuTapArea pointerEvents="none" style={{ position: "absolute" }} />
  ) : null;
}
