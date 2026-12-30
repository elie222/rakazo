export const message =
  'Read a Labs feature in the web app with useLab("<feature>") from apps/web/src/lib/use-lab.ts. A cached me read or a one-off getLabs() misses a Labs change made while the screen is open.';

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "apps/web/src/lib/bootstrap.ts",
  "apps/web/src/lib/use-lab.ts",
];

export const pattern = /\bhasLab\(|\bgetLabs\(\)/g;
