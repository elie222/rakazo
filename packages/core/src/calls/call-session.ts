import type { MessageBlock } from "@rakazo/contracts";
import { abortableDelay } from "../primitives/async.js";
import { isApprovalAskBlock, isSecretAskBlock } from "../runs/action-approval.js";
import { isRunWorking } from "../runs/run-state.js";
import type { LiveThreadMessage, LiveThreadRun } from "../threads/thread-snapshot-events.js";

/** One line of a call's transcript. */
export type CallExchange = { role: "user" | "bot"; text: string };

/**
 * The transcript with what the bot just said: a new line, or, while it says a reply as the run
 * writes it, more of the line it is still saying.
 */
export function withBotSpeech(
  exchanges: readonly CallExchange[],
  text: string,
  continues: boolean,
): CallExchange[] {
  const last = exchanges.at(-1);
  if (!continues || last?.role !== "bot") return [...exchanges, { role: "bot", text }];
  return [...exchanges.slice(0, -1), { role: "bot", text: `${last.text} ${text}` }];
}

/**
 * Quiet gap between playback ending and opening the microphone, so the speaker's tail is not
 * heard as the caller. ponytail: one fixed delay for every room and output device; make it
 * adaptive only if a measured tail actually outruns it.
 */
export const CALL_ECHO_GUARD_MS = 600;

/** Longest a sign-out or server switch waits for pending hang-ups before it continues anyway. */
export const CALL_HANG_UP_WAIT_MS = 3_000;

/** How long a goodbye waits for a reply that may never come before hanging up anyway. */
export const CALL_FAREWELL_TIMEOUT_MS = 20_000;

/** How long the call panel keeps "Call ended" on screen after the call is over. */
export const CALL_ENDED_HOLD_MS = 2_000;

/**
 * How a call is winding down:
 * - `live`: not ending.
 * - `after_reply`: the caller said goodbye, so the call hangs up once the reply is heard;
 *   `farewellSent` once that goodbye reached the server.
 * - `bot_ended`: the bot hung up itself; its farewell is the last thing the call says.
 * - `switching`: the caller asked for another bot, which rings once this call hangs up.
 */
type CallEnding =
  | { kind: "live" }
  | { kind: "after_reply"; farewellSent: boolean }
  | { kind: "bot_ended" }
  | { kind: "switching" };

/** One call's ending, with the fallback that hangs up when a goodbye's reply never comes. */
export function createCallEnding(hangUp: () => void) {
  let ending: CallEnding = { kind: "live" };
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const disarmFallback = () => {
    clearTimeout(fallback);
    fallback = undefined;
  };
  // A second goodbye replaces the fallback, and the old one must not end a later call.
  const armFallback = () => {
    disarmFallback();
    fallback = setTimeout(hangUp, CALL_FAREWELL_TIMEOUT_MS);
  };
  // Explicit state transitions keep the fallback timer in sync with the ending state:
  // `live` and `switching` never hold a farewell timer; `bot_ended` always arms one.
  const transition = (next: CallEnding, options?: { armFallback?: boolean }) => {
    ending = next;
    if (next.kind === "live" || next.kind === "switching") disarmFallback();
    else if (next.kind === "bot_ended" || options?.armFallback) armFallback();
  };
  return {
    get current(): CallEnding {
      return ending;
    },
    /** Every path back to listening hangs up instead. */
    hangsUpAfterReply(): boolean {
      return ending.kind === "after_reply" || ending.kind === "bot_ended";
    },
    /** The caller said goodbye; `withFallback` also hangs up if no reply comes in time. */
    callerSaidGoodbye(withFallback: boolean): void {
      if (ending.kind !== "live" && ending.kind !== "after_reply") return;
      const next: CallEnding =
        ending.kind === "live" ? { kind: "after_reply", farewellSent: false } : ending;
      transition(next, { armFallback: withFallback });
    },
    farewellSent(): void {
      if (ending.kind === "after_reply") transition({ kind: "after_reply", farewellSent: true });
    },
    botEnded(): void {
      transition({ kind: "bot_ended" });
    },
    switching(): void {
      transition({ kind: "switching" });
    },
    reset(): void {
      transition({ kind: "live" });
    },
  };
}

/**
 * The turns a call has sent and not yet seen land. The server checks durable user
 * messages when a call closes, so a hang-up must follow every write still in flight.
 */
export function createCallSendTracker() {
  const pending = new Map<string, Set<Promise<unknown>>>();
  /** Closes still waiting on sends or in flight. */
  const closing = new Set<Promise<void>>();
  return {
    /** Holds `callId`'s close until `request` settles; the returned release forgets it. */
    track(callId: string, request: Promise<unknown>): () => void {
      const sends = pending.get(callId) ?? new Set<Promise<unknown>>();
      sends.add(request);
      pending.set(callId, sends);
      return () => {
        sends.delete(request);
        if (sends.size === 0) pending.delete(callId);
      };
    },
    /**
     * Runs `close` now, or once `callId`'s in-flight sends settle. Failures are dropped; the
     * returned promise settles when `close` does.
     */
    closeAfterSends(callId: string, close: () => Promise<unknown>): Promise<void> {
      const sends = [...(pending.get(callId) ?? [])];
      const closed = (sends.length === 0 ? close() : Promise.allSettled(sends).then(close)).then(
        () => undefined,
        () => undefined,
      );
      closing.add(closed);
      void closed.then(() => closing.delete(closed));
      return closed;
    },
    /**
     * Waits at most `CALL_HANG_UP_WAIT_MS` for every close still pending. A close that lands
     * later may run with whatever session exists by then, so callers drop it after this.
     */
    async closesSettled(): Promise<void> {
      const landed = new AbortController();
      void Promise.all(closing).then(() => landed.abort());
      await abortableDelay(CALL_HANG_UP_WAIT_MS, landed.signal);
    },
  };
}

/** The parts of the call's thread that decide what a spoken turn does. */
export type CallThread = {
  run: { id: string; status: string } | null;
  /** Every active run; `run` is only the one the thread shows first. */
  activeRuns?: readonly { id: string; status: string }[];
  messages: readonly { id: string; runId?: string; blocks: readonly MessageBlock[] }[];
};

/**
 * What the caller's finished turn does:
 * - `enter_code`: the bot asked for a code or password; it is typed on screen, never spoken.
 * - `approve_on_screen`: the bot asked for an approval, which is only granted next to its details.
 * - `answer`: the spoken reply answers the bot's open question.
 * - `follow_up`: the bot is still working; the turn steers that run.
 * - `send`: a new message.
 */
export type CallTurn =
  | { kind: "enter_code" }
  | { kind: "approve_on_screen"; messageId: string; runId: string }
  | { kind: "answer"; messageId: string; runId: string; answer: string }
  | { kind: "follow_up" }
  | { kind: "send" };

export function callTurn(thread: CallThread | null, text: string): CallTurn {
  // A code asked by any waiting run is never spoken, whichever run the thread shows first.
  if (pendingCallSecretAsk(thread)) return { kind: "enter_code" };
  const ask = pendingCallAsk(thread, thread?.run);
  if (ask?.blocks.some(isApprovalAskBlock)) {
    return { kind: "approve_on_screen", messageId: ask.message.id, runId: ask.runId };
  }
  if (ask) {
    return { kind: "answer", messageId: ask.message.id, runId: ask.runId, answer: text };
  }
  return isRunWorking(thread?.run?.status) ? { kind: "follow_up" } : { kind: "send" };
}

/** A follow-up receipt has no run id. Its words may also start a later continuation. */
export function failedCallTurn(
  thread: { run: LiveThreadRun | null; messages: readonly LiveThreadMessage[] } | null,
  callId: string,
  expected: string | null,
  steered: string | undefined,
) {
  const run = thread?.run;
  if (run?.status !== "failed") return;
  if (expected || !steered) return run.id === expected ? run : undefined;
  if (run.id === steered) return run;
  if (run.trigger !== "follow_up" || !run.createdAt) return;
  const last = thread?.messages.findLast((message) => message.role === "user");
  if (last?.callId === callId && last.createdAt && run.createdAt >= last.createdAt) return run;
}

/** The status the thread shows for `runId`, among its active runs or as its run. */
export function callRunStatus(thread: CallThread | null, runId: string): string | undefined {
  const run =
    thread?.activeRuns?.find((active) => active.id === runId) ??
    (thread?.run?.id === runId ? thread.run : undefined);
  return run?.status;
}

/** The bot is waiting on a code or password, which the call must not listen for. */
export function pendingCallSecretAsk(thread: CallThread | null): boolean {
  // Every waiting run counts, so a code is never heard. In a shared space that includes other
  // members' runs: holding the mic for their code is the safe way to be wrong.
  const runs = [thread?.run, ...(thread?.activeRuns ?? [])];
  return runs.some((run) => pendingCallAsk(thread, run)?.blocks.some(isSecretAskBlock));
}

/**
 * The newest card `run` asked while waiting, with its unanswered asks. Spoken answers go only to
 * the run the thread shows first: other active runs can belong to other members of a shared
 * space, who alone may answer them.
 */
function pendingCallAsk(
  thread: CallThread | null,
  run: { id: string; status: string } | null | undefined,
) {
  if (run?.status !== "waiting_input") return undefined;
  const message = thread?.messages.findLast(
    (candidate) => candidate.runId === run.id && candidate.blocks.some(unansweredAsk),
  );
  return message && { message, runId: run.id, blocks: message.blocks.filter(unansweredAsk) };
}

function unansweredAsk(block: MessageBlock): boolean {
  return block.kind === "ask" && block.status !== "answered";
}
