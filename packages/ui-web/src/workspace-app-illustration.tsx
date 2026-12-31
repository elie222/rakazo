import type {
  WorkspaceIllustrationColor,
  WorkspaceIllustrationId,
} from "@rakazo/ui-tokens/workspace-illustrations";
import {
  WORKSPACE_ILLUSTRATION_HEIGHT,
  WORKSPACE_ILLUSTRATION_VIEWBOX,
  WORKSPACE_ILLUSTRATION_WIDTH,
  WORKSPACE_ILLUSTRATIONS,
} from "@rakazo/ui-tokens/workspace-illustrations";
import { cn } from "./lib/utils.js";

const WEB_COLOR_VARS: Record<WorkspaceIllustrationColor, string> = {
  background: "var(--background)",
  dialog: "var(--dialog)",
  card: "var(--card)",
  border: "var(--border)",
  foreground: "var(--foreground)",
  faintForeground: "var(--faint-foreground)",
  unread: "var(--unread)",
  success: "var(--success)",
};

export function WorkspaceAppIllustration({
  app,
  className,
}: {
  app: WorkspaceIllustrationId;
  className?: string;
}) {
  const shapes = WORKSPACE_ILLUSTRATIONS[app];
  return (
    <svg
      width={WORKSPACE_ILLUSTRATION_WIDTH}
      height={WORKSPACE_ILLUSTRATION_HEIGHT}
      viewBox={WORKSPACE_ILLUSTRATION_VIEWBOX}
      fill="none"
      aria-hidden="true"
      className={cn("h-auto w-[196px] max-w-full", className)}
    >
      {shapes.map((shape, index) => {
        switch (shape.kind) {
          case "rect":
            return (
              <rect
                key={index}
                x={shape.x}
                y={shape.y}
                width={shape.width}
                height={shape.height}
                rx={shape.rx}
                fill={shape.fill ? WEB_COLOR_VARS[shape.fill] : undefined}
                fillOpacity={shape.fillOpacity}
                stroke={shape.stroke ? WEB_COLOR_VARS[shape.stroke] : undefined}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "circle":
            return (
              <circle
                key={index}
                cx={shape.cx}
                cy={shape.cy}
                r={shape.r}
                fill={shape.fill ? WEB_COLOR_VARS[shape.fill] : undefined}
                fillOpacity={shape.fillOpacity}
                stroke={shape.stroke ? WEB_COLOR_VARS[shape.stroke] : undefined}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "line":
            return (
              <line
                key={index}
                x1={shape.x1}
                y1={shape.y1}
                x2={shape.x2}
                y2={shape.y2}
                stroke={WEB_COLOR_VARS[shape.stroke]}
                strokeOpacity={shape.strokeOpacity}
                strokeWidth={shape.strokeWidth}
              />
            );
          case "path":
            return (
              <path
                key={index}
                d={shape.d}
                stroke={WEB_COLOR_VARS[shape.stroke]}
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
    </svg>
  );
}
