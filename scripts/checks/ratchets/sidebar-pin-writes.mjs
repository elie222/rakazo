export const message =
  "Use setSidebarPin or orderSidebarPins from @rakazo/db so all writers lock the same sidebar.";
export const include = ["apps/*/src/**/*.ts", "packages/*/src/**/*.ts"];
export const exclude = ["packages/db/src/pages/sidebar-pins.ts", "**/*.test.ts"];
export const pattern =
  /\bsidebarPin\s*\.\s*(?:create|update|delete|upsert)(?:Many)?(?:AndReturn)?\s*\(/g;
