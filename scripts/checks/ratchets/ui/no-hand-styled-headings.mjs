export const message =
  "Do not style a heading element by hand. Name a section with `SectionHeading` from @autobots/ui-web (`heading`, `title` or `label`), a settings group with `SettingsGroup title`, and a dialog with `DialogTitle`.";

export const include = ["apps/web/src/**/*.tsx"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /<h[1-6]\s[^>]*?\bclassName=/g;
