export const message =
  'Do not show a failure as hand-styled red text. A failed save or action is a toast: `useSave({ failed })`, or `toast.error(errorText(error, fallback))` outside useSave. A failure that stays until something changes (a read that failed, a misconfigured provider) is a `Notice tone="error"` beside what it is about, and an invalid field is a `FieldError` under it.';

export const include = ["apps/web/src/**/*.tsx"];

export const exclude = ["**/*.{test,spec}.*"];

// A text element coloured red at rest; `hover:text-destructive` and other variants are tints.
export const pattern =
  /<(?:p|div|span)\b[^>]*?\bclassName=(?:"|\{`|\{"|\{cn\(")[^"`]*?(?<![\w:/-])text-destructive\b/g;
