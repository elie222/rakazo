export const message =
  "Do not mock the Lingui macros: vitest.config.ts already points them at the English stand-ins in packages/testkit. To test another language, load its catalog with i18n.loadAndActivate.";

export const include = ["{apps,packages}/**/*.test.{ts,tsx}"];

export const pattern =
  /vi\.(?:do)?[mM]ock\(\s*(?:import\(\s*)?["']@lingui\/(?:core|react)\/macro["']/g;
