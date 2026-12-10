import type { AdapterContext } from "../types.js";

/** Files a browser sends straight to storage, so they never pass through the API as base64. */
export interface DirectArtifactUpload {
  /** The most one direct upload may hold. */
  readonly maxBytes: number;
  begin(
    input: { size: number; mimeType: string },
    context: AdapterContext,
  ): Promise<{
    uploadId: string;
    url: string;
    headers: Record<string, string>;
    expiresAt: string;
  }>;
  /**
   * Stores what the browser sent as a file the artifact store owns and clears the upload.
   * Throws `DirectUploadError` when nothing arrived, or the object is empty or over `maxBytes`.
   */
  finish(
    uploadId: string,
    context: AdapterContext,
    options: { maxBytes: number },
  ): Promise<{ id: string; size: number; sha256: string }>;
}

export class DirectUploadError extends Error {
  /**
   * `missing` means the staged object is gone. A retry that already stored the artifact
   * should return that artifact instead of asking the person to upload again.
   */
  readonly code: "missing" | "invalid";

  constructor(message: string, code: "missing" | "invalid" = "invalid") {
    super(message);
    this.name = "DirectUploadError";
    this.code = code;
  }
}
