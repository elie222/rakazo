import { createHash } from "node:crypto";
import type {
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import type { StoredPart } from "../storage/home-archive.js";
import type { StoredParts } from "../storage/home-incremental.js";
import { StoredPartError } from "../storage/home-incremental.js";
import { PackedFiles, teamFolder } from "../storage/packed-files.js";
import { shouldSkipPortableWorkspaceFile } from "../storage/workspace-save-policy.js";
import { normalizeWorkspacePath } from "./screens/computer-support.js";

/**
 * Lets a computer leave out the parts a backup already holds. The computer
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

/** What a streamed save keeps of `file`, counted against the limits. */
export function keepExported(
  file: PortableFile | StreamedPortableFile,
  excluded: ReadonlySet<string> | undefined,
  copied: { bytes: number; files: number },
  limits: WorkspaceExportLimits,
) {
  let kept: typeof file | undefined;
  if (file instanceof PackedFiles) {
    // The computer already left out what a save skips.
    const packed = file.without(excluded);
    copied.files += packed?.files.length ?? 0;
    kept = packed;
  } else {
    const path = normalizeWorkspacePath(file.path);
    if (shouldSkipPortableWorkspaceFile(path) || excluded?.has(teamFolder(path))) return;
    copied.files++;
    kept = { ...file, path };
  }
  if (!kept) return;
  copied.bytes += "body" in file ? (file.size ?? 0) : file.content.length;
  if (copied.files > limits.maxFiles) throw new WorkspaceTooLargeError("files");
  if (copied.bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
  return kept;
}
