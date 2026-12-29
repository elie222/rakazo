import { announcesHangUp, asksToHangUp, isFarewell } from "@rakazo/core";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";

const MAX_PENDING_BYTES = 64 * 1024;
const MAX_PENDING_LINES = 256;

/**
 * A goodbye can be meant for someone else in the room, so the caller has this long to go on. Their
 * next words are known only about a second after they began.
 */
const GOODBYE_QUIET_MS = 6_000;

interface LiveVoiceDelegationHost {
  /** Adds a line to the chat. Lines and sent words land in the order they were given. */
  record(speaker: "user" | "bot", text: string): void;
  /** Sends the caller's words to the bot and follows its work on them. */
  send(callId: string, words: string): Promise<void>;
  /** Whether any of the bot's work for this call is still under way. */
  underWay(): boolean;
  /** Answers a delegation; without `speak` the model takes it in silently. */
  answer(callId: string, text: string, speak: boolean): void;
  /** The caller waits for the bot while nobody speaks. */
  waiting(): void;
  hangUp(error?: string): void;
  /** Hangs up once the model has been heard out, if `stillTrue` then. */
  hangUpAfterWords(stillTrue: () => boolean): void;
}

/**
 * Turns the delegations of a live voice model into the bot's work. The model only says that it
 * hands something over, so the work is whatever the caller said last, and each thing they say
 * is handed over at most once, however often the model asks.
 */
export class LiveVoiceDelegations {
  /** What the caller said since the model last spoke, not yet in the chat. */
  private unrecorded: string[] = [];
  /** What the model answered to those words, held back with them until it is clear who answers. */
  private reply: string[] = [];
  /** Whether the model said something of its own since the bot last got the caller's words. */
  acknowledged = false;
  saidGoodbye = false;
  private pendingBytes = 0;
  private goodbye: ReturnType<typeof setTimeout> | undefined;
  private askedToHangUp = false;
  /** The caller said words whose line is not finished yet. */
  private callerMidLine = false;

  constructor(private readonly host: LiveVoiceDelegationHost) {}

  /** The caller goes on talking, so an earlier goodbye no longer ends the call. */
  speaking(): void {
    this.callerMidLine = true;
    clearTimeout(this.goodbye);
    this.goodbye = undefined;
    this.saidGoodbye = false;
    this.askedToHangUp = false;
  }

  heard(text: string): void {
    const farewell = isFarewell(text);
    if (!farewell) this.speaking();
    this.callerMidLine = false;
    this.askedToHangUp = asksToHangUp(text);
    if (this.reply.length) this.flush();
    if (!this.hold(this.unrecorded, text)) return;
    if (farewell) this.sayingGoodbye();
  }

  /** `relayed` lines read out an answer the bot has already written in the chat. */
  said(text: string, relayed: boolean): void {
    if (!relayed) this.acknowledged = true;
    // The model often says this without handing it over. Work under way ends the call itself.
    // To a caller who has begun to say more, it only answers what they said before.
    if (!relayed && !this.callerMidLine && announcesHangUp(text)) {
      this.saidGoodbye = true;
      if (!this.host.underWay()) this.sayingGoodbye();
    }
    const { goodbye } = this;
    if ((!relayed || goodbye) && !this.hold(this.reply, text)) return;
    // An acknowledgement can precede a handoff by any amount. Until the next turn,
    // only the live transcript should show words that send() might still write.
    if (goodbye || !this.unrecorded.length) this.flush();
    if (!goodbye) this.host.waiting();
    else if (this.askedToHangUp) this.host.hangUpAfterWords(() => this.goodbye === goodbye);
  }

  private sayingGoodbye(): void {
    if (this.goodbye) return;
    const goodbye = setTimeout(
      () => this.host.hangUpAfterWords(() => this.goodbye === goodbye),
      GOODBYE_QUIET_MS,
    );
    this.goodbye = goodbye;
  }

  /** End an oversized turn intact. Sending only its tail could change the caller's request. */
  private hold(lines: string[], text: string): boolean {
    lines.push(text);
    this.pendingBytes += Buffer.byteLength(text);
    if (
      this.pendingBytes <= MAX_PENDING_BYTES &&
      this.unrecorded.length + this.reply.length <= MAX_PENDING_LINES
    ) {
      return true;
    }
    this.end();
    this.host.hangUp("Call ended because the pending transcript was too long.");
    return false;
  }

  /** Records what is still held back. */
  private flush(): void {
    for (const line of this.unrecorded) this.host.record("user", line);
    this.unrecorded = [];
    for (const line of this.reply) this.host.record("bot", line);
    this.reply = [];
    this.pendingBytes = 0;
  }

  end(): void {
    clearTimeout(this.goodbye);
    this.goodbye = undefined;
    this.flush();
  }

  async take(callId: string): Promise<void> {
    if (this.goodbye) {
      this.host.answer(callId, LIVE_VOICE_DELEGATION_REPLIES.sayGoodbye, true);
      return;
    }
    const words = this.unrecorded.join(" ");
    this.unrecorded = [];
    if (!words) {
      const { alreadyWorking, nothingToHandOver } = LIVE_VOICE_DELEGATION_REPLIES;
      this.host.answer(callId, this.host.underWay() ? alreadyWorking : nothingToHandOver, false);
      return;
    }
    this.acknowledged = false;
    const sent = this.host.send(callId, words);
    this.flush();
    await sent;
  }
}
