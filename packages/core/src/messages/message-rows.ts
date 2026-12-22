export function messageRowId(id: string, ...folds: ReadonlyMap<string, string>[]) {
  return folds.reduce((row, fold) => fold.get(row) ?? row, id);
}

/** Keep links on the rendered row when a later page or reply folds their original anchor. */
export function sideChatLinksByRow<T>(
  links: ReadonlyMap<string, T[]> | undefined,
  markerOf: ReadonlyMap<string, string>,
  expanded: ReadonlySet<string>,
  ...folds: ReadonlyMap<string, string>[]
) {
  if (!links?.size || (!markerOf.size && !folds.some((map) => map.size))) return links;
  const rows = new Map<string, T[]>();
  for (const [id, entries] of links) {
    const marker = markerOf.get(id);
    const rowId = messageRowId(marker && !expanded.has(marker) ? marker : id, ...folds);
    const previous = rows.get(rowId);
    if (previous) previous.push(...entries);
    else rows.set(rowId, [...entries]);
  }
  return rows;
}
