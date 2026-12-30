import type { PageWidget, PageWidgetLayout } from "@rakazo/contracts";

/** Never stringify a connector response. Only explicitly selected scalar fields leave the Page. */
export function widgetValues(widget: PageWidgetLayout, data: unknown): PageWidget["items"] {
  return widget.fields.map(({ label, path }) => {
    let value = data;
    for (const key of path) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[key];
    }
    const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
    return { label, value: Array.from(text).slice(0, 64).join("") || "—" };
  });
}
