/** Count JSON content as it arrives. The final encoder still checks framing and indentation. */
export function exportBudget(bytes: number, tooLarge: () => Error) {
  return {
    get remaining() {
      return bytes;
    },
    spend(value: unknown) {
      bytes -= Buffer.byteLength(JSON.stringify(value));
      if (bytes < 0) throw tooLarge();
    },
  };
}

// Plan reads from stored sizes, independently of what the final format omits or escapes.
// Read a large row alone so the normal decoder and output budget can judge it.
export function* exportBatches<T extends { bytes: number }>(rows: T[]) {
  let start = 0;
  let bytes = 0;
  for (const [index, row] of rows.entries()) {
    if (index > start && bytes + row.bytes > 1024 * 1024) {
      yield rows.slice(start, index);
      start = index;
      bytes = 0;
    }
    bytes += row.bytes;
  }
  if (start < rows.length) yield rows.slice(start);
}
