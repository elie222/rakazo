import type { ComputerFile, ComputerFiles } from "@rakazo/adapter-kit";

/** A file from the bot's computer that a call sends, as its approval card shows it. */
export interface CallFile {
  /** The path as the bot wrote it. */
  path: string;
  /** The field of the call the file is for. */
  field: string;
  /** The path a person sees, which tells where the file really is. */
  place: string;
  name: string;
  size: number;
  /** SHA-256 of the contents; empty when the file could not be read. */
  hash: string;
  error?: string;
  /** Not the file the last card showed. */
  changed?: true;
}

type ComputerFileRead = { path: string; field: string } & (
  | { file: ComputerFile }
  | { error: string }
);

/** Reads the files of one call, one at a time, and stops once they pass its limit together. */
export async function* readComputerFiles(
  { files, maxTotalBytes = Number.POSITIVE_INFINITY }: ComputerFiles,
  read: (path: string) => Promise<ComputerFile>,
): AsyncGenerator<ComputerFileRead> {
  let total = 0;
  for (const { path, field } of files) {
    let file: ComputerFile;
    try {
      file = await read(path);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not be read";
      yield { path, field, error: `Could not attach ${path} as ${field}: ${reason}` };
      continue;
    }
    total += file.content.byteLength;
    if (total > maxTotalBytes) {
      yield {
        path,
        field,
        error: `Could not attach ${path} as ${field}: the attached files exceed ${maxTotalBytes} bytes together`,
      };
      return;
    }
    yield { path, field, file };
  }
}
