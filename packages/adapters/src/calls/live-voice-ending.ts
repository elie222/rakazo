import { asksToHangUp, isFarewell } from "@rakazo/core";

/** After the bot's `end_call` the caller has this long to go on talking. */
const QUIET_MS = 4_000;

/** What the bot asked for with `end_call`. */
export interface LiveVoiceEnd {
  /** The delegation its farewell goes to. */
  callId: string;
  run: { id: string; trigger: string };
  title: string;
  farewell: string;
}

interface LiveVoiceEndingHost {
  sayFarewell(end: LiveVoiceEnd, stillTrue: () => boolean): void;
  /** Hangs up once the model has been heard out, if `stillTrue` then. */
  hangUpAfterWords(stillTrue: () => boolean): void;
  /** Hands what the caller just said to the bot, which can ask for the end again. */
  askAgain(end: LiveVoiceEnd): void;
}

/**
 * The end of a live call that the bot asked for. The goodbye it answers can have been meant for
 * someone else in the room, so a caller who goes on talking calls it off until the bot, which
 * understands any language, has judged their words. A goodbye known by its phrase skips that.
 */
export class LiveVoiceEnding {
  /** The end under way. */
  pending: LiveVoiceEnd | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private askedToHangUp = false;

  constructor(private readonly host: LiveVoiceEndingHost) {}

  /** The caller says something, which holds the end until the line is known. */
  speaking(): void {
    this.stop();
    this.askedToHangUp = false;
  }

  heard(text: string): void {
    this.speaking();
    this.askedToHangUp = asksToHangUp(text);
    const { pending } = this;
    if (!pending) return;
    if (isFarewell(text)) {
      this.wait();
      return;
    }
    this.pending = undefined;
    this.host.askAgain(pending);
  }

  request(end: LiveVoiceEnd): void {
    this.pending = end;
    const stillTrue = this.wait();
    if (end.farewell) this.host.sayFarewell(end, stillTrue);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private wait(): () => boolean {
    this.stop();
    const timer = setTimeout(
      () => this.host.hangUpAfterWords(stillTrue),
      this.askedToHangUp ? 0 : QUIET_MS,
    );
    const stillTrue = () => this.timer === timer;
    this.timer = timer;
    return stillTrue;
  }
}
