import type { WorkspaceIllustrationId } from "@rakazo/ui-tokens/workspace-illustrations";
import {
  WORKSPACE_ILLUSTRATION_HEIGHT,
  WORKSPACE_ILLUSTRATION_VIEWBOX,
  WORKSPACE_ILLUSTRATION_WIDTH,
  WORKSPACE_ILLUSTRATIONS,
} from "@rakazo/ui-tokens/workspace-illustrations";
import Svg, { Circle, Line, Path, Rect } from "react-native-svg";
import { useMobileTokens } from "../../lib/native/native";

export function WorkspaceAppIllustration({
  app,
  width = 188,
}: {
  app: WorkspaceIllustrationId;
  width?: number;
}) {
  const tokens = useMobileTokens();
  const height = Math.round((width * WORKSPACE_ILLUSTRATION_HEIGHT) / WORKSPACE_ILLUSTRATION_WIDTH);
  const shapes = WORKSPACE_ILLUSTRATIONS[app];

  return (
    <Svg
      width={width}
      height={height}
      viewBox={WORKSPACE_ILLUSTRATION_VIEWBOX}
      fill="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {shapes.map((shape, index) => {
        switch (shape.kind) {
          case "rect":
            return (
              <Rect
                key={index}
                x={shape.x}
                y={shape.y}
                width={shape.width}
                height={shape.height}
                rx={shape.rx}
                fill={shape.fill ? tokens[shape.fill] : undefined}
                fillOpacity={shape.fillOpacity}
                stroke={shape.stroke ? tokens[shape.stroke] : undefined}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "circle":
            return (
              <Circle
                key={index}
                cx={shape.cx}
                cy={shape.cy}
                r={shape.r}
                fill={shape.fill ? tokens[shape.fill] : undefined}
                fillOpacity={shape.fillOpacity}
                stroke={shape.stroke ? tokens[shape.stroke] : undefined}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "line":
            return (
              <Line
                key={index}
                x1={shape.x1}
                y1={shape.y1}
                x2={shape.x2}
                y2={shape.y2}
                stroke={tokens[shape.stroke]}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "path":
            return (
              <Path
                key={index}
                d={shape.d}
                stroke={tokens[shape.stroke]}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
                strokeLinecap={shape.strokeLinecap}
                strokeLinejoin={shape.strokeLinejoin}
              />
            );
          default:
            return null;
        }
      })}
    </Svg>
  );
}
