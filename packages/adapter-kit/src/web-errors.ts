/**
 * The web provider refused for now (rate limited or temporarily unavailable) and said to try again
 * later. Nothing is wrong with the request, so another way to read the page may still work.
 */
export class WebProviderBusyError extends Error {
  readonly code = "WEB_PROVIDER_BUSY";
  /** How long the provider asked to wait before trying again, when it said. */
  readonly retryAfterMs: number | undefined;
  constructor(message: string, options?: { cause?: unknown; retryAfterMs?: number }) {
    super(message, options);
    this.name = "WebProviderBusyError";
    this.retryAfterMs = options?.retryAfterMs;
  }
}
