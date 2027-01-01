import { Trans, useLingui } from "@lingui/react/macro";
import type { ResolvedAppearance } from "@rakazo/ui-tokens";
import { defaultCustomTheme } from "@rakazo/ui-tokens/custom-theme";
import { Button, FieldLabel, Input, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { uiCustomThemePreference, uiThemePreference } from "../../../lib/preferences/ui-appearance";

const HEX6 = /^#[0-9a-f]{6}$/i;

function ColorFieldRow({
  label,
  value,
  testId,
  onChange,
}: {
  label: string;
  value: string;
  testId: string;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <div className="flex items-center justify-between gap-3">
      <FieldLabel htmlFor={`${testId}-hex`} className="text-body-sm font-normal text-foreground">
        {label}
      </FieldLabel>
      <div className="flex items-center gap-2">
        <div
          className="relative flex size-7 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg ring-1 ring-border"
          style={{ backgroundColor: value }}
        >
          <input
            type="color"
            aria-label={label}
            data-testid={`${testId}-swatch`}
            value={value}
            onChange={(event) => onChange(event.target.value.toUpperCase())}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </div>
        <Input
          id={`${testId}-hex`}
          data-testid={`${testId}-hex`}
          size="sm"
          value={draft}
          onChange={(event) => {
            const next = event.target.value.trim();
            setDraft(next);
            if (HEX6.test(next)) onChange(next.toUpperCase());
          }}
          onBlur={() => setDraft(value)}
          className="w-24 font-mono text-label uppercase"
          maxLength={7}
          spellCheck={false}
        />
      </div>
    </div>
  );
}

export function CustomThemePopover({
  open,
  onOpenChange,
  mode,
  trigger,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ResolvedAppearance;
  trigger: ReactElement;
}) {
  const { t } = useLingui();
  const customTheme = uiCustomThemePreference.use();
  const modeColors = customTheme[mode];

  const updateColor = (field: "background" | "surface" | "accent", hex: string) => {
    uiCustomThemePreference.set({
      ...customTheme,
      [mode]: { ...customTheme[mode], [field]: hex },
    });
    if (uiThemePreference.get() !== "custom") uiThemePreference.set("custom");
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={trigger} />
      <PopoverContent
        data-testid="custom-theme-popover"
        side="top"
        align="end"
        sideOffset={8}
        className="w-64 gap-3 p-3.5"
      >
        <div className="space-y-2.5">
          <ColorFieldRow
            label={t`Background`}
            value={modeColors.background}
            testId="custom-theme-bg"
            onChange={(hex) => updateColor("background", hex)}
          />
          <ColorFieldRow
            label={t`Surface`}
            value={modeColors.surface}
            testId="custom-theme-surface"
            onChange={(hex) => updateColor("surface", hex)}
          />
          <ColorFieldRow
            label={t`Accent`}
            value={modeColors.accent}
            testId="custom-theme-accent"
            onChange={(hex) => updateColor("accent", hex)}
          />
        </div>

        <div className="flex items-center justify-between pt-1">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="custom-theme-reset"
            onClick={() => {
              const defaults = defaultCustomTheme();
              uiCustomThemePreference.set({ ...customTheme, [mode]: defaults[mode] });
            }}
          >
            <Trans>Reset</Trans>
          </Button>
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            <Trans>Done</Trans>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
