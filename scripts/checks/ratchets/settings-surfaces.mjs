export const message =
  'Do not hand-build a bordered surface in Settings. A list of rows is a `SettingsGroup` (`as="ul"` or `"ol"` for list items) and a block of content is a `SettingsCard`, both from apps/web/src/components/settings/SettingsRows.tsx, so every settings surface has the same border, radius, padding and heading.';

export const include = [
  "apps/web/src/pages/{settings,model-settings}/**/*.tsx",
  "apps/web/src/components/{settings,vault,billing,models}/**/*.tsx",
  "apps/web/src/components/{computers,account}/{*Settings,CloudComputerSizes,AccountAccess}.tsx",
];

export const exclude = ["**/*.{test,spec}.*", "apps/web/src/components/settings/SettingsRows.tsx"];

export const pattern = /\brounded-xl border\b/g;
