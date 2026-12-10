export const message =
  "Do not replace modules with vi.mock in API or DB unit tests. Pass dependencies directly to pure functions, or cover database and integration behavior in a .postgres.test.ts suite.";

export const include = ["apps/api/src/**/*.test.ts", "packages/db/src/**/*.test.ts"];

export const exclude = ["**/*.postgres.test.ts"];

export const pattern = /\bvi\.(?:mock|doMock)\(/g;
