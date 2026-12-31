import { useLingui } from "@lingui/react/macro";
import { uiThemeLabel } from "@rakazo/i18n/ui-theme";
import {
  isUiThemeId,
  resolveAppearance,
  UI_THEME_PRESETS,
  webTokensForTheme,
} from "@rakazo/ui-tokens";
import { ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import {
  readSystemAppearance,
  uiAppearancePreference,
  uiThemePreference,
  watchSystemAppearance,
} from "../../lib/preferences/ui-appearance";

export function ThemePicker() {
  const { t } = useLingui();
  const value = uiThemePreference.use();
  const appearance = uiAppearancePreference.use();
  const [system, setSystem] = useState(() => readSystemAppearance());

  useEffect(() => watchSystemAppearance(setSystem), []);

  const resolved = resolveAppearance(appearance, system);

  return (
    <ToggleGroup
      aria-label={t`Theme`}
      data-testid="ui-theme-select"
      value={[value]}
      onValueChange={([next]) => {
        if (isUiThemeId(next)) uiThemePreference.set(next);
      }}
      spacing={1}
      className="grid w-full grid-cols-3 gap-2 sm:w-auto sm:min-w-[264px]"
    >
      {UI_THEME_PRESETS.map((preset) => {
        const palette = webTokensForTheme(preset.id, resolved);
        const label = uiThemeLabel(preset.id);
        return (
          <ToggleGroupItem
            key={preset.id}
            value={preset.id}
            data-testid={`ui-theme-${preset.id}`}
            aria-label={label}
            className="flex h-auto flex-col items-center gap-1.5 rounded-xl p-1.5 text-label font-medium text-foreground ring-1 ring-border aria-pressed:bg-transparent aria-pressed:ring-2 aria-pressed:ring-primary"
          >
            <span
              aria-hidden="true"
              className="flex h-8 w-full overflow-hidden border"
              style={{
                backgroundColor: palette.background,
                borderColor: palette.border,
                borderRadius: preset.radius,
              }}
            >
              <span
                className="h-full w-3.5 shrink-0 border-r"
                style={{ backgroundColor: palette.sidebar, borderColor: palette.sidebarBorder }}
              />
              <span className="flex flex-1 flex-col justify-between p-1.5">
                <span
                  className="h-1.5 w-7 rounded-full"
                  style={{ backgroundColor: palette.card }}
                />
                <span className="flex items-center justify-end gap-1">
                  <span
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: palette.link }}
                  />
                  <span
                    className="h-1.5 w-4 rounded-full"
                    style={{ backgroundColor: palette.primary }}
                  />
                </span>
              </span>
            </span>
            <span className="leading-none">{label}</span>
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}
