/**
 * Optional auto-allow check for a consequential tool call. Core still runs when
 * no hosted verifier is configured; the LLM judge is the default adapter.
 */
export interface AutoReviewCapabilities {
  /** True when the adapter never leaves the process (tests / Playwright). */
  offline?: boolean;
  /** True when a hosted vendor key is not required. */
  keyless?: boolean;
}

export type AutoReviewDecision = "pass" | "ask" | "error";

export interface AutoReviewMatchingRule {
  effect: string;
  matchKind: string;
  matchValue: string;
}

export interface AutoReviewRequest {
  toolName: string;
  connectorKind: string;
  /** Caller must already redact secrets and sensitive keys. */
  args: Record<string, unknown>;
  userTask: string;
  botDescription: string;
  matchingRules: AutoReviewMatchingRule[];
  /**
   * A web_fetch to a site the run was not given. `args` is then only the full URL, and
   * `userTask` only the owner's own words (their message or the routine's instructions), never
   * tool results or inbound messages, so injected text cannot argue for the site.
   */
  newSite?: boolean;
  /**
   * A save to the bot's memory or skills after the run took in outside content. The bot reads
   * both as trusted context in every later run, so the saved text is judged as a standing
   * instruction.
   */
  savedContextWrite?: boolean;
  /**
   * A command, page action or desktop input on the bot's own computer after the run took in
   * outside content. `userTask` is then only the owner's own words; `args` is bounded by the
   * caller, a browser action names the page it acts on, and a long command keeps every address
   * it names.
   */
  ownComputerAction?: boolean;
  /**
   * The owner's own earlier messages in this chat, oldest first, before `userTask`: never a tool
   * result or anyone else's message. Redacted and capped by the caller.
   */
  ownerMessages?: string[];
  /**
   * Recipients, sites, payees or accounts in `args` that outside content read during the run holds
   * and the owner's own words do not, worked out by the server. Taken from `args`, so already
   * redacted.
   */
  outsideOnlyTargets?: string[];
}

export interface AutoReviewResult {
  decision: AutoReviewDecision;
  reason?: string;
  model: string;
}
