import { WRAPPED_START as START } from "@onicode/client-runtime/state/wrapped";
import { ONI_WORDMARKS } from "@onicode/shared/oniMark";
import { View } from "react-native";
import Svg, { Defs, G, LinearGradient, Mask, Path, Rect, Stop } from "react-native-svg";

const WORD = ONI_WORDMARKS.oni;
// From the dot of the "i" (row 1) to the baseline (row 12).
const VIEW_BOX = `0 1 ${WORD.width} 11`;

/** The wordmark on its own reflection. */
export function OniReflection({ width }: { readonly width: number }) {
  const mark = Math.min(300, Math.round(width * 0.74));
  const height = Math.round((mark * 11) / WORD.width);
  const depth = Math.round(height * 0.86);
  return (
    <View>
      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={mark} height={height} viewBox={VIEW_BOX}>
          <Path d={WORD.ink + WORD.dot} fill={START.accent} />
        </Svg>
      </View>
      <View
        style={{
          borderTopWidth: 3,
          borderTopColor: START.accent,
          experimental_backgroundImage: `linear-gradient(${START.water}, ${START.bg} 85%)`,
          paddingHorizontal: 24,
          height: depth,
          overflow: "hidden",
        }}
      >
        <Svg width={mark} height={height} viewBox={VIEW_BOX}>
          <Defs>
            <LinearGradient id="depth" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor="#fff" stopOpacity="0.42" />
              <Stop offset="0.72" stopColor="#fff" stopOpacity="0" />
            </LinearGradient>
            <Mask id="fade">
              <Rect x="0" y="1" width={WORD.width} height="11" fill="url(#depth)" />
            </Mask>
          </Defs>
          <G mask="url(#fade)">
            <Path
              d={WORD.ink + WORD.dot}
              fill={START.accent}
              transform="translate(0, 13) scale(1, -1)"
            />
          </G>
        </Svg>
      </View>
    </View>
  );
}
