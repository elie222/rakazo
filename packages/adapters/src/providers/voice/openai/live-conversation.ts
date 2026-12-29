import type { RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";
import { LIVE_VOICE_LONGEST_PAUSE_MS } from "@rakazo/contracts/voice-live";
import { pcmMs } from "../../../voice/pcm-duration.js";
import { CallerLoudness, isLoud } from "../../../voice/pcm-loudness.js";
import { hasWords, LiveTranscript } from "./live-transcript.js";
import { QuietTopUp } from "./quiet-top-up.js";

/** Keeps the pauses inside a sentence. */
const HANGOVER_MS = 400;
/** The start of a speech is gathered up to this, so that chunks which come late leave no gap. */
const RESERVE_MS = 300;
/** Sustained caller speech required before interrupting an audible bot reply. */
const BARGE_IN_MS = 120;
/** If no words are transcribed within this quiet window after barge-in, resume playback. */
const BARGE_IN_RESUME_MS = 1_500;
/** The caller's last words can be transcribed just after the delegation they caused. */
const LATE_WORDS_MS = 250;
const MISSING_WORDS_MS = 1_000;
const CLOSE_GRACE_MS = 3_000;
/** Longer pieces are refused: by bytes on a ChatGPT sign-in, by tokens, never more, with a key. */
const MAX_TEXT_BYTES = 500;

/** Cuts text into pieces GPT Live accepts, between characters. */
export function textPieces(text: string): string[] {
  const pieces: string[] = [];
  let piece = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > MAX_TEXT_BYTES) {
      pieces.push(piece);
      piece = "";
      bytes = 0;
    }
    piece += character;
    bytes += size;
  }
  if (piece) pieces.push(piece);
  return pieces;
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
  private refused = false;
  /** Quiet since the last loud chunk, by its own length: a chunk that is late is no silence. */
  private quietMs = Number.POSITIVE_INFINITY;
  private heldQuiet: Buffer | undefined;
  /** Before the first words of a session, nobody here knows how long the caller heard nothing. */
  private leftOutMs = Number.POSITIVE_INFINITY;
  /** The start of a speech, until it is long enough for the player to begin with. */
  private gathered:
    | { quietSince: number; timer: ReturnType<typeof setTimeout>; chunks: Buffer[]; ms: number }
    | undefined;
  /** When the player will have played all it was given. */
  private playsUntil = 0;
  /** The same for the last loud chunk: the model's quiet can arrive while its speech still plays. */
  private loudUntil = 0;
  private readonly quietTopUp = new QuietTopUp();
  /** Delegations waiting for the words that caused them to finish arriving. */
  private waiting: { callId: string; timer: ReturnType<typeof setTimeout> }[] = [];
  private lastWordAt = Number.NEGATIVE_INFINITY;
  private wordsSinceDelegation = false;
  private callerSpoke = false;
  private readonly callerLoudness = new CallerLoudness();
  private bargeInMs = 0;
  private interrupted = false;
  private bargeInWordsHeard = false;
  private bargeInQuietMs = 0;
  private confirmClosed!: () => void;
  private readonly sessionClosed = new Promise<void>((resolve) => {
    this.confirmClosed = resolve;
  });

  constructor(
    private readonly onEvent: RealtimeVoiceSessionRequest["onEvent"],
    /** The service says when the caller's turn is over, with `partyTurnEnded`. */
    private readonly options: {
      partyTurnsEnd?: boolean;
      onCaption?: RealtimeVoiceSessionRequest["onCaption"];
      /**
       * The caller began to speak. Earlier chat waits for this: the model can speak at any
       * moment, and would answer that chat if it had it while the line is still quiet.
       */
      onFirstWords?: () => void;
    } = {},
  ) {
    this.transcript = new LiveTranscript(
      (speaker, text, relayed) =>
        onEvent({ type: "transcript", speaker, text, ...(relayed ? { relayed } : {}) }),
      options.partyTurnsEnd,
      options.onCaption,
    );
  }

  /** The model's next chunk of PCM16; the silence between its sentences is left out. */
  play(pcm: Buffer): void {
    if (this.closing) return;
    if (isLoud(pcm)) {
      if (this.interrupted) {
        this.leftOutMs = 0;
        this.quietMs = 0;
        this.transcript.agentAudible();
        return;
      }
      if (this.quietMs > HANGOVER_MS) this.gather();
      this.quietMs = 0;
      this.transcript.agentAudible();
    } else {
      this.quietMs += pcmMs(pcm);
      if (this.quietMs > HANGOVER_MS) {
        // The model went quiet on its own, so clear any active interruption for its next reply.
        this.interrupted = false;
        this.bargeInWordsHeard = false;
        this.bargeInQuietMs = 0;
        if (this.heldQuiet) this.leftOutMs += pcmMs(this.heldQuiet);
        this.heldQuiet = pcm;
        return;
      }
      if (this.interrupted) return;
    }
    this.heldQuiet = undefined;
    this.emitAudio(pcm);
  }

  /** Incoming caller PCM16 at 24 kHz; detects barge-in while the bot is audible. */
  callerAudio(pcm: Buffer): void {
    if (this.closing) return;
    const ms = pcmMs(pcm);
    if (this.callerLoudness.isSpeech(pcm)) {
      if (this.interrupted) {
        this.bargeInQuietMs = 0;
        return;
      }
      const modelSpeaks = this.quietMs <= HANGOVER_MS;
      if (modelSpeaks || Date.now() < this.loudUntil) {
        this.bargeInMs += ms;
        if (this.bargeInMs >= BARGE_IN_MS) {
          // Once the model went quiet, what it says next is a new reply, which is not held back.
          this.interrupted = modelSpeaks;
          this.bargeInWordsHeard = false;
          this.bargeInQuietMs = 0;
          this.bargeInMs = 0;
          this.heldQuiet = undefined;
          this.takeGathered();
          this.playsUntil = 0;
          this.loudUntil = 0;
          this.onEvent({ type: "speech_started" });
        }
      }
      return;
    }
    this.bargeInMs = 0;
    if (this.interrupted && !this.bargeInWordsHeard) {
      this.bargeInQuietMs += ms;
      if (this.bargeInQuietMs >= BARGE_IN_RESUME_MS) {
        this.interrupted = false;
        this.bargeInQuietMs = 0;
      }
    }
  }

  /** Words of the caller; `at` is their place on the session's clock. */
  heard(text: string | undefined, at = 0): void {
    if (!text || this.closing) return;
    this.transcript.add("party", text, at);
    if (hasWords(text) && !this.transcript.endsInCue("party")) {
      if (!this.callerSpoke) this.options.onFirstWords?.();
      this.callerSpoke = true;
      this.bargeInWordsHeard = true;
      this.onEvent({ type: "party_speaking" });
    }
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
    this.refused = reason === "content";
    this.confirmClosed();
  }

  /** The connection is gone; `error` says why, unless it was closed on purpose. */
  ended(error: string | undefined): void {
    this.confirmClosed();
    this.stop();
    const reason = this.closing ? undefined : (this.endedBecause ?? error);
    this.onEvent(
      reason ? { type: "closed", error: reason, renewable: !this.refused } : { type: "closed" },
    );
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

  /** A new speech begins, and waits for its reserve, though no longer than that lasts. */
  private gather(): void {
    this.release();
    this.gathered = {
      quietSince: Date.now() - this.leftOutMs,
      timer: setTimeout(this.release, RESERVE_MS),
      chunks: [],
      ms: 0,
    };
    this.leftOutMs = 0;
    // The chunk before the first loud one holds the soft start of the word.
    if (this.heldQuiet) this.emitAudio(this.heldQuiet);
  }

  private takeGathered() {
    const gathered = this.gathered;
    clearTimeout(gathered?.timer);
    this.gathered = undefined;
    return gathered;
  }

  private readonly release = (): void => {
    const gathered = this.takeGathered();
    if (!gathered) return;
    const pcm = Buffer.concat(gathered.chunks);
    this.quietTopUp.begin(pcm);
    // Gathering lengthened the pause on purpose, so a player does not take it for a late network.
    const pauseMs = Math.round(Date.now() - gathered.quietSince);
    this.handOver(pcm, Math.min(pauseMs, LIVE_VOICE_LONGEST_PAUSE_MS));
  };

  private emitAudio(pcm: Buffer): void {
    if (!this.gathered) {
      this.handOver(this.quietTopUp.fill(pcm, Math.max(0, this.playsUntil - Date.now())));
      return;
    }
    this.gathered.chunks.push(pcm);
    this.gathered.ms += pcmMs(pcm);
    if (this.gathered.ms >= RESERVE_MS) this.release();
  }

  private handOver(pcm: Buffer, pauseMs?: number): void {
    this.playsUntil = Math.max(this.playsUntil, Date.now()) + pcmMs(pcm);
    if (isLoud(pcm)) this.loudUntil = this.playsUntil;
    this.onEvent({
      type: "audio",
      payload: pcm.toString("base64"),
      ...(pauseMs === undefined ? {} : { pauseMs }),
    });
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
    this.release();
    for (const { timer } of this.waiting) clearTimeout(timer);
    this.waiting = [];
    this.transcript.finishAll();
  }
}
