import { LIVE_VOICE_LONGEST_PAUSE_MS } from "@rakazo/contracts/voice-live";
import { audioMs } from "../voice/pcm-duration.js";

/** A player waits for a second chunk before it starts, which is this much. */
const RESERVE_MS = 100;
/** After a longer wait a model that does not mark its pauses may have begun a new reply. */
const NEW_REPLY_MS = 350;
/** About one chunk: speech this little behind its pause is not late. */
const PAUSE_SLACK_MS = 100;
/** No gap is longer: by then the call itself is over. */
const LONGEST_GAP_MS = 60_000;

class Gaps {
  count = 0;
  totalMs = 0;
  longestMs = 0;

  add(ms: number): void {
    this.count += 1;
    this.totalMs += ms;
    this.longestMs = Math.max(this.longestMs, ms);
  }
}

/**
 * How smoothly the model's speech went on one call: the gaps its caller heard, and the ones a
 * perfect network would have left too, because the model's speech reached this server late. Holds
 * durations only, nothing of what was said.
 */
export class LiveVoicePlayback {
  private readonly heard = new Gaps();
  private readonly model = new Gaps();
  /** The part of the heard gaps when there was nothing to play, as in the model's own. */
  private heardLateMs = 0;
  private speechMs = 0;
  /** When a player that got every chunk at once would have nothing left to play, once it has any. */
  private emptyAt: number | undefined;
  private pausesMarked = false;

  /** Speech of the model as it arrives; `pauseMs` is there after a pause that was left out. */
  modelSpoke(payload: string, pauseMs?: number): void {
    const now = Date.now();
    const ms = audioMs(payload);
    this.speechMs += ms;
    const emptyAt = this.emptyAt ?? now;
    const lateMs = now - emptyAt;
    if (pauseMs !== undefined) {
      this.pausesMarked = true;
      const behindMs = lateMs - pauseMs;
      if (
        this.emptyAt !== undefined &&
        pauseMs < LIVE_VOICE_LONGEST_PAUSE_MS &&
        behindMs > PAUSE_SLACK_MS
      ) {
        this.model.add(behindMs);
      }
      // The chunk that ends a pause comes together with the next one, so it brings its reserve.
      this.emptyAt = Math.max(emptyAt, now) + ms;
    } else if (this.emptyAt === undefined || lateMs > 0) {
      if (lateMs > 0 && (this.pausesMarked || lateMs < NEW_REPLY_MS)) this.model.add(lateMs);
      this.emptyAt = now + ms + RESERVE_MS;
    } else {
      this.emptyAt = emptyAt + ms;
    }
  }

  /** The player drops what it has left, so whatever the model says next is a new start. */
  cutOff(): void {
    this.emptyAt = undefined;
  }

  /** A gap as an untrusted client gives it. */
  callerHeardGap(ms: unknown, lateMs: unknown): void {
    if (typeof ms !== "number" || !(ms > 0)) return;
    const heardMs = Math.min(Math.round(ms), LONGEST_GAP_MS);
    this.heard.add(heardMs);
    if (typeof lateMs === "number" && lateMs > 0) {
      this.heardLateMs += Math.min(Math.round(lateMs), heardMs);
    }
  }

  /** What to log about the call; nothing when the model never spoke. */
  summary(): Record<string, number> | undefined {
    if (!this.speechMs) return undefined;
    return {
      speechMs: Math.round(this.speechMs),
      gaps: this.heard.count,
      gapMs: this.heard.totalMs,
      longestGapMs: this.heard.longestMs,
      gapLateMs: this.heardLateMs,
      modelGaps: this.model.count,
      modelGapMs: this.model.totalMs,
      longestModelGapMs: this.model.longestMs,
    };
  }
}
