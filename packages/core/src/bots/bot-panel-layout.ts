export const BOT_PANEL_TABS = ["computer", "routines", "pages", "settings"] as const;
export type BotPanelTab = (typeof BOT_PANEL_TABS)[number];

export const BOT_PANEL_LAYOUTS = ["stacked", "tabs"] as const;
export type BotPanelLayout = (typeof BOT_PANEL_LAYOUTS)[number];

/**
 * Normalize a persisted bot sidebar tab value, defaulting to `"computer"`.
 */
export function parseBotPanelTab(raw: string | null | undefined): BotPanelTab {
  if (raw === "computer" || raw === "routines" || raw === "pages" || raw === "settings") {
    return raw;
  }
  return "computer";
}

/**
 * Normalize a bot sidebar layout preference (`"stacked"` default or opt-in `"tabs"`).
 */
export function parseBotPanelLayout(raw: string | null | undefined): BotPanelLayout {
  if (raw === "tabs" || raw === "stacked") return raw;
  return "stacked";
}
