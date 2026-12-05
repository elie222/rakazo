// Apart from utf8.ts, whose byte counting needs Node: clients fold live events with this too.
/** `value.slice(0, end)` that backs off one unit when the cut would split a surrogate pair. */
export function sliceWellFormed(value: string, end: number): string {
  const before = value.charCodeAt(end - 1);
  const after = value.charCodeAt(end);
  const splits = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return value.slice(0, splits ? end - 1 : end);
}
