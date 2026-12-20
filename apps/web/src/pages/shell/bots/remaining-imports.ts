export function hasRemainingImports(
  rows: readonly { id: string }[],
  reviewed: string | null,
  created: ReadonlyMap<string, unknown>,
  groupsPending: boolean,
) {
  return groupsPending || rows.some(({ id }) => id !== reviewed && !created.has(id));
}
