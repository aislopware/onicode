import { createElement, type ComponentType, type ReactNode } from "react";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";
import Svg, { Circle, Ellipse, G, Line, Path, Polygon, Polyline, Rect } from "react-native-svg";

type IconNode = ReadonlyArray<readonly [string, Readonly<Record<string, string | number>>]>;

export interface IconProps {
  readonly size?: number | undefined;
  readonly color?: ColorValue | undefined;
  readonly fill?: ColorValue | undefined;
  readonly strokeWidth?: number | undefined;
  readonly style?: StyleProp<ViewStyle>;
  readonly accessibilityLabel?: string | undefined;
  readonly testID?: string | undefined;
}

export type IconComponent = (props: IconProps) => ReactNode;

const SHAPES: Readonly<Record<string, ComponentType<Record<string, unknown>>>> = {
  circle: Circle,
  ellipse: Ellipse,
  line: Line,
  path: Path,
  polygon: Polygon,
  polyline: Polyline,
  rect: Rect,
};

// Hoisted to the group so `strokeWidth` and `fill` props reach every shape.
const HOISTED_ATTRIBUTES = new Set(["key", "strokeWidth", "strokeLinecap", "strokeLinejoin"]);

/** Draws Hugeicons data with react-native-svg. `filled` fills the outline for solid states. */
export function createIcon(node: IconNode, options?: { readonly filled?: boolean }): IconComponent {
  const shapes = node.flatMap(([tag, attributes], index) => {
    const Shape = SHAPES[tag];
    if (!Shape) return [];
    return [
      createElement(Shape, {
        ...Object.fromEntries(
          Object.entries(attributes).filter(([name]) => !HOISTED_ATTRIBUTES.has(name)),
        ),
        key: index,
      }),
    ];
  });
  const defaultFill = options?.filled ? "currentColor" : "none";
  return function Icon({
    size = 24,
    color = "currentColor",
    fill = defaultFill,
    strokeWidth = 1.5,
    style,
    accessibilityLabel,
    testID,
  }) {
    return (
      <Svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        color={color}
        style={style}
        testID={testID}
        accessible={accessibilityLabel !== undefined}
        accessibilityLabel={accessibilityLabel}
      >
        <G fill={fill} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
          {shapes}
        </G>
      </Svg>
    );
  };
}
