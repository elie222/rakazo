export type ChatDensityPreset = "compact" | "default" | "comfortable";
export type ChatFontPreset = "system" | "serif" | "mono";

export type ChatDensityTokens = {
  fontSizePx: number;
  lineHeightPx: number;
  messageGapPx: number;
  avatarShadow: boolean;
};

export const CHAT_DENSITY_PRESETS: Record<ChatDensityPreset, ChatDensityTokens> = {
  compact: {
    fontSizePx: 14,
    lineHeightPx: 20,
    messageGapPx: 6,
    avatarShadow: true,
  },
  default: {
    fontSizePx: 15,
    lineHeightPx: 22,
    messageGapPx: 8,
    avatarShadow: true,
  },
  comfortable: {
    fontSizePx: 16,
    lineHeightPx: 24,
    messageGapPx: 16,
    avatarShadow: false,
  },
};

export const CHAT_FONT_PRESETS: readonly ChatFontPreset[] = ["system", "serif", "mono"];

export function parseChatDensity(raw: string | null | undefined): ChatDensityPreset {
  if (raw === "compact" || raw === "default" || raw === "comfortable") return raw;
  return "default";
}

export function parseChatFont(raw: string | null | undefined): ChatFontPreset {
  if (raw === "system" || raw === "serif" || raw === "mono") return raw;
  return "system";
}

export function chatDensityTokens(preset: ChatDensityPreset): ChatDensityTokens {
  return CHAT_DENSITY_PRESETS[preset];
}
