export const message =
  "Do not read files synchronously on the mobile JS thread (textSync/bytesSync). Persist cached data in localCacheDb (WAL-mode expo-sqlite) or use async file reads so startup and scrolling do not stall.";

export const include = ["apps/mobile/{app,components,lib}/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /\.\b(?:textSync|bytesSync)\s*\(/g;
