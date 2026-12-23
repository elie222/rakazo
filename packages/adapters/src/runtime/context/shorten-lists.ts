import { isJsonTextPart } from "./context-selection.js";

/** Cuts every array longer than `keep` to its first and last items, with a count between them. */
function cutLists(value: unknown, keep: number): unknown {
  if (Array.isArray(value)) {
    if (value.length <= keep) return value.map((item) => cutLists(item, keep));
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    return [
      ...value.slice(0, head).map((item) => cutLists(item, keep)),
      { contextOmittedItems: value.length - keep },
      ...value.slice(value.length - tail).map((item) => cutLists(item, keep)),
    ];
  }
  if (!value || typeof value !== "object") return value;
  // MCP results carry their JSON as text.
  if (isJsonTextPart(value))
    return { ...value, text: JSON.stringify(cutLists(JSON.parse(value.text), keep)) };
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, cutLists(item, keep)]),
  );
}

/**
 * Leaves whole items out of the longest lists until JSON fits `size`, so the result stays valid
 * and keeps the fields beside a list, such as its cursor. Undefined when that is not enough.
 */
export function shortenJsonLists(source: string, size: number): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  let best: string | undefined;
  let low = 1;
  // An item and its comma take at least two characters.
  let high = Math.floor(size / 2);
  while (low <= high) {
    const keep = Math.floor((low + high) / 2);
    const encoded = JSON.stringify(cutLists(payload, keep));
    if (encoded.length <= size) {
      best = encoded;
      low = keep + 1;
    } else high = keep - 1;
  }
  return best;
}
