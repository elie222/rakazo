import { Trans, useLingui } from "@lingui/react/macro";
import { uiThemeLabel } from "@rakazo/i18n/ui-theme";
import {
  isUiThemeId,
  resolveAppearance,
  UI_THEME_PRESETS,
  webTokensForTheme,
} from "@rakazo/ui-tokens";
import {
  defaultCustomTheme,
  radiusForCustomTheme,
  webTokensForThemeSelection,
} from "@rakazo/ui-tokens/custom-theme";
import { Button, ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import {
  hasSavedCustomTheme,
  readSystemAppearance,
  uiAppearancePreference,
  uiCustomThemePreference,
  uiThemePreference,
  watchSystemAppearance,
} from "../../lib/preferences/ui-appearance";
import { CustomThemeDialog } from "./appearance/CustomThemeDialog";

export function ThemePicker() {
  const { t } = useLingui();
  const value = uiThemePreference.use();
  const customTheme = uiCustomThemePreference.use();
  const appearance = uiAppearancePreference.use();
  const [system, setSystem] = useState(() => readSystemAppearance());
  const [editorOpen, setEditorOpen] = useState(false);

  useEffect(() => watchSystemAppearance(setSystem), []);

  const resolved = resolveAppearance(appearance, system);
  const customPalette = webTokensForThemeSelection("custom", resolved, customTheme);
  const customSelected = value === "custom";

  const openCustomEditor = () => {
    if (!hasSavedCustomTheme() && isUiThemeId(value)) {
      uiCustomThemePreference.set(defaultCustomTheme(value));
    }
    uiThemePreference.set("custom");
    setEditorOpen(true);
  };

  return (
    <div className="flex w-full flex-col gap-2 sm:w-auto sm:min-w-[264px]">
      <ToggleGroup
        aria-label={t`Theme`}
        data-testid="ui-theme-select"
        value={customSelected ? [] : [value]}
        onValueChange={([next]) => {
          if (isUiThemeId(next)) uiThemePreference.set(next);
        }}
        spacing={1}
        className="grid w-full grid-cols-3 gap-2"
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

      <Button
        type="button"
        variant="ghost"
        data-testid="ui-theme-custom"
        aria-pressed={customSelected}
        onClick={openCustomEditor}
        className={`flex h-auto w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-body-sm font-medium text-foreground hover:bg-accent ${
          customSelected ? "ring-2 ring-primary" : "ring-1 ring-border"
        }`}
      >
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="flex h-5 w-8 overflow-hidden border"
            style={{
              backgroundColor: customPalette.background,
              borderColor: customPalette.border,
              borderRadius: radiusForCustomTheme(customTheme),
            }}
          >
            <span
              className="h-full w-2.5 shrink-0 border-r"
              style={{
                backgroundColor: customPalette.sidebar,
                borderColor: customPalette.sidebarBorder,
              }}
            />
            <span className="flex flex-1 items-center justify-end pe-1">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: customPalette.link }}
              />
            </span>
          </span>
          <span>{uiThemeLabel("custom")}</span>
        </span>
        <span className="flex items-center gap-1 text-label text-muted-foreground">
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          {customSelected ? <Trans>Edit</Trans> : <Trans>Customize</Trans>}
        </span>
      </Button>

      {editorOpen ? (
        <CustomThemeDialog open={editorOpen} onOpenChange={setEditorOpen} initialMode={resolved} />
      ) : null}
    </div>
  );
}
