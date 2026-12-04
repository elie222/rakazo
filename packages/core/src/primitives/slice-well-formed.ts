// Apart from utf8.ts, whose byte counting needs Node: clients fold live events with this too.
/** True when slicing `value` at `index` would split a UTF-16 surrogate pair. */
export function splitsSurrogatePair(value: string, index: number): boolean {
  if (index <= 0 || index >= value.length) return false;
  const before = value.charCodeAt(index - 1);
  const after = value.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** `value.slice(0, end)` that backs off one unit when the cut would split a surrogate pair. */
export function sliceWellFormed(value: string, end: number): string {
  return value.slice(0, splitsSurrogatePair(value, end) ? end - 1 : end);
}
