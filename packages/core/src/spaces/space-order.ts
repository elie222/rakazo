/**
 * Places the Spaces named in `spaceIds` in that order among the places they already hold.
 * Named Spaces missing from `spaces` are ignored, and the rest keep their places.
 */
export function inSpaceOrder<T extends { id: string }>(
  spaces: readonly T[],
  spaceIds: readonly string[],
): T[] {
  const byId = new Map(spaces.map((space) => [space.id, space]));
  const namedIds = new Set(spaceIds);
  const named = [...namedIds].flatMap((id) => {
    const space = byId.get(id);
    return space ? [space] : [];
  });
  let next = 0;
  return spaces.map((space) => (namedIds.has(space.id) ? named[next++]! : space));
}
