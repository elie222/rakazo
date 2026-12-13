export const message =
  'An icon-only button in a settings row or list uses `size="icon"` (32px, the height of the inputs and selects beside it), not `icon-sm` or `icon-xs`.';

export const include = [
  "apps/web/src/pages/{settings,model-settings}/**/*.tsx",
  "apps/web/src/components/{settings,vault,billing,models}/**/*.tsx",
  "apps/web/src/components/{computers,account}/{*Settings,CloudComputerSizes,AccountAccess}.tsx",
];

// The page header's Back and the overlay's window controls are chrome, not row controls.
export const exclude = [
  "**/*.{test,spec}.*",
  "apps/web/src/components/settings/SettingsPageHeader.tsx",
  "apps/web/src/pages/settings/SettingsOverlay.tsx",
];

export const pattern = /size="icon-(?:sm|xs)"/g;
