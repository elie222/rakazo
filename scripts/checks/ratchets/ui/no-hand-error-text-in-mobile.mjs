export const message =
  'Do not style inline alert text by hand with `<Text accessibilityRole="alert">`. Use `ErrorText` from `apps/mobile/components/ui/error-text` so error copy shares `typeScale.caption` and `tokens.destructive`.';

export const include = ["apps/mobile/**/*.tsx"];

export const exclude = ["**/*.{test,spec}.*", "apps/mobile/components/ui/error-text.tsx"];

export const pattern = /<Text\b[^>]*\baccessibilityRole="alert"/g;
