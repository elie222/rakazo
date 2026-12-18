export const message =
  "Do not assert literal CSS or Tailwind classes in web unit tests. Assert observable behavior, roles, labels, or text instead, and verify visual styling in screenshots or E2E.";

export const include = [
  "apps/web/src/**/*.test.{ts,tsx}",
  "packages/ui-web/src/**/*.test.{ts,tsx}",
];

// These test Tailwind-merge config, shared token-to-class sync, and button pill radius merging.
export const exclude = [
  "packages/ui-web/src/lib/utils.test.ts",
  "packages/ui-web/src/lib/control-size.test.ts",
  "packages/ui-web/src/button.test.tsx",
];

export const pattern =
  /\.classList\.contains\(|\.className[\s\S]{0,60}?\.(?:toContain|toMatch|toBe)\(|\.getAttribute\(\s*["']class["']\s*\)|\.toHaveClass\(/g;
