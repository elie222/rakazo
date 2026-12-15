export const message =
  "Do not use a raw <details> element in the web app. Use Disclosure from @rakazo/ui-web so disclosure affordances, animations, and RTL icons stay consistent.";

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /<details[\s>/]/g;
