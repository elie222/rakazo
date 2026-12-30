import { describe, expect, it } from "vitest";
import {
  CHAT_DENSITY_PRESETS,
  CHAT_FONT_PRESETS,
  chatDensityTokens,
  parseChatDensity,
  parseChatFont,
} from "./chat-density.js";

describe("chat density and font presets", () => {
  it("parses known density and font presets and falls back to defaults", () => {
    expect(parseChatDensity("compact")).toBe("compact");
    expect(parseChatDensity("comfortable")).toBe("comfortable");
    expect(parseChatDensity("unknown")).toBe("default");
    expect(parseChatDensity(undefined)).toBe("default");

    expect(parseChatFont("serif")).toBe("serif");
    expect(parseChatFont("mono")).toBe("mono");
    expect(parseChatFont("comic")).toBe("system");
    expect(CHAT_FONT_PRESETS).toEqual(["system", "serif", "mono"]);
  });

  it("scales text size, line height, and message gap across presets", () => {
    expect(chatDensityTokens("compact").fontSizePx).toBeLessThan(
      chatDensityTokens("default").fontSizePx,
    );
    expect(chatDensityTokens("comfortable").fontSizePx).toBeGreaterThan(
      chatDensityTokens("default").fontSizePx,
    );
    expect(CHAT_DENSITY_PRESETS.comfortable.messageGapPx).toBe(
      CHAT_DENSITY_PRESETS.default.messageGapPx * 2,
    );
    expect(CHAT_DENSITY_PRESETS.comfortable.avatarShadow).toBe(false);
  });
});
