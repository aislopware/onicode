import { isGlassEffectAPIAvailable } from "expo-glass-effect";
import { Platform } from "react-native";

import { supportsNativeLiquidGlass } from "../lib/native-glass-capability";

export const NATIVE_LIQUID_GLASS_SUPPORTED = supportsNativeLiquidGlass(
  Platform.OS,
  isGlassEffectAPIAvailable(),
);

/** The height of an iOS navigation bar: 54pt with iOS 26's glass, 44pt before it. */
export const IOS_NAV_BAR_HEIGHT = NATIVE_LIQUID_GLASS_SUPPORTED ? 54 : 44;
