/** A pause between the caller's words can be this long while they still have the floor. */
const CALLER_PAUSE_MS = 1_000;
/** Both sides are quiet this long before news nobody is waiting for is brought up. */
const LULL_MS = 1_000;
/** The model starts to say what it was given within this time. */
const SPEAK_DELAY_MS = 2_000;
/** A provider that marks where speech starts may never transcribe it, as with a cough. */
const UNENDED_SPEECH_MS = 15_000;
const PCM16_24K_BYTES_PER_MS = 48;

interface Waiting {
  say: () => void;
  /** Brought up on its own, rather than in reply to what the caller just said. */
  unprompted: boolean;
  /** Checked when its turn comes, since the work goes on meanwhile. */
  stillTrue: () => boolean;
}

/**
 * Who is speaking on a live call. A live model says what it is given at once, over the caller if
 * it has to, so what the bot has to say waits here for its turn. Replies go first.
 */
export class LiveVoiceFloor {
  private callerUntil = 0;
  private modelUntil = 0;
  /** The model still has to hear what the caller said while the connection was gone. */
  private catchUpUntil = 0;
  /** The device plays what the caller missed, so it is behind the model. */
  private replayUntil = 0;
  private held = false;
  private waiting: Waiting[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** The caller began to speak and goes on until `callerSpoke`. */
  callerStarted(): void {
    this.callerUntil = Date.now() + UNENDED_SPEECH_MS;
    // The model falls silent when the caller speaks.
    this.modelUntil = 0;
  }

  /** The caller said a word and may go on. */
  callerSpoke(): void {
    this.callerUntil = Date.now() + CALLER_PAUSE_MS;
    this.next();
  }

  /** The provider heard the end of what the caller said. */
  callerFinished(): void {
    this.callerUntil = Math.min(this.callerUntil, Date.now());
    this.next();
  }

  /** Audio of the model, which can arrive faster than it plays. */
  modelSpoke(payload: string): void {
    if (this.held) return;
    const ms = Buffer.byteLength(payload, "base64") / PCM16_24K_BYTES_PER_MS;
    this.modelUntil = Math.max(this.modelUntil, Date.now()) + ms;
  }

  /** The caller is out of reach: what there is to say waits for `release`. */
  hold(): void {
    this.held = true;
    clearTimeout(this.timer);
  }

  /** The caller is back, with words the model takes this long to hear, or with audio to replay. */
  release({ catchUpMs, replayMs }: { catchUpMs: number; replayMs: number }): void {
    this.held = false;
    const now = Date.now();
    this.catchUpUntil = now + catchUpMs;
    if (replayMs) {
      this.modelUntil = Math.max(this.modelUntil, now) + replayMs;
      this.replayUntil = this.modelUntil;
    }
    this.next();
  }

  /** Ends a replay the caller talks over, since the model itself is silent; says if there was one. */
  stopReplay(): boolean {
    if (this.replayUntil <= Date.now()) return false;
    this.replayUntil = 0;
    this.modelUntil = 0;
    this.next();
    return true;
  }

  /** Says it once it would not talk over anyone. */
  speak(waiting: Waiting): void {
    this.waiting.push(waiting);
    this.next();
  }

  end(): void {
    clearTimeout(this.timer);
    this.waiting = [];
  }

  private next = (): void => {
    clearTimeout(this.timer);
    if (this.held) return;
    this.waiting = this.waiting.filter(({ stillTrue }) => stillTrue());
    const first = this.waiting.find(({ unprompted }) => !unprompted) ?? this.waiting[0];
    if (!first) return;
    const now = Date.now();
    const busyUntil = Math.max(this.callerUntil, this.catchUpUntil, this.modelUntil);
    const free = busyUntil + (first.unprompted ? LULL_MS : 0);
    if (free > now) {
      this.timer = setTimeout(this.next, free - now);
      return;
    }
    this.waiting.splice(this.waiting.indexOf(first), 1);
    first.say();
    this.modelUntil = Math.max(this.modelUntil, now + SPEAK_DELAY_MS);
    this.next();
  };
}
