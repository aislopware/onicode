import { NATIVE_WORKSPACE_COLUMNS_SUPPORTED } from "../native/NativeWorkspaceColumns";
import Constants from "expo-constants";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { PixelRatio, Platform, View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { pickBrandTitleForm, type BrandTitleForm } from "./compactBrandTitle.logic";
import { OniLockup, OniMark } from "./OniMark";
import { IPAD_HOME_TITLE_OFFSET } from "../lib/layoutMetrics";
import { resolveMobileStageLabel } from "../lib/mobileBranding";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";

const BRAND_MAX_FONT_SCALE = 1.4;
const FULL_TITLE: BrandTitleForm = { text: "onicode", stage: true };

export function brandTitleOffset(): number {
  if (Platform.OS !== "ios") return 0;
  return Platform.isPad && !NATIVE_WORKSPACE_COLUMNS_SUPPORTED ? IPAD_HOME_TITLE_OFFSET : 0;
}

export function CompactBrandTitle(
  props: {
    readonly allowFontScaling?: boolean;
    readonly accessibilityLabel?: string;
    /** Fills the row and shortens the title when "onicode" and the stage badge do not fit. */
    readonly fit?: boolean;
  } = {},
) {
  const gt = useGT();
  const stageLabel = resolveMobileStageLabel(Constants.expoConfig?.extra?.appVariant);
  const titleOffset = brandTitleOffset();
  const { scale } = useAndroidControlSizing();
  // A whole number of device pixels per cell keeps the pixels sharp; 5/3 of a point makes the oni
  // 23 points tall on a 3x screen.
  const unit = PixelRatio.roundToNearestPixel((5 / 3) * scale);
  const gap = Platform.OS === "android" ? 5.25 * scale : 6;
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  // Kept from the last time the badge showed: once it is hidden there is nothing to measure.
  const [stageWidth, setStageWidth] = useState(0);
  const form =
    props.fit && availableWidth !== null
      ? pickBrandTitleForm({
          available: availableWidth - titleOffset,
          unit,
          stageWidth: stageLabel === null ? null : stageWidth + gap,
        })
      : FULL_TITLE;
  const showStage = stageLabel !== null && form.stage;

  const title = (
    <View
      aria-level={1}
      accessibilityLabel={props.accessibilityLabel ?? gt("Onicode, Threads")}
      accessible
      role="heading"
      className="flex-row items-center"
      style={[{ marginLeft: titleOffset, gap }, props.fit && { flexShrink: 0 }]}
    >
      {form.text ? <OniLockup text={form.text} unit={unit} /> : <OniMark unit={unit} />}
      {showStage ? (
        <View
          onLayout={(event) => setStageWidth(event.nativeEvent.layout.width)}
          className="rounded-full bg-subtle px-1.5 py-0.5"
          style={
            Platform.OS === "android"
              ? { paddingHorizontal: 5.25 * scale, paddingVertical: 1.75 * scale }
              : undefined
          }
        >
          <Text
            allowFontScaling={props.allowFontScaling}
            maxFontSizeMultiplier={BRAND_MAX_FONT_SCALE}
            className="font-oni-bold text-foreground-muted uppercase"
            style={{ fontSize: 9 * scale, letterSpacing: 0.9 * scale }}
          >
            {stageLabel}
          </Text>
        </View>
      ) : null}
    </View>
  );

  return props.fit ? (
    <View
      className="min-w-0 flex-1 flex-row items-center"
      onLayout={(event) => setAvailableWidth(event.nativeEvent.layout.width)}
    >
      {title}
    </View>
  ) : (
    title
  );
}
