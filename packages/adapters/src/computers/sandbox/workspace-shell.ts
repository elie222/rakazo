import { shellQuote } from "../screens/computer-support.js";

/**
 * The `find -printf` format every listing uses: the path below the starting point, type, size and
 * octal mode, each NUL-terminated so any file name survives.
 */
export const FIND_ENTRY_FORMAT = "%P\\0%y\\0%s\\0%m\\0";

interface FoundEntry {
  /** `find`'s `%y`: `f` file, `d` directory, `l` link and so on. */
  type: string;
  size: number;
  mode: number;
  path: string;
}

/** GNU find's `%y` codes. */
const FIND_TYPE = /^[bcdpflsD]$/;

/** Reads the output of `find -printf FIND_ENTRY_FORMAT`. */
export function parseFindEntries(output: string): FoundEntry[] {
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 4 !== 0) throw new Error("malformed file listing");
  const entries: FoundEntry[] = [];
  for (let index = 0; index < fields.length; index += 4) {
    const [path = "", type = "", size = "", mode = ""] = fields.slice(index, index + 4);
    const bytes = Number(size);
    if (
      !path ||
      !FIND_TYPE.test(type) ||
      !/^\d+$/.test(size) ||
      !Number.isSafeInteger(bytes) ||
      !/^[0-7]{1,4}$/.test(mode)
    ) {
      throw new Error("malformed file listing");
    }
    entries.push({ type, size: bytes, mode: Number.parseInt(mode, 8), path });
  }
  return entries;
}

/** An entry `find` reports as vanished mid-walk; the rest of the walk is intact. */
export const VANISHED_ENTRY_ERROR = "No such file or directory";

const TAR_FAILURE_SUMMARY = "Exiting with failure status due to previous errors";

/**
 * tar reports these for a file that vanished or changed while it was archived. A file that shrank
 * ("padding with zeros") is left out: its archived bytes are not the file's.
 */
export const ARCHIVE_TOLERATED_ERRORS = [
  VANISHED_ENTRY_ERROR,
  "File removed before we read it",
  "file changed as we read it",
];

/** `grep` arguments matching a line that ends with any of `errors`. */
export function grepLineEndings(errors: readonly string[]): string {
  return errors.map((error) => `-e ${shellQuote(`${error}$`)}`).join(" ");
}

// A full disk can leave an empty error file. Require a specific diagnostic, and
// distinguish grep's "no other lines" (1) from failure to read the file (2).
export function onlyArchiveErrors(file: "errors" | "find-errors", reasons: readonly string[]) {
  const allowed = file === "errors" ? [...reasons, TAR_FAILURE_SUMMARY] : reasons;
  return `grep -q ${grepLineEndings(reasons)} "$archive.${file}" && { grep -qv ${grepLineEndings(allowed)} "$archive.${file}"; [ "$?" -eq 1 ]; }`;
}
