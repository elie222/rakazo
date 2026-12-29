import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { LIVE_VOICE_LONGEST_PAUSE_MS } from "@rakazo/contracts/voice-live";
import { bestEffort, getLogger } from "@rakazo/logging";
import { LIVE_VOICE_HANDED_OVER, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";

/** A session that lasted less than this is not renewed, so a failing service ends the call. */
const MIN_SESSION_MS = 10_000;
/** The end of the conversation that a renewed session is told. */
const MAX_SAID_CHARS = 4_000;
/** A model that has not begun by then to say what it may keep to itself has decided not to. */
const SILENT_AFTER_MS = 10_000;

export interface OpenedLiveVoice {
  provider: string;
  session: RealtimeVoiceSession;
  /** The connection and model that pay for the session. */
  account?: string;
}

interface Unsaid {
  text: string;
  /** The model marks the line that says it. */
  marked: boolean;
  /** The model may find nothing new in it, and has if it is still silent at `silentAt`. */
  optional?: boolean;
  silentAt?: number;
}

type SessionRequest = Omit<RealtimeVoiceSessionRequest, "apiKey">;

interface LiveVoiceModelHost {
  request: Omit<SessionRequest, "onEvent">;
  /** Opens a session; with `account`, only on that connection and model. */
  open(request: SessionRequest, account?: string): Promise<OpenedLiveVoice>;
  /** The per-call facts for a session that takes over a conversation. */
  renewedContext(said: string): string;
  onEvent(event: RealtimeVoiceEvent): void;
}

/**
 * The live model of one call. When its session breaks off and the provider can go on in a new
 * one, the call gets that, with what was said so far; what it is given meanwhile waits.
 */
export class LiveVoiceModel {
  session: RealtimeVoiceSession | undefined;
  private account: string | undefined;
  private openedAt = 0;
  private closed = false;
  /** What waits for the next session. */
  private pending: ((session: RealtimeVoiceSession) => void)[] = [];
  /** Delegations and tool calls that this session can still be answered in. */
  private readonly answerable = new Set<string>();
  private said = "";
  private lastSpeaker: "agent" | "party" | undefined;
  private callerSpoke = false;
  /** A renewed session remarks on what it was told, which is not for the caller to hear. */
  private muted = false;
  /** A remark kept to itself had a marked pause; for the caller it lasts until the next audio. */
  private mutedPause = false;
  /** What the model was given to say and has not said. */
  private unsaid: Unsaid[] = [];

  constructor(private readonly host: LiveVoiceModelHost) {}

  get delegates(): boolean {
    return this.session?.delegates ?? false;
  }

  /** Whether the model has yet to say something it was given, so this may be it. */
  get owesWords(): boolean {
    this.dropSilent();
    return this.unsaid.length > 0;
  }

  async open(): Promise<Pick<OpenedLiveVoice, "provider">> {
    const { provider } = await this.openSession(this.host.request);
    return { provider };
  }

  appendAudio(payload: string): void {
    this.give((session) => session.appendAudio(payload));
  }

  /** The model may stay silent on an `optional` one. */
  instruct(text: string, optional = false): void {
    this.give((session) => {
      this.muted = false;
      this.owe({ text, marked: false, optional });
      session.instruct(text);
    });
  }

  /**
   * Answers a delegation or tool call; news its session cannot take is said another way. The
   * model may stay silent on an `optional` one.
   */
  answer(callId: string, text: string, speak: boolean, optional = false): void {
    const news = LIVE_VOICE_TOOL_REPLIES.laterNews(text);
    if (this.session && this.answerable.has(callId)) {
      if (speak) {
        this.owe({ text: news, marked: this.session.delegates ?? false, optional });
      }
      // A tool call takes one answer, a delegation any number.
      if (!this.session.delegates) this.answerable.delete(callId);
      this.session.toolResult(callId, text, speak);
    } else if (speak) {
      this.instruct(news, optional);
    }
  }

  /** Reports the last unfinished lines before it returns. */
  close(): Promise<void> | undefined {
    const closing = this.session?.close();
    this.closed = true;
    this.session = undefined;
    this.pending = [];
    return closing;
  }

  private owe(entry: Unsaid): void {
    if (entry.optional) entry.silentAt = Date.now() + SILENT_AFTER_MS;
    this.unsaid.push(entry);
  }

  /** Gives the model its time to begin on what is optional, or with `speaking` to finish it. */
  private awaitWords(speaking = false): void {
    this.dropSilent();
    const silentAt = speaking ? undefined : Date.now() + SILENT_AFTER_MS;
    // A model that begins only once it has to say something later has passed over what came before.
    const passed = speaking ? this.unsaid.findLastIndex(({ optional }) => !optional) : -1;
    for (const entry of this.unsaid.slice(passed + 1)) {
      if (entry.optional) entry.silentAt = silentAt;
    }
  }

  private dropSilent(): void {
    const now = Date.now();
    this.unsaid = this.unsaid.filter(({ silentAt }) => silentAt === undefined || now < silentAt);
  }

  private give(words: (session: RealtimeVoiceSession) => void): void {
    if (this.session) words(this.session);
    else if (!this.closed) this.pending.push(words);
  }

  private async openSession(request: LiveVoiceModelHost["request"]): Promise<OpenedLiveVoice> {
    let current = true;
    const opened = await this.host.open(
      {
        ...request,
        onCaption: (speaker, text) => {
          if (current && !this.closed && !(this.muted && speaker === "agent"))
            request.onCaption?.(speaker, text);
        },
        onEvent: (event) => {
          if (!current) return;
          if (event.type === "closed") current = false;
          this.take(event);
        },
      },
      this.account,
    );
    if (this.closed) {
      await bestEffort("live-voice.close-after-abort", opened.session.close());
      return opened;
    }
    this.session = opened.session;
    this.account = opened.account;
    this.openedAt = Date.now();
    for (const words of this.pending.splice(0)) words(opened.session);
    return opened;
  }

  private take(event: RealtimeVoiceEvent): void {
    // A reply can start before the caller's transcript, with no pause after an interruption.
    if (
      event.type === "party_speaking" ||
      event.type === "speech_started" ||
      (event.type === "transcript" && event.speaker === "party")
    ) {
      this.muted = false;
      this.callerSpoke = true;
    }
    if (
      this.muted &&
      (event.type === "audio" || (event.type === "transcript" && event.speaker === "agent"))
    ) {
      if (event.type === "audio" && event.pauseMs !== undefined) this.mutedPause = true;
      return;
    }
    if (event.type === "audio" && this.mutedPause) {
      event = { ...event, pauseMs: LIVE_VOICE_LONGEST_PAUSE_MS };
      this.mutedPause = false;
    }
    if (event.type === "audio") this.awaitWords(true);
    if (event.type === "transcript") {
      this.note(`${event.speaker === "party" ? "User" : "You"}: ${event.text}`);
      this.lastSpeaker = event.speaker;
      if (event.speaker === "agent") {
        const { relayed } = event;
        const due = this.unsaid.filter(({ marked }) => !marked || relayed);
        const spoken = due.find(({ silentAt }) => silentAt === undefined) ?? due[0];
        this.unsaid = this.unsaid.filter((entry) => entry !== spoken);
        this.awaitWords();
      }
    } else if (event.type === "delegation" || event.type === "tool_call") {
      this.answerable.add(event.callId);
      // Otherwise a new session takes the request for its own to carry out.
      this.note(LIVE_VOICE_HANDED_OVER);
    } else if (
      event.type === "closed" &&
      event.renewable &&
      this.session &&
      Date.now() - this.openedAt >= MIN_SESSION_MS
    ) {
      void this.renew(this.session);
      return;
    }
    this.host.onEvent(event);
  }

  private note(line: string): void {
    this.said += `${line}\n`;
    // Oldest lines first, and whole ones.
    if (this.said.length > MAX_SAID_CHARS) {
      this.said = this.said.slice(this.said.indexOf("\n", this.said.length - MAX_SAID_CHARS) + 1);
    }
  }

  private async renew(broken: RealtimeVoiceSession): Promise<void> {
    this.session = undefined;
    this.answerable.clear();
    this.muted = this.lastSpeaker === "agent";
    this.dropSilent();
    for (const { text, optional } of this.unsaid.splice(0)) this.instruct(text, optional);
    getLogger().warn("live voice session broke off; opening another");
    // It settles what the broken session cost.
    await bestEffort("live-voice.close-broken-session", broken.close());
    if (this.closed) return;
    const { request } = this.host;
    // The caller's last words may still need an answer, before they speak again.
    const history = this.callerSpoke ? request.initialHistory : undefined;
    try {
      await this.openSession({
        ...request,
        ...(request.delegation
          ? {
              initialHistory: history ? undefined : request.initialHistory,
              delegation: {
                ...request.delegation,
                context: [this.host.renewedContext(this.said.trim()), history]
                  .filter(Boolean)
                  .join("\n\n"),
              },
            }
          : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The voice service ended the call.";
      if (!this.closed) this.host.onEvent({ type: "closed", error: reason });
    }
  }
}
