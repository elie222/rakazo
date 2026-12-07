export const message =
  "Do not replace a module with vi.mock in an adapters test. Pass fakes to the function under test instead; executor tests get theirs from runs/executor/executor.test-support.ts (executorDeps, fakePrisma, fakeRuntime), and its fakeComputerLifecycle is the one module stand-in they share.";

export const include = [
  "packages/adapters/src/**/*.test.{ts,tsx}",
  "packages/adapters/src/**/*{.,-}test-support.{ts,tsx}",
];

// The harness documents how to use its stand-in.
export const exclude = ["packages/adapters/src/runs/executor/executor.test-support.ts"];

// The shared computer-lifecycle stand-in is the sanctioned form, so it is not counted.
const SHARED = String.raw`"[^"]*\/computers\/computer-lifecycle\.js",\s*async \(importOriginal\) =>\s*\(await import\("\.\/executor\.test-support\.js"\)\)\.fakeComputerLifecycle\(`;

export const pattern = new RegExp(String.raw`\bvi\.(?:mock|doMock)\((?!${SHARED})`, "g");
