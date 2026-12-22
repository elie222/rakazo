import { createHash } from "node:crypto";
import type { StreamedPortableFile, WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { z } from "zod";
import type { StoredParts } from "../storage/home-incremental.js";
import { StoredPartError } from "../storage/home-incremental.js";

const Report = z.tuple([
  z.string(),
  z.union([z.literal(0), z.literal(1)]),
  z.number().int().positive(),
  z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
]);

function parseLine(line: string) {
  try {
    return Report.parse(JSON.parse(line));
  } catch (error) {
    throw new StoredPartError("Invalid workspace report", { cause: error });
  }
}

/**
 * Lets a computer leave out the large files an incremental backup already holds. The computer
 * hashes each file itself, so a change is found from its contents, never from its timestamps.
 */
export class StoredFileExport {
  static readonly plans = new WeakMap<WorkspaceExportLimits, StoredFileExport>();
  reusedBytes = 0;

  constructor(
    limits: WorkspaceExportLimits,
    private readonly stock: StoredParts | undefined,
  ) {
    StoredFileExport.plans.set(limits, this);
  }

  /**
   * One 32-byte digest of each stored part's hash. A computer that does not have a part's bytes
   * cannot work its hash out from this, so it cannot claim content it no longer holds.
   */
  get proofs() {
    const hashes = this.stock?.hashes() ?? [];
    return Buffer.concat(hashes.map((hash) => createHash("sha256").update(hash).digest()));
  }

  /** The files a computer left out, from its report of one JSON line per file. */
  files(report: Uint8Array, decodePath: (name: string) => string): StreamedPortableFile[] {
    const lines = Buffer.from(report).toString("utf8").split("\n").filter(Boolean);
    // Empty when the computer had no room to write it, and then nothing was left out.
    if (lines.length && lines.pop() !== "END") throw new StoredPartError("Incomplete report");
    return lines.map((line) => {
      const [name, executable, size, hashes] = parseLine(line);
      const body = this.stock?.file(size, hashes);
      if (!body) throw new StoredPartError("Workspace report names a part that is not stored");
      this.reusedBytes += size;
      return { path: decodePath(name), size, executable: executable === 1, body };
    });
  }
}

export type StreamAttempt = { maxBytes: number; fresh: boolean };

/** How to try a streamed save again after `error`, or undefined when that would not help. */
export function nextStreamAttempt(
  error: unknown,
  attempt: StreamAttempt,
  allowed: WorkspaceExportLimits,
  copiedFiles: number,
): StreamAttempt | undefined {
  if (error instanceof StoredPartError)
    return attempt.fresh ? undefined : { ...attempt, fresh: true };
  // A measured refusal precedes the first byte, so a budget that fits can start over.
  if (!(error instanceof WorkspaceTooLargeError) || error.limit !== "bytes" || copiedFiles) return;
  if (!error.selected) return;
  const { bytes, files } = error.selected;
  if (bytes <= attempt.maxBytes || bytes > allowed.maxBytes || files > allowed.maxFiles) return;
  return { ...attempt, maxBytes: allowed.maxBytes };
}
