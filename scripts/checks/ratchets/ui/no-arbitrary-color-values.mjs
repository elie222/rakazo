export const message =
  "Do not hardcode a color or reach for a CSS variable in an arbitrary Tailwind value. Use the semantic token classes from @autobots/ui-tokens (bg-background, text-muted-foreground, border-border, bg-destructive, ...); add a token there if none fits.";

export const include = [
  "apps/web/src/**/*.{ts,tsx}",
  "packages/{ui-web,chat-ui,page-kit}/src/**/*.{ts,tsx}",
];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /-\[(?:#[0-9a-fA-F]{3,8}|var\(--[^\]]*\)|(?:rgb|hsl|oklch)a?\([^\]]*\))\]/g;
