import { i18n } from "@lingui/core";

export function nameList(names: string[], locale: string) {
  // Not every mobile engine has ListFormat; a plain list still reads.
  if (typeof Intl.ListFormat === "function") {
    return new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  }
  const last = names.at(-1) ?? "";
  if (names.length < 2) return last;
  return i18n._({
    id: "{names} and {last}",
    message: "{names} and {last}",
    values: { names: names.slice(0, -1).join(", "), last },
  });
}
