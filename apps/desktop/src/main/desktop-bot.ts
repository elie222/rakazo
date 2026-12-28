import { isBotChatRouteId, isReservedAppSegment } from "@rakazo/core";

/** The same bot can be opened by a deep link, a tray item or Point and Ask. */
export function isDesktopBotId(id: unknown): id is string {
  return typeof id === "string" && isBotChatRouteId(id) && !isReservedAppSegment(id.toLowerCase());
}

export function desktopBot(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { id, name } = value as Record<string, unknown>;
  if (!isDesktopBotId(id) || typeof name !== "string") return;
  const clean = Array.from(
    name
      .slice(0, 160)
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
      .trim(),
  )
    .slice(0, 80)
    .join("");
  if (clean) return { id, name: clean };
}
