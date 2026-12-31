import { t } from "@lingui/core/macro";
import { UI_THEME_IDS } from "@rakazo/ui-tokens";
import type { UiThemeSelection } from "@rakazo/ui-tokens/custom-theme";

export function uiThemeLabel(theme: UiThemeSelection): string {
  switch (theme) {
    case "default":
      return t`Default`;
    case "paper":
      return t`Paper`;
    case "nord":
      return t`Nord`;
    case "forest":
      return t`Forest`;
    case "dusk":
      return t`Dusk`;
    case "sharp":
      return t`Sharp`;
    case "custom":
      return t`Custom`;
  }
}

export function uiThemeChoices(): readonly { key: UiThemeSelection; label: string }[] {
  return [...UI_THEME_IDS, "custom" as const].map((id) => ({ key: id, label: uiThemeLabel(id) }));
}
