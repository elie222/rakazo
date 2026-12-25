export type CloudAgentStatus = "running" | "finished" | "failed" | "cancelled" | "expired";

export interface CloudAgentCapabilities {
  launch: boolean;
  reply: boolean;
  cancel: boolean;
  /** True when the adapter never leaves the process (tests / Playwright). */
  offline?: boolean;
}

export type CloudAgentImage = { data: string; mimeType: string } | { url: string };

export interface CloudAgentLaunchRequest {
  /** Repeated launches with this key must resolve to the same remote agent. */
  idempotencyKey: string;
  prompt: string;
  repository?: string;
  images?: CloudAgentImage[];
  openPr?: boolean;
  signal?: AbortSignal;
}

export interface CloudAgentHandle {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  /** Latest remote run id when the vendor exposes one (needed for cancel). */
  latestRunId?: string;
}

export interface CloudAgentSnapshot {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  branch?: string;
  prUrl?: string;
  latestRunId?: string;
  /** The agent's closing message, once the run has ended. */
  report?: string;
}

/** A file the agent made, read from the provider only when asked. */
export interface CloudAgentFile {
  path: string;
  size: number;
  read(maxBytes: number): Promise<Uint8Array>;
}

export interface CloudAgentReplyRequest {
  prompt: string;
  images?: CloudAgentImage[];
  signal?: AbortSignal;
}

/**
 * A provider definitively refused a request. `not_found` means the agent or run no
 * longer exists; `expired` means the agent can no longer accept runs.
 */
export class CloudAgentRequestRejected extends Error {
  constructor(readonly reason: "invalid" | "not_found" | "expired" = "invalid") {
    super("Cloud agent request was rejected. Check the provider configuration and request.");
    this.name = "CloudAgentRequestRejected";
  }
}

/**
 * The provider refused the credential, rate limited the request, or failed before
 * a mutation was sent. None says anything about the agent itself and nothing was
 * accepted, so callers retry instead of failing it.
 */
export class CloudAgentRetryLater extends Error {
  constructor(
    readonly reason: "credential" | "rate_limited" | "unavailable",
    readonly retryAfterMs?: number,
  ) {
    super(
      reason === "credential"
        ? "Cloud agent credential was rejected."
        : reason === "rate_limited"
          ? "Cloud agent requests are rate limited."
          : "Cloud agent provider is unavailable.",
    );
    this.name = "CloudAgentRetryLater";
  }
}
