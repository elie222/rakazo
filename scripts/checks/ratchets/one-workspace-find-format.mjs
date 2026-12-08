export const message =
  "List files with `FIND_ENTRY_FORMAT` and `parseFindEntries`, and tolerate tar errors with `ARCHIVE_TOLERATED_ERRORS`, from `computers/sandbox/workspace-shell.ts`, instead of a provider's own `find -printf` record or error list.";

export const include = [
  "packages/adapters/src/computers/**/*.ts",
  "packages/adapters/src/providers/computer/**/*.ts",
];

export const exclude = [
  "**/*.test.ts",
  "**/*.test-support.ts",
  "packages/adapters/src/computers/sandbox/workspace-shell.ts",
];

export const pattern = /-printf[^\n]*%\w(?:\\\\[0t]| )%\w|file changed as we read it/g;
