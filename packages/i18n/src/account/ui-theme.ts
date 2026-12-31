import { t } from "@lingui/core/macro";
import type { UiThemeId } from "@rakazo/ui-tokens";
import { UI_THEME_IDS } from "@rakazo/ui-tokens";

export function uiThemeLabel(theme: UiThemeId): string {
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
  }
}

export function uiThemeChoices(): readonly { key: UiThemeId; label: string }[] {
  return UI_THEME_IDS.map((id) => ({ key: id, label: uiThemeLabel(id) }));
}
