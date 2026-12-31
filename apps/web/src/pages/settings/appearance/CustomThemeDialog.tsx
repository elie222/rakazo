import { Trans, useLingui } from "@lingui/react/macro";
import { uiThemeLabel, uiThemeRadiusLabel } from "@rakazo/i18n/ui-theme";
import type { ResolvedAppearance, UiThemeId } from "@rakazo/ui-tokens";
import { UI_THEME_IDS } from "@rakazo/ui-tokens";
import type { CustomThemeDefinition, UiThemeRadiusPreset } from "@rakazo/ui-tokens/custom-theme";
import {
  defaultCustomTheme,
  exportCustomThemeJson,
  parseCustomThemeJson,
  radiusForCustomTheme,
  UI_THEME_RADIUS_PRESETS,
  webTokensForThemeSelection,
} from "@rakazo/ui-tokens/custom-theme";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  FieldLabel,
  Input,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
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
      <FieldLabel htmlFor={`${testId}-hex`} className="text-body font-normal text-foreground">
        {label}
      </FieldLabel>
      <div className="flex items-center gap-2">
        <div
          className="relative flex size-8 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg ring-1 ring-border"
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
          value={draft}
          onChange={(event) => {
            const next = event.target.value.trim();
            setDraft(next);
            if (HEX6.test(next)) onChange(next.toUpperCase());
          }}
          onBlur={() => setDraft(value)}
          className="w-28 font-mono text-body-sm uppercase"
          maxLength={7}
          spellCheck={false}
        />
      </div>
    </div>
  );
}

export function CustomThemeDialog({
  open,
  onOpenChange,
  initialMode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode: ResolvedAppearance;
}) {
  const { t } = useLingui();
  const customTheme = uiCustomThemePreference.use();
  const [mode, setMode] = useState<ResolvedAppearance>(initialMode);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setJsonError(null);
    }
  }, [open, initialMode]);

  const updateTheme = (next: CustomThemeDefinition) => {
    uiCustomThemePreference.set(next);
    if (uiThemePreference.get() !== "custom") uiThemePreference.set("custom");
  };

  const updateColor = (field: "background" | "surface" | "accent", hex: string) => {
    updateTheme({
      ...customTheme,
      [mode]: { ...customTheme[mode], [field]: hex },
    });
  };

  const activePalette = webTokensForThemeSelection("custom", mode, customTheme);
  const radius = radiusForCustomTheme(customTheme);
  const modeColors = customTheme[mode];

  const handleCopyJson = async () => {
    const text = exportCustomThemeJson(customTheme);
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t`Copied theme JSON`);
    } catch {
      setJsonOpen(true);
      setJsonDraft(text);
      toast.error(t`Couldn't copy to clipboard`);
    }
  };

  const handleApplyJson = () => {
    const parsed = parseCustomThemeJson(jsonDraft);
    if (!parsed) {
      setJsonError(t`Enter valid theme JSON with hex colors.`);
      return;
    }
    setJsonError(null);
    updateTheme(parsed);
    toast.success(t`Theme applied`);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="custom-theme-dialog" className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <Trans>Custom theme</Trans>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <div
            aria-hidden="true"
            className="flex h-20 overflow-hidden border"
            style={{
              backgroundColor: activePalette.background,
              borderColor: activePalette.border,
              borderRadius: radius,
            }}
          >
            <div
              className="flex w-24 shrink-0 flex-col gap-1.5 border-r p-2.5"
              style={{
                backgroundColor: activePalette.sidebar,
                borderColor: activePalette.sidebarBorder,
              }}
            >
              <div
                className="h-4 rounded-sm"
                style={{ backgroundColor: activePalette.sidebarAccent }}
              />
              <div
                className="h-2.5 w-12 rounded-full opacity-40"
                style={{ backgroundColor: activePalette.sidebarForeground }}
              />
            </div>
            <div className="flex flex-1 flex-col justify-between p-2.5">
              <div
                className="h-5 w-32 self-end"
                style={{ backgroundColor: activePalette.chatUser, borderRadius: radius }}
              />
              <div className="flex items-center justify-between gap-2">
                <div
                  className="flex h-6 flex-1 items-center gap-1.5 px-2"
                  style={{
                    backgroundColor: activePalette.card,
                    borderRadius: radius,
                  }}
                >
                  <span
                    className="h-1.5 w-12 rounded-full opacity-70"
                    style={{ backgroundColor: activePalette.cardForeground }}
                  />
                  <span
                    className="h-1.5 w-6 rounded-full"
                    style={{ backgroundColor: activePalette.link }}
                  />
                </div>
                <div
                  className="h-6 w-10"
                  style={{ backgroundColor: activePalette.primary, borderRadius: radius }}
                />
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-label text-muted-foreground">
              <Trans>Start from</Trans>
            </span>
            <div className="flex flex-wrap gap-1.5">
              {UI_THEME_IDS.map((id: UiThemeId) => (
                <Button
                  key={id}
                  type="button"
                  size="xs"
                  variant="secondary"
                  data-testid={`custom-theme-seed-${id}`}
                  onClick={() => updateTheme(defaultCustomTheme(id))}
                >
                  {uiThemeLabel(id)}
                </Button>
              ))}
            </div>
          </div>

          <ToggleGroup
            aria-label={t`Mode`}
            value={[mode]}
            onValueChange={([next]) => {
              if (next === "dark" || next === "light") setMode(next);
            }}
            spacing={1}
            variant="segmented"
            className="grid grid-cols-2"
          >
            <ToggleGroupItem value="dark" data-testid="custom-theme-mode-dark">
              <Trans>Dark</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem value="light" data-testid="custom-theme-mode-light">
              <Trans>Light</Trans>
            </ToggleGroupItem>
          </ToggleGroup>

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

          <div className="flex items-center justify-between gap-3">
            <span className="text-body text-foreground">
              <Trans>Corners</Trans>
            </span>
            <ToggleGroup
              aria-label={t`Corners`}
              value={[customTheme.radius]}
              onValueChange={([next]) => {
                if (next && (UI_THEME_RADIUS_PRESETS as readonly string[]).includes(next)) {
                  updateTheme({ ...customTheme, radius: next as UiThemeRadiusPreset });
                }
              }}
              spacing={1}
              variant="segmented"
              size="sm"
              className="grid grid-cols-4"
            >
              {UI_THEME_RADIUS_PRESETS.map((preset) => (
                <ToggleGroupItem
                  key={preset}
                  value={preset}
                  data-testid={`custom-theme-radius-${preset}`}
                >
                  {uiThemeRadiusLabel(preset)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div>
            <Button
              type="button"
              variant="text"
              size="sm"
              data-testid="custom-theme-json-toggle"
              onClick={() => {
                setJsonOpen((prev) => {
                  const next = !prev;
                  if (next) setJsonDraft(exportCustomThemeJson(customTheme));
                  return next;
                });
                setJsonError(null);
              }}
              className="gap-1 text-body-sm"
            >
              {jsonOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              <Trans>Import or export JSON</Trans>
            </Button>
            {jsonOpen ? (
              <div className="mt-2 space-y-2">
                <Textarea
                  data-testid="custom-theme-json-input"
                  value={jsonDraft}
                  onChange={(event) => {
                    setJsonDraft(event.target.value);
                    setJsonError(null);
                  }}
                  rows={6}
                  className="font-mono text-label"
                  spellCheck={false}
                />
                {jsonError ? <FieldError>{jsonError}</FieldError> : null}
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="custom-theme-copy-json"
                    onClick={() => void handleCopyJson()}
                  >
                    <Copy className="size-3.5" data-icon="inline-start" />
                    <Trans>Copy</Trans>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="custom-theme-apply-json"
                    onClick={handleApplyJson}
                  >
                    <Trans>Apply JSON</Trans>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="secondary"
            data-testid="custom-theme-reset"
            onClick={() => updateTheme(defaultCustomTheme())}
          >
            <Trans>Reset</Trans>
          </Button>
          <Button type="button" onClick={() => onOpenChange(false)}>
            <Trans>Done</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
