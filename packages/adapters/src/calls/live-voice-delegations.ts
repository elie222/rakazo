import { isFarewell, splitSentences } from "@rakazo/core";
import { LIVE_VOICE_DELEGATION_REPLIES, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";
import type { LiveVoiceRunOutcome } from "./live-voice-run.js";

/** One result has to fit the 500 tokens the model takes at once, in any language. */
const MAX_SPOKEN_CHARS = 1_000;
/** After a goodbye the caller has this long to go on before the call ends. */
const GOODBYE_TIMEOUT_MS = 5_000;
/** The model may still delegate the caller's words this long after it began to answer them. */
const DELEGATION_WAIT_MS = 5_000;

interface SentWords {
  runId: string;
  messageId: string;
}

interface LiveVoiceDelegationHost {
  /** Adds a line to the chat. Lines and sent words land in the order they were given. */
  record(speaker: "user" | "bot", text: string): void;
  /** Sends the caller's words to the bot, or returns null when the call has to end instead. */
  send(words: string): Promise<SentWords | null>;
  follow(
    sent: SentWords,
    signal: AbortSignal,
    pastNeedsUser: boolean,
  ): Promise<LiveVoiceRunOutcome>;
  /** Answers a delegation; without `speak` the model takes it in silently. */
  answer(callId: string, text: string, speak: boolean): void;
  /** The bot is working while nobody speaks. */
  working(): void;
  hangUp(): void;
}

/** The bot's answer as plain sentences that fit one spoken result. */
function spokenAnswer(text: string): string {
  let spoken = "";
  for (const sentence of splitSentences(text)) {
    if (spoken.length + sentence.length > MAX_SPOKEN_CHARS) {
      return `${spoken || sentence.slice(0, MAX_SPOKEN_CHARS)} ${LIVE_VOICE_DELEGATION_REPLIES.restInChat}`;
    }
    spoken = spoken ? `${spoken} ${sentence}` : sentence;
  }
  return spoken || LIVE_VOICE_TOOL_REPLIES.done;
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
  private working = 0;
  private readonly followed = new Map<string, AbortController>();
  private goodbye: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly host: LiveVoiceDelegationHost,
    private readonly callEnded: AbortSignal,
  ) {}

  /** The caller goes on talking, so an earlier goodbye no longer ends the call. */
  speaking(): void {
    clearTimeout(this.goodbye);
    this.goodbye = undefined;
  }

  heard(text: string): void {
    if (this.reply.length) this.flush();
    this.unrecorded.push(text);
    if (!isFarewell(text) || this.goodbye) return;
    this.goodbye = setTimeout(() => this.host.hangUp(), GOODBYE_TIMEOUT_MS);
  }

  /** `relayed` lines read out an answer the bot has already written in the chat. */
  said(text: string, relayed: boolean): void {
    if (!relayed || this.goodbye) this.reply.push(text);
    if (relayed || this.goodbye || !this.unrecorded.length) this.flush();
    else this.held ??= setTimeout(() => this.flush(), DELEGATION_WAIT_MS);
    if (this.working && !this.goodbye) this.host.working();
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
      this.host.answer(callId, this.working ? alreadyWorking : nothingToHandOver, false);
      return;
    }
    this.working += 1;
    this.host.working();
    try {
      const work = this.work(callId, words);
      this.flush();
      await work;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not reach the bot.";
      this.host.answer(callId, LIVE_VOICE_TOOL_REPLIES.handoffFailed(message), true);
    } finally {
      this.working -= 1;
    }
  }

  private async work(callId: string, words: string): Promise<void> {
    const sent = await this.host.send(words);
    if (!sent) return;
    // Words said during the work join the same run, which answers them together: one result.
    this.followed.get(sent.runId)?.abort();
    const replaced = new AbortController();
    this.followed.set(sent.runId, replaced);
    const signal = AbortSignal.any([replaced.signal, this.callEnded]);
    try {
      let outcome = await this.host.follow(sent, signal, false);
      if (outcome.kind === "needs_user") {
        this.host.answer(callId, LIVE_VOICE_TOOL_REPLIES.needsApproval, true);
        outcome = await this.host.follow({ ...sent, runId: outcome.runId }, signal, true);
        // Saying it once is enough; the approval stays on screen.
        if (outcome.kind === "timeout") return;
      }
      if (this.callEnded.aborted) return;
      if (outcome.kind === "aborted") {
        this.host.answer(callId, LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking, false);
        return;
      }
      this.host.answer(callId, outcomeText(outcome), true);
    } finally {
      if (this.followed.get(sent.runId) === replaced) this.followed.delete(sent.runId);
    }
  }
}

function outcomeText(outcome: LiveVoiceRunOutcome): string {
  switch (outcome.kind) {
    case "answer":
      return spokenAnswer(outcome.text);
    case "failed":
      return LIVE_VOICE_TOOL_REPLIES.actionFailed;
    case "unreachable":
      return LIVE_VOICE_TOOL_REPLIES.sentToChat;
    default:
      return LIVE_VOICE_TOOL_REPLIES.stillWorking;
  }
}
