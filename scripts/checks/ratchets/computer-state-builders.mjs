export const message =
  "Write a computer stop or control release with the builders in packages/core/src/computers/computer-state.ts: `stoppedComputer({ machine, control })` for a stop, `RELEASED_CONTROL` to end control, `PARKED_CONTROL` and `parkedControlWhere` for control an update holds. They keep every stop and release clearing the same fields.";

export const include = ["apps/*/src/**/*.ts", "packages/*/src/**/*.ts"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/e2e/**",
  "packages/core/src/computers/computer-state.ts",
];

// A hand-rolled release clears the holder's person; a hand-rolled stop writes the state in `data`,
// on one line or several.
export const pattern =
  /^\s*controlUserId: null,$|\bdata:\s*\{[^{}]*?\bstate:\s*"stopped"|\bstate: "stopped",\s*(?:providerRef|runningSince|controlHolder|\.\.\.RELEASED_CONTROL)\b/gm;
