/** Keeps a chosen space valid when the list arrives or the saved id no longer exists. */
export function chooseSpaceId(
  current: string | null | undefined,
  spaces: readonly { id: string }[],
  preferred?: string | null,
): string {
  if (current && spaces.some((space) => space.id === current)) return current;
  if (preferred && spaces.some((space) => space.id === preferred)) return preferred;
  return spaces[0]?.id ?? "";
}
