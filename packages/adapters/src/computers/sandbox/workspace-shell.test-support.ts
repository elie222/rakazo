/** One record of `find -printf FIND_ENTRY_FORMAT`, for fakes that emulate a listing. */
export function findEntryRecord(
  type: string,
  size: number,
  mode: number | string,
  path: string,
): string {
  return `${path}\0${type}\0${size}\0${typeof mode === "number" ? mode.toString(8) : mode}\0`;
}
