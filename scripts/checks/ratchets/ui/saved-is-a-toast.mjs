export const message =
  "Confirm a save or other finished action with `toast.success` from @autobots/ui-web, never an inline `SuccessPop`. SuccessPop is for AI moments in chat (a card that finished connecting or setting up).";

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "apps/web/src/components/ai/**",
  "apps/web/src/pages/shell/chat/**",
  "apps/web/src/pages/shell/bots/**",
];

export const pattern = /<SuccessPop\b/g;
