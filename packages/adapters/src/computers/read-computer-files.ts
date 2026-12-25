import type { ComputerFile, ComputerFiles } from "@rakazo/adapter-kit";

export type ComputerFileRead = { path: string } & ({ file: ComputerFile } | { error: string });

/** Reads the files of one call, one at a time, and stops once they pass its limit together. */
export async function* readComputerFiles(
  { paths, maxTotalBytes = Number.POSITIVE_INFINITY }: ComputerFiles,
  read: (path: string) => Promise<ComputerFile>,
): AsyncGenerator<ComputerFileRead> {
  let total = 0;
  for (const path of paths) {
    let file: ComputerFile;
    try {
      file = await read(path);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not be read";
      yield { path, error: `Could not attach ${path}: ${reason}` };
      continue;
    }
    total += file.content.byteLength;
    if (total > maxTotalBytes) {
      yield {
        path,
        error: `Could not attach ${path}: the attached files exceed ${maxTotalBytes} bytes together`,
      };
      return;
    }
    yield { path, file };
  }
}
