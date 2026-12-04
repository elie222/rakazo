import { humanizeToolName } from "../messages/events.js";

export function mcpEventLabel(item: { name: string; title?: string }): string {
  return (
    item.title?.trim() ||
    humanizeToolName(item.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " "))
  );
}

export function readMcpEventArguments(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.trim() || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
