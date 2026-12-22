import { ONI_MARK_HEIGHT, ONI_MARK_PATHS, ONI_MARK_WIDTH } from "@onicode/shared/oniMark";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/** The Onicode mark at a height, coloured by a class or a value. */
export function OniWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="Onicode"
      height={props.height}
      width={(props.height * ONI_MARK_WIDTH) / ONI_MARK_HEIGHT}
      viewBox={`0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}`}
    >
      <ThemedPath
        d={ONI_MARK_PATHS.body}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
