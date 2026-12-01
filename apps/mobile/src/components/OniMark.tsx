import {
  ONI_BRAND_RED,
  ONI_LOCKUP_GAP,
  ONI_MARK_HEIGHT,
  ONI_MARK_PATHS,
  ONI_MARK_WIDTH,
  ONI_WORDMARKS,
  oniLockupWidth,
  type OniWordmarkText,
} from "@onicode/shared/oniMark";
import type { ColorValue } from "react-native";
import Svg, { G, Path } from "react-native-svg";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";

const MUTED_OPACITY = 0.5;

/**
 * The pixel oni, 16 × 14 cells of `unit` points each; whole device pixels keep the cells sharp. It
 * takes the text colour with its eyes left as holes, unless `eyeColor` inks them. It stays still
 * on mobile: a moving mark costs a commit and a path redraw per frame.
 */
export function OniMark(props: {
  readonly unit: number;
  readonly color?: ColorValue;
  readonly eyeColor?: ColorValue;
  readonly open?: boolean;
}) {
  const { themeVariables } = useAppearancePreferences();
  return (
    <Svg
      accessibilityLabel="Onicode"
      width={ONI_MARK_WIDTH * props.unit}
      height={ONI_MARK_HEIGHT * props.unit}
      viewBox={`0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}`}
    >
      <Path
        d={props.open ? ONI_MARK_PATHS.openBody : ONI_MARK_PATHS.body}
        fill={props.color ?? themeVariables["--color-foreground"]}
      />
      {props.eyeColor ? (
        <Path
          d={props.open ? ONI_MARK_PATHS.openEyes : ONI_MARK_PATHS.eyes}
          fill={props.eyeColor}
        />
      ) : null}
    </Svg>
  );
}

function WordmarkPaths(props: {
  readonly text: OniWordmarkText;
  readonly color: ColorValue;
  readonly mutedColor?: ColorValue;
  readonly dotColor?: ColorValue;
}) {
  const word = ONI_WORDMARKS[props.text];
  return (
    <>
      <Path d={word.ink} fill={props.color} />
      <Path
        d={word.muted}
        fill={props.mutedColor ?? props.color}
        opacity={props.mutedColor ? 1 : MUTED_OPACITY}
      />
      <Path d={word.dot} fill={props.dotColor ?? ONI_BRAND_RED} />
    </>
  );
}

/** The wordmark alone, for places that already show the oni: "oni", a quieter "code", a red dot. */
export function OniWordmark(props: {
  readonly unit: number;
  readonly text?: OniWordmarkText;
  readonly color?: ColorValue;
  readonly mutedColor?: ColorValue;
  readonly dotColor?: ColorValue;
}) {
  const { themeVariables } = useAppearancePreferences();
  const text = props.text ?? "onicode";
  const cells = ONI_WORDMARKS[text].width;
  return (
    <Svg
      accessibilityLabel="Onicode"
      width={cells * props.unit}
      height={ONI_MARK_HEIGHT * props.unit}
      viewBox={`0 0 ${cells} ${ONI_MARK_HEIGHT}`}
    >
      <WordmarkPaths
        text={text}
        color={props.color ?? themeVariables["--color-foreground"]}
        {...(props.mutedColor ? { mutedColor: props.mutedColor } : {})}
        {...(props.dotColor ? { dotColor: props.dotColor } : {})}
      />
    </Svg>
  );
}

/** The mark beside the wordmark, in the text colour. */
export function OniLockup(props: { readonly unit: number; readonly text: OniWordmarkText }) {
  const { themeVariables } = useAppearancePreferences();
  const color = themeVariables["--color-foreground"];
  const cells = oniLockupWidth(props.text);
  return (
    <Svg
      accessibilityLabel="Onicode"
      width={cells * props.unit}
      height={ONI_MARK_HEIGHT * props.unit}
      viewBox={`0 0 ${cells} ${ONI_MARK_HEIGHT}`}
    >
      <Path d={ONI_MARK_PATHS.body} fill={color} />
      <G x={ONI_MARK_WIDTH + ONI_LOCKUP_GAP}>
        <WordmarkPaths text={props.text} color={color} />
      </G>
    </Svg>
  );
}
