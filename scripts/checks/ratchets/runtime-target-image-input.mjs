export const message =
  "Do not read a runtime target's model.input to decide image support. Call targetAcceptsImages(target) from runtime/pi/pi-runtime-models.ts, which also honors an OpenAI-compatible connection's own image setting.";

export const include = ["packages/adapters/src/runtime/**/*.ts"];

export const exclude = [
  "**/*.{test,spec}.*",
  "packages/adapters/src/runtime/pi/pi-runtime-models.ts",
];

export const pattern = /\.model\.input\.includes\(\s*"image"\s*\)/g;
