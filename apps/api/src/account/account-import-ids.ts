/**
 * Bots name pages inside their words as `[title](page:id)`, which whole-value ids miss. Any
 * block's text can carry one (a reply, an ask, a message to another bot), so every string is
 * rewritten.
 */
export function remapPageLinks(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string")
    return value.replace(
      /\(page:([A-Za-z0-9_-]{1,64})\)/g,
      (_link, id: string) => `(page:${ids.get(id) ?? id})`,
    );
  if (Array.isArray(value)) return value.map((item) => remapPageLinks(item, ids));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, remapPageLinks(item, ids)]),
    );
  return value;
}

/** Replaces every string that is exactly a mapped id; ids are random, so text never collides. */
export function remapIds(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => remapIds(item, ids));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, remapIds(item, ids)]),
    );
  return value;
}
