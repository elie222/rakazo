export type WorkspaceIllustrationId = "mail" | "collections" | "calendar" | "dashboard";

export type WorkspaceIllustrationColor =
  | "background"
  | "dialog"
  | "card"
  | "border"
  | "foreground"
  | "faintForeground"
  | "unread"
  | "success";

type WorkspaceIllustrationShape =
  | {
      readonly kind: "rect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly rx?: number;
      readonly fill?: WorkspaceIllustrationColor;
      readonly fillOpacity?: number;
      readonly stroke?: WorkspaceIllustrationColor;
      readonly strokeOpacity?: number;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: "circle";
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly fill?: WorkspaceIllustrationColor;
      readonly fillOpacity?: number;
      readonly stroke?: WorkspaceIllustrationColor;
      readonly strokeOpacity?: number;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: "line";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly stroke: WorkspaceIllustrationColor;
      readonly strokeOpacity?: number;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: "path";
      readonly d: string;
      readonly stroke: WorkspaceIllustrationColor;
      readonly strokeOpacity?: number;
      readonly strokeWidth?: number;
      readonly strokeLinecap?: "round" | "butt" | "square";
      readonly strokeLinejoin?: "round" | "miter" | "bevel";
    };

export const WORKSPACE_ILLUSTRATION_VIEWBOX = "0 0 200 116";
export const WORKSPACE_ILLUSTRATION_WIDTH = 200;
export const WORKSPACE_ILLUSTRATION_HEIGHT = 116;

/** Monochrome, theme-token empty-state schematics shared between web, desktop, and mobile. */
export const WORKSPACE_ILLUSTRATIONS: Record<
  WorkspaceIllustrationId,
  readonly WorkspaceIllustrationShape[]
> = {
  mail: [
    // Back thread row
    {
      kind: "rect",
      x: 24,
      y: 8,
      width: 152,
      height: 32,
      rx: 8,
      fill: "dialog",
      stroke: "border",
      strokeWidth: 1,
    },
    { kind: "circle", cx: 40, cy: 24, r: 6, fill: "faintForeground", fillOpacity: 0.25 },
    {
      kind: "rect",
      x: 53,
      y: 19,
      width: 46,
      height: 4,
      rx: 2,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 53,
      y: 27,
      width: 84,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.25,
    },

    // Featured active mail thread card
    {
      kind: "rect",
      x: 14,
      y: 34,
      width: 172,
      height: 46,
      rx: 10,
      fill: "card",
      stroke: "border",
      strokeWidth: 1.2,
    },
    { kind: "circle", cx: 24, cy: 57, r: 2.75, fill: "unread" },
    {
      kind: "circle",
      cx: 38,
      cy: 57,
      r: 8,
      fill: "background",
      stroke: "border",
      strokeWidth: 1,
    },
    {
      kind: "rect",
      x: 53,
      y: 48,
      width: 64,
      height: 4.5,
      rx: 2.25,
      fill: "foreground",
      fillOpacity: 0.72,
    },
    {
      kind: "rect",
      x: 53,
      y: 57,
      width: 102,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 53,
      y: 64,
      width: 72,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.25,
    },
    {
      kind: "rect",
      x: 155,
      y: 48,
      width: 20,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },

    // Bottom muted row
    {
      kind: "rect",
      x: 24,
      y: 86,
      width: 152,
      height: 24,
      rx: 8,
      fill: "dialog",
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    { kind: "circle", cx: 40, cy: 98, r: 5, fill: "faintForeground", fillOpacity: 0.25 },
    {
      kind: "rect",
      x: 53,
      y: 96,
      width: 70,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.25,
    },

    // Floating envelope badge
    {
      kind: "rect",
      x: 152,
      y: 64,
      width: 32,
      height: 24,
      rx: 6,
      fill: "background",
      stroke: "border",
      strokeWidth: 1.2,
    },
    {
      kind: "path",
      d: "M158 71L168 78L178 71",
      stroke: "foreground",
      strokeOpacity: 0.7,
      strokeWidth: 1.4,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    },
  ],

  collections: [
    // Outer table sheet
    {
      kind: "rect",
      x: 12,
      y: 10,
      width: 176,
      height: 96,
      rx: 10,
      fill: "card",
      stroke: "border",
      strokeWidth: 1.1,
    },
    // Header bar
    { kind: "line", x1: 12, y1: 30, x2: 188, y2: 30, stroke: "border", strokeWidth: 1 },
    {
      kind: "rect",
      x: 22,
      y: 18,
      width: 38,
      height: 4.5,
      rx: 2.25,
      fill: "foreground",
      fillOpacity: 0.65,
    },
    {
      kind: "rect",
      x: 76,
      y: 18.5,
      width: 26,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 122,
      y: 18.5,
      width: 24,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 160,
      y: 16,
      width: 18,
      height: 8,
      rx: 4,
      fill: "faintForeground",
      fillOpacity: 0.24,
    },

    // Row 1
    { kind: "circle", cx: 26, cy: 45, r: 5, fill: "faintForeground", fillOpacity: 0.5 },
    {
      kind: "rect",
      x: 36,
      y: 43,
      width: 32,
      height: 4,
      rx: 2,
      fill: "foreground",
      fillOpacity: 0.58,
    },
    {
      kind: "rect",
      x: 76,
      y: 43.5,
      width: 36,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    {
      kind: "rect",
      x: 122,
      y: 40,
      width: 28,
      height: 10,
      rx: 5,
      fill: "success",
      fillOpacity: 0.22,
    },
    {
      kind: "rect",
      x: 128,
      y: 43.5,
      width: 16,
      height: 3,
      rx: 1.5,
      fill: "success",
      fillOpacity: 0.9,
    },
    {
      kind: "rect",
      x: 160,
      y: 43.5,
      width: 18,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    {
      kind: "line",
      x1: 20,
      y1: 57,
      x2: 180,
      y2: 57,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },

    // Row 2
    { kind: "circle", cx: 26, cy: 69, r: 5, fill: "faintForeground", fillOpacity: 0.28 },
    {
      kind: "rect",
      x: 36,
      y: 67,
      width: 28,
      height: 4,
      rx: 2,
      fill: "foreground",
      fillOpacity: 0.48,
    },
    {
      kind: "rect",
      x: 76,
      y: 67.5,
      width: 30,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    { kind: "rect", x: 122, y: 64, width: 28, height: 10, rx: 5, fill: "unread", fillOpacity: 0.2 },
    {
      kind: "rect",
      x: 128,
      y: 67.5,
      width: 16,
      height: 3,
      rx: 1.5,
      fill: "unread",
      fillOpacity: 0.85,
    },
    {
      kind: "rect",
      x: 160,
      y: 67.5,
      width: 14,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    {
      kind: "line",
      x1: 20,
      y1: 81,
      x2: 180,
      y2: 81,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },

    // Row 3
    { kind: "circle", cx: 26, cy: 93, r: 5, fill: "faintForeground", fillOpacity: 0.28 },
    {
      kind: "rect",
      x: 36,
      y: 91,
      width: 34,
      height: 4,
      rx: 2,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 76,
      y: 91.5,
      width: 34,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    {
      kind: "rect",
      x: 122,
      y: 88,
      width: 28,
      height: 10,
      rx: 5,
      fill: "faintForeground",
      fillOpacity: 0.24,
    },
    {
      kind: "rect",
      x: 128,
      y: 91.5,
      width: 16,
      height: 3,
      rx: 1.5,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 160,
      y: 91.5,
      width: 16,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
  ],

  calendar: [
    // Calendar frame
    {
      kind: "rect",
      x: 18,
      y: 10,
      width: 164,
      height: 96,
      rx: 10,
      fill: "card",
      stroke: "border",
      strokeWidth: 1.1,
    },
    // Header bar
    { kind: "line", x1: 18, y1: 30, x2: 182, y2: 30, stroke: "border", strokeWidth: 1 },
    {
      kind: "rect",
      x: 28,
      y: 18,
      width: 34,
      height: 4.5,
      rx: 2.25,
      fill: "foreground",
      fillOpacity: 0.65,
    },
    { kind: "circle", cx: 160, cy: 20, r: 2.5, fill: "faintForeground", fillOpacity: 0.55 },
    { kind: "circle", cx: 170, cy: 20, r: 2.5, fill: "faintForeground", fillOpacity: 0.55 },

    // Grid dividers
    {
      kind: "line",
      x1: 59,
      y1: 30,
      x2: 59,
      y2: 106,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    {
      kind: "line",
      x1: 100,
      y1: 30,
      x2: 100,
      y2: 106,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    {
      kind: "line",
      x1: 141,
      y1: 30,
      x2: 141,
      y2: 106,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    {
      kind: "line",
      x1: 18,
      y1: 55,
      x2: 182,
      y2: 55,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    {
      kind: "line",
      x1: 18,
      y1: 81,
      x2: 182,
      y2: 81,
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },

    // Day markers
    {
      kind: "rect",
      x: 25,
      y: 36,
      width: 8,
      height: 3,
      rx: 1.5,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    {
      kind: "rect",
      x: 66,
      y: 36,
      width: 8,
      height: 3,
      rx: 1.5,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },
    { kind: "circle", cx: 110, cy: 37.5, r: 4, fill: "unread" },
    {
      kind: "rect",
      x: 148,
      y: 36,
      width: 8,
      height: 3,
      rx: 1.5,
      fill: "faintForeground",
      fillOpacity: 0.28,
    },

    // Event pill 1
    {
      kind: "rect",
      x: 64,
      y: 43,
      width: 31,
      height: 8,
      rx: 3.5,
      fill: "faintForeground",
      fillOpacity: 0.22,
    },
    {
      kind: "rect",
      x: 68,
      y: 46,
      width: 18,
      height: 2.2,
      rx: 1.1,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },

    // Highlighted multi-day event pill
    {
      kind: "rect",
      x: 105,
      y: 62,
      width: 71,
      height: 12,
      rx: 4,
      fill: "background",
      stroke: "border",
      strokeWidth: 1,
    },
    { kind: "circle", cx: 112, cy: 68, r: 2.2, fill: "unread" },
    {
      kind: "rect",
      x: 118,
      y: 66.5,
      width: 42,
      height: 3,
      rx: 1.5,
      fill: "foreground",
      fillOpacity: 0.62,
    },

    // Event pill 3
    {
      kind: "rect",
      x: 23,
      y: 88,
      width: 31,
      height: 10,
      rx: 4,
      fill: "faintForeground",
      fillOpacity: 0.22,
    },
    {
      kind: "rect",
      x: 28,
      y: 91.5,
      width: 18,
      height: 2.5,
      rx: 1.25,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
  ],

  dashboard: [
    // Stacked background card
    {
      kind: "rect",
      x: 30,
      y: 12,
      width: 140,
      height: 72,
      rx: 10,
      fill: "dialog",
      stroke: "border",
      strokeOpacity: 0.6,
      strokeWidth: 1,
    },
    // Front approval card
    {
      kind: "rect",
      x: 18,
      y: 24,
      width: 164,
      height: 78,
      rx: 11,
      fill: "card",
      stroke: "border",
      strokeWidth: 1.2,
    },
    // Bot avatar + eyes
    {
      kind: "circle",
      cx: 38,
      cy: 44,
      r: 9,
      fill: "background",
      stroke: "border",
      strokeWidth: 1,
    },
    { kind: "circle", cx: 35.5, cy: 43.5, r: 1.3, fill: "foreground", fillOpacity: 0.65 },
    { kind: "circle", cx: 40.5, cy: 43.5, r: 1.3, fill: "foreground", fillOpacity: 0.65 },
    // Context lines
    {
      kind: "rect",
      x: 54,
      y: 38,
      width: 66,
      height: 4.5,
      rx: 2.25,
      fill: "foreground",
      fillOpacity: 0.72,
    },
    {
      kind: "rect",
      x: 54,
      y: 47,
      width: 98,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    {
      kind: "rect",
      x: 54,
      y: 55,
      width: 76,
      height: 3.5,
      rx: 1.75,
      fill: "faintForeground",
      fillOpacity: 0.25,
    },
    // Action pills
    {
      kind: "rect",
      x: 54,
      y: 72,
      width: 44,
      height: 16,
      rx: 5.5,
      fill: "foreground",
      fillOpacity: 0.86,
    },
    { kind: "rect", x: 64, y: 78.5, width: 24, height: 3, rx: 1.5, fill: "background" },
    {
      kind: "rect",
      x: 104,
      y: 72,
      width: 38,
      height: 16,
      rx: 5.5,
      fill: "background",
      stroke: "border",
      strokeWidth: 1,
    },
    {
      kind: "rect",
      x: 113,
      y: 78.5,
      width: 20,
      height: 3,
      rx: 1.5,
      fill: "faintForeground",
      fillOpacity: 0.55,
    },
    // Check badge
    {
      kind: "circle",
      cx: 170,
      cy: 34,
      r: 11,
      fill: "background",
      stroke: "border",
      strokeWidth: 1.1,
    },
    { kind: "circle", cx: 170, cy: 34, r: 8, fill: "success", fillOpacity: 0.18 },
    {
      kind: "path",
      d: "M166.5 34.2L169 36.7L174 31.7",
      stroke: "success",
      strokeWidth: 1.6,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    },
  ],
};
