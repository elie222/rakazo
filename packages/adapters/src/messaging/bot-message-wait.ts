export const MIN_BOT_MESSAGE_WAIT_SECONDS = 1;
export const MAX_BOT_MESSAGE_WAIT_SECONDS = 120;

export type BotMessageWaitOutcomeInput =
  | {
      state: "completed";
      runId: string;
      reply: string;
    }
  | {
      state: "waiting_input";
      runId: string;
    }
  | {
      state: "failed" | "cancelled";
      runId: string;
      error?: string;
    }
  | {
      state: "timeout";
      runId: string;
    };

export type BotMessageWaitResult =
  | {
      ok: true;
      runId: string;
      reply: string;
      suppressAutoReturn: true;
    }
  | {
      ok: true;
      runId: string;
      waitingInput: true;
      suppressAutoReturn: false;
    }
  | {
      ok: true;
      runId: string;
      pending: true;
      suppressAutoReturn: false;
    }
  | {
      ok: false;
      runId: string;
      status: "failed" | "cancelled";
      error?: string;
      suppressAutoReturn: true;
    };

/**
 * Validate and clamp optional `wait_s` for `message_bot` (#8026).
 * Returns null when omitted so existing fire-and-forget behavior is unchanged.
 */
export function clampBotMessageWaitSeconds(
  waitS: number | null | undefined,
  maxWaitS = MAX_BOT_MESSAGE_WAIT_SECONDS,
): number | null {
  if (waitS == null) return null;
  if (!Number.isSafeInteger(waitS) || waitS < MIN_BOT_MESSAGE_WAIT_SECONDS) {
    throw new Error(`wait_s must be an integer >= ${MIN_BOT_MESSAGE_WAIT_SECONDS}.`);
  }
  return Math.min(waitS, maxWaitS);
}

/**
 * Shape the inline result for an awaited `message_bot` call and indicate whether
 * the automatic return-to-sender wake should be suppressed.
 */
export function formatBotMessageWaitResult(
  input: BotMessageWaitOutcomeInput,
): BotMessageWaitResult {
  switch (input.state) {
    case "completed":
      return {
        ok: true,
        runId: input.runId,
        reply: input.reply,
        suppressAutoReturn: true,
      };
    case "waiting_input":
      return {
        ok: true,
        runId: input.runId,
        waitingInput: true,
        suppressAutoReturn: false,
      };
    case "timeout":
      return {
        ok: true,
        runId: input.runId,
        pending: true,
        suppressAutoReturn: false,
      };
    case "failed":
    case "cancelled":
      return {
        ok: false,
        runId: input.runId,
        status: input.state,
        ...(input.error ? { error: input.error } : {}),
        suppressAutoReturn: true,
      };
  }
}
