export const message =
  'Do not hand-style hover destructive tints on a ghost button. Use Button variant="destructive-ghost" from @rakazo/ui-web so hover, press, focus, and dark-mode tints stay consistent.';

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /hover:bg-destructive\/\d+\s+hover:text-destructive/g;
