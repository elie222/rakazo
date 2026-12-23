import { createHash } from "node:crypto";
import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import type { StoredPart } from "../storage/home-archive.js";
import type { StoredParts } from "../storage/home-incremental.js";
import { StoredPartError } from "../storage/home-incremental.js";

/**
 * Lets a computer leave out the parts of large files a backup already holds. The computer
 * hashes each part itself, so a change is found from its contents, never from its timestamps.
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

  /** A part the computer named instead of sending. */
  part(hash: string, length: number) {
    const part = this.stock?.part(hash, length);
    if (!part) throw new StoredPartError("The computer named a part that is not stored");
    this.reusedBytes += length;
    return part;
  }

  read(part: StoredPart) {
    if (!this.stock) throw new StoredPartError("No stored parts to read");
    return this.stock.read(part.hash);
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
