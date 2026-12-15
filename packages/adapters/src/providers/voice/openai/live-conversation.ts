import type { RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";
import { hasWords, LiveTranscript } from "./live-transcript.js";

/** RMS of a PCM16 chunk above which the model is speaking; its stream never pauses. */
const LOUD = 250;
/** Keeps the pauses inside a sentence. */
const HANGOVER_MS = 400;
/** The caller's last words can be transcribed just after the delegation they caused. */
const LATE_WORDS_MS = 250;
const MISSING_WORDS_MS = 1_000;
const CLOSE_GRACE_MS = 3_000;

/** Whether a chunk of PCM16 holds speech rather than silence or faint noise. */
export function isLoud(pcm: Buffer): boolean {
  const samples = pcm.length >> 1;
  if (!samples) return false;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / samples) > LOUD;
}

/** Why the service ended a session nobody here closed. */
function endReason(reason: string | undefined): string {
  if (reason === "expired") return "The call reached the longest time the voice service allows.";
  if (reason === "content") return "The voice service ended the call because of its content rules.";
  return "The voice service ended the call.";
}

/**
 * One GPT Live conversation, whichever connection carries it: turns its audio, word fragments
 * and delegations into events for the call. Reports nothing more once it is closing.
 */
export class LiveConversation {
  private readonly transcript: LiveTranscript;
  private closing: Promise<void> | undefined;
  private endedBecause: string | undefined;
  private lastLoudAt = Number.NEGATIVE_INFINITY;
  private heldQuiet: Buffer | undefined;
  /** Delegations waiting for the words that caused them to finish arriving. */
  private waiting: { callId: string; timer: ReturnType<typeof setTimeout> }[] = [];
  private lastWordAt = Number.NEGATIVE_INFINITY;
  private wordsSinceDelegation = false;
  private confirmClosed!: () => void;
  private readonly sessionClosed = new Promise<void>((resolve) => {
    this.confirmClosed = resolve;
  });

  constructor(
    private readonly onEvent: RealtimeVoiceSessionRequest["onEvent"],
    /** The service says when the caller's turn is over, with `partyTurnEnded`. */
    options: { partyTurnsEnd?: boolean } = {},
  ) {
    this.transcript = new LiveTranscript(
      (speaker, text, relayed) =>
        onEvent({ type: "transcript", speaker, text, ...(relayed ? { relayed } : {}) }),
      options.partyTurnsEnd,
    );
  }

  /** The model's next chunk of PCM16; the silence between its sentences is left out. */
  play(pcm: Buffer): void {
    if (this.closing) return;
    const now = Date.now();
    if (isLoud(pcm)) {
      // The chunk before the first loud one holds the soft start of the word.
      if (this.heldQuiet) this.emitAudio(this.heldQuiet);
      this.lastLoudAt = now;
      this.transcript.agentAudible();
    } else if (now - this.lastLoudAt > HANGOVER_MS) {
      this.heldQuiet = pcm;
      return;
    }
    this.heldQuiet = undefined;
    this.emitAudio(pcm);
  }

  /** Words of the caller; `at` is their place on the session's clock. */
  heard(text: string | undefined, at = 0): void {
    if (!text || this.closing) return;
    this.transcript.add("party", text, at);
    if (hasWords(text)) this.onEvent({ type: "party_speaking" });
    this.lastWordAt = Date.now();
    this.wordsSinceDelegation = true;
    for (const entry of this.waiting) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(this.releaseDelegations, LATE_WORDS_MS);
    }
  }

  partyTurnEnded(): void {
    if (!this.closing) this.transcript.partyTurnEnded();
  }

  /** Words of the model. */
  said(text: string | undefined, at = 0): void {
    if (text && !this.closing) this.transcript.add("agent", text, at);
  }

  /** The model handed a request over; reported once the words that caused it are in. */
  delegated(callId: string | undefined): void {
    if (!callId || this.closing) return;
    const settled = this.lastWordAt + LATE_WORDS_MS - Date.now();
    const delay = this.wordsSinceDelegation ? Math.max(0, settled) : MISSING_WORDS_MS;
    this.waiting.push({ callId, timer: setTimeout(this.releaseDelegations, delay) });
  }

  /** The model read a result it is to say out loud, at this point of the session's clock. */
  readResult(at = Number.POSITIVE_INFINITY): void {
    this.transcript.relayFrom(at);
  }

  /** The service closed the session, on its own or because `close` asked for it. */
  serviceClosed(reason: string | undefined): void {
    this.endedBecause = endReason(reason);
    this.confirmClosed();
  }

  /** The connection is gone; `error` says why, unless it was closed on purpose. */
  ended(error: string | undefined): void {
    this.confirmClosed();
    this.stop();
    const reason = this.closing ? undefined : (this.endedBecause ?? error);
    this.onEvent(reason ? { type: "closed", error: reason } : { type: "closed" });
  }

  /** Reports the last words, asks the service to finish, and drops the connection after it did. */
  close(connection: { finish(): void; drop(): Promise<void> }): Promise<void> {
    this.closing ??= (async () => {
      this.stop();
      connection.finish();
      const timer = setTimeout(this.confirmClosed, CLOSE_GRACE_MS);
      await this.sessionClosed;
      clearTimeout(timer);
      await connection.drop();
    })();
    return this.closing;
  }

  private emitAudio(pcm: Buffer): void {
    this.onEvent({ type: "audio", payload: pcm.toString("base64") });
  }

  private readonly releaseDelegations = () => {
    const ready = this.waiting;
    this.waiting = [];
    this.transcript.finish("party");
    this.wordsSinceDelegation = false;
    for (const { callId, timer } of ready) {
      clearTimeout(timer);
      this.onEvent({ type: "delegation", callId });
    }
  };

  private stop(): void {
    for (const { timer } of this.waiting) clearTimeout(timer);
    this.waiting = [];
    this.transcript.finishAll();
  }
}
