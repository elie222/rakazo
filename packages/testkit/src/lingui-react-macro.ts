import { i18n } from "@lingui/core";
import { plural, t } from "./lingui-core-macro.js";

/** `useLingui` from the macro package, as a test runs it: English text and the shared `i18n`. */
export function useLingui() {
  return { t, i18n, _: i18n._.bind(i18n) };
}

/** `<Trans>` renders its English children. */
export function Trans({ children }: { children?: unknown }) {
  return children ?? null;
}

/** `<Plural>` picks its English form; exact matches are written `_0`, `_1`, ... */
export function Plural({ value, ...forms }: { value: number } & Record<string, unknown>) {
  const exact = Object.fromEntries(
    Object.entries(forms).flatMap(([key, form]) =>
      key.startsWith("_") && typeof form === "string" ? [[`=${key.slice(1)}`, form]] : [],
    ),
  );
  return plural(value, { ...(forms as Record<string, string>), ...exact });
}
