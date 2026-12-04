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

type McpEventFilterEdit = { name: string; kind: string; value: string };

function filterValue(edit: McpEventFilterEdit): string | boolean | number | undefined {
  if (edit.kind === "choice") return edit.value.slice("choice:".length);
  if (edit.kind === "boolean") return edit.value === "true";
  if (edit.kind !== "number" && edit.kind !== "integer") return edit.value;
  const value = Number(edit.value);
  if (!Number.isFinite(value) || (edit.kind === "integer" && !Number.isInteger(value))) return;
  return value;
}

/** Overlay only the fields that were edited, preserving arguments that need the JSON editor. */
export function applyMcpEventFilterEdits(
  text: string,
  edits: readonly McpEventFilterEdit[],
): { arguments: Record<string, unknown> } | { error: "json" | "numeric" } {
  const args = readMcpEventArguments(text);
  if (!args) return { error: "json" };
  for (const edit of edits) {
    if (edit.value === "") {
      delete args[edit.name];
      continue;
    }
    const value = filterValue(edit);
    if (value === undefined) return { error: "numeric" };
    Object.defineProperty(args, edit.name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { arguments: args };
}
