import { announcesHangUp, isFarewell } from "@rakazo/core";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";

/** After a goodbye the model has this long to answer it before the call ends. */
const GOODBYE_TIMEOUT_MS = 5_000;
/** The model may still delegate the caller's words this long after it began to answer them. */
const DELEGATION_WAIT_MS = 5_000;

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
  hangUp(): void;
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
  private held: ReturnType<typeof setTimeout> | undefined;
  /** The caller's last turn, while it is in the chat and the bot was not asked about it. */
  private unasked = "";
  /** Whether the model said something of its own since the bot last got the caller's words. */
  acknowledged = false;
  private goodbye: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: LiveVoiceDelegationHost) {}

  /** The caller goes on talking, so an earlier goodbye no longer ends the call. */
  speaking(): void {
    clearTimeout(this.goodbye);
    this.goodbye = undefined;
  }

  heard(text: string): void {
    if (this.reply.length) this.flush();
    this.unrecorded.push(text);
    if (isFarewell(text)) this.sayingGoodbye();
  }

  /** `relayed` lines read out an answer the bot has already written in the chat. */
  said(text: string, relayed: boolean): void {
    if (!relayed) this.acknowledged = true;
    // The model often says this without handing it over. Work under way ends the call itself.
    if (!relayed && announcesHangUp(text) && !this.host.underWay()) this.sayingGoodbye();
    const { goodbye } = this;
    if (!relayed || goodbye) this.reply.push(text);
    if (relayed || goodbye || !this.unrecorded.length) this.flush();
    else this.held ??= setTimeout(() => this.flush(), DELEGATION_WAIT_MS);
    if (goodbye) this.host.hangUpAfterWords(() => this.goodbye === goodbye);
    else this.host.waiting();
  }

  private sayingGoodbye(): void {
    this.goodbye ??= setTimeout(() => this.host.hangUp(), GOODBYE_TIMEOUT_MS);
  }

  /** Records what is still held back. */
  flush(): void {
    clearTimeout(this.held);
    this.held = undefined;
    for (const line of this.unrecorded) this.host.record("user", line);
    if (this.unrecorded.length) this.unasked = this.unrecorded.join(" ");
    this.unrecorded = [];
    for (const line of this.reply) this.host.record("bot", line);
    this.reply = [];
  }

  end(): void {
    clearTimeout(this.goodbye);
    this.flush();
  }

  async take(callId: string): Promise<void> {
    if (this.goodbye) {
      this.host.answer(callId, LIVE_VOICE_DELEGATION_REPLIES.sayGoodbye, true);
      return;
    }
    const words = this.unrecorded.join(" ") || this.unasked;
    this.unrecorded = [];
    this.unasked = "";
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
