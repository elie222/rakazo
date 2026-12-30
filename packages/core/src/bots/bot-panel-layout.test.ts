import { describe, expect, it } from "vitest";
import {
  BOT_PANEL_LAYOUTS,
  BOT_PANEL_TABS,
  parseBotPanelLayout,
  parseBotPanelTab,
} from "./bot-panel-layout.js";

describe("bot panel layout helpers", () => {
  it("normalizes tab values and defaults to computer", () => {
    expect(BOT_PANEL_TABS).toEqual(["computer", "routines", "pages", "settings"]);
    expect(parseBotPanelTab("routines")).toBe("routines");
    expect(parseBotPanelTab("pages")).toBe("pages");
    expect(parseBotPanelTab("unknown")).toBe("computer");
    expect(parseBotPanelTab(undefined)).toBe("computer");
  });

  it("normalizes layout values and preserves stacked as default", () => {
    expect(BOT_PANEL_LAYOUTS).toEqual(["stacked", "tabs"]);
    expect(parseBotPanelLayout("tabs")).toBe("tabs");
    expect(parseBotPanelLayout("stacked")).toBe("stacked");
    expect(parseBotPanelLayout(null)).toBe("stacked");
    expect(parseBotPanelLayout("grid")).toBe("stacked");
  });
});
