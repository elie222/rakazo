import { isBotChatRouteId, isReservedAppSegment } from "@rakazo/core";

export function desktopBot(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { id, name } = value as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    !isBotChatRouteId(id) ||
    isReservedAppSegment(id.toLowerCase()) ||
    typeof name !== "string"
  )
    return;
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
