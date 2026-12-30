export interface SecretRecord {
  id: string;
  /** Opaque reference; persisted in the existing ciphertext column. */
  ref: string;
  ciphertext: string;
}

export type SecretContext = string | { recordId: string; signal?: AbortSignal };
export interface SecretPutOptions {
  recordId?: string;
  ephemeral?: boolean;
  /**
   * A store that keeps entries remotely calls this with the new entry before writing it, and does
   * not write when it rejects, so a backup can name the entry before it exists.
   */
  beforeWrite?: (entry: { recordId: string; ref: string }) => Promise<void>;
}
/** Receives the changed secret ref, or its `sha256:` digest on cross-process signals. */
export type SecretChangeListener = (ref: string) => void;

export interface ArtifactPut {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface ArtifactStreamPut {
  name: string;
  mimeType: string;
  bytes: AsyncIterable<Uint8Array>;
}
