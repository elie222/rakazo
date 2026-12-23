export const message =
  "Do not hand-write a ref counter to discard stale async results. Use useLatestGate() from @rakazo/chat-ui/hooks or createLatestGate() from @rakazo/core.";

export const include = ["{apps/{web,mobile},packages/{chat-ui,page-kit}}/**/*.{ts,tsx}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
];

export const pattern =
  /\+\+[a-zA-Z0-9_]+\.current\b|\b[a-zA-Z0-9_]+\.current(?:\+\+|\s*\+=\s*1\b)/g;
