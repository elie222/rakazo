import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  LiveVoiceCallMessage,
  LiveVoiceClientMessage,
  LiveVoiceServerMessage,
} from "@rakazo/contracts/voice-live";
import { LIVE_VOICE_ALIVE_EVERY_MS, LIVE_VOICE_SILENT_MS } from "@rakazo/contracts/voice-live";
import type { RawData, WebSocket } from "ws";
import { CallerLoudness } from "../voice/pcm-loudness.js";

/** How long a call waits for a device that lost its connection. The voice service bills for it. */
const HOLD_MS = 30_000;
const BEAT_MS = 250;
/** 24 kHz mono PCM16 is ~64 KB/s base64; allow 128 KB/s sustained with 256 KB burst. */
const INBOUND_AUDIO_BYTES_PER_SEC = 128 * 1024;
const INBOUND_AUDIO_BURST_BYTES = 256 * 1024;
/** Drop outbound audio frames to slow browsers if > 512 KiB is already queued. */
const MAX_CLIENT_BUFFERED_BYTES = 512 * 1024;
const PCM16_24K_BYTES_PER_MS = 48;
/** More than the model says while a call is held; only a device that confirms nothing has more. */
const MAX_UNCONFIRMED = 2_000;
/** Speech the caller missed is played late up to this length; the model sums up a longer one. */
const MAX_REPLAY_MS = 8_000;
/** Less of the model's speech is not worth a word about it. */
const MIN_MISSED_MS = 500;
/** Less sound from the caller is a click rather than a word. */
const MIN_SPOKEN_MS = 300;
/** A device sends audio more often than this, so its last words may go on after a longer gap. */
const CUT_OFF_MS = 250;
/** The first word of what the caller said is transcribed within this time of it, even a lone one. */
const HEARD_MS = 2_000;

/** A connection closed with one of these ended the call; any other loss may be taken back. */
const HANG_UP_CODES = new Set([1000, 1001]);

type Numbered = LiveVoiceCallMessage & { seq: number };

interface Unconfirmed {
  message: Numbered;
  /** The caller is waiting for these words, such as the result of a task. */
  awaited: boolean;
}

interface LiveVoiceReturn {
  /** Until the model has heard what the caller said while the connection was gone. */
  catchUpMs: number;
  /** Speech of the model that did not reach the device. */
  missedMs: number;
  /** How much of it the device plays only now. */
  replayMs: number;
  /** What to tell the caller instead: the finished lines, empty for half a line. */
  unheard?: string;
  /** The part of it they asked for, which matters also when they went on talking. */
  awaited?: string;
}

interface LiveVoiceDeviceHost {
  audio(payload: string): void;
  /** Anything else a device says, such as about the screen. */
  other?(message: LiveVoiceClientMessage): void;
  /** The device is out of reach, and may come back. */
  away(): void;
  back(missed: LiveVoiceReturn): void;
  hungUp(): void;
}

function audioMs(payload: string): number {
  return Buffer.byteLength(payload, "base64") / PCM16_24K_BYTES_PER_MS;
}

function parseClientMessage(raw: string): LiveVoiceClientMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as LiveVoiceClientMessage) : null;
  } catch {
    return null;
  }
}

/** The number of a message, as an untrusted client gives it. */
function messageNumber(value: unknown): number {
  return Number.isSafeInteger(value) ? Math.max(0, value as number) : 0;
}

/**
 * The caller's device on a live call. When it can take a lost call back, what it is sent is kept
 * until it confirms it, and the call waits for it on this server for `HOLD_MS`.
 */
export class LiveVoiceDevice {
  private readonly token = randomBytes(32);
  private ready = false;
  private ended = false;
  private away = false;
  private beatTimer: ReturnType<typeof setInterval> | undefined;
  private messageAt = Date.now();
  private aliveAt = 0;
  /** The last number given to a message, and the last audio chunk that arrived. */
  private sent = 0;
  private received = 0;
  private unconfirmed: Unconfirmed[] = [];
  /** Set while a returned device still sends what it recorded; nothing is sent to it then. */
  private returning = false;
  private streaming = false;
  private replaying?: Promise<void>;
  private readonly loudness = new CallerLoudness();
  private endedLoud = false;
  /** The model hears recorded speech at its own pace, so it is behind until then. */
  private hearsUntil = 0;
  private heardOutWaiters: (() => void)[] = [];
  private heardOutAt = 0;
  // Token bucket capping inbound audio bytes/sec per session to protect API CPU.
  private audioBudget = INBOUND_AUDIO_BURST_BYTES;
  private budgetAt = Date.now();

  constructor(
    private ws: WebSocket,
    private readonly resumable: boolean,
    private readonly host: LiveVoiceDeviceHost,
  ) {
    this.listen(ws);
  }

  /** Asks for the screen the call is about, which the device sends before the call starts. */
  selectScreen(): void {
    this.ready = true;
    this.transmit({ type: "select_screen" });
  }

  start(
    callId: string,
    provider: string,
    { screen, streaming = false }: { screen?: boolean; streaming?: boolean } = {},
  ): void {
    this.ready = true;
    this.streaming = streaming;
    this.messageAt = Date.now();
    const token = this.token.toString("base64url");
    this.transmit({
      type: "ready",
      callId,
      provider,
      ...(screen ? { screen } : {}),
      ...(streaming ? { clientFarewell: true } : {}),
      ...(this.resumable ? { resume: { token, holdMs: HOLD_MS } } : {}),
    });
    if (this.resumable) this.beatTimer = setInterval(() => this.beat(), BEAT_MS);
  }

  send(message: LiveVoiceCallMessage, awaited = false): void {
    const outgoing = this.prepare(message, awaited);
    if (outgoing) this.transmit(outgoing);
  }

  /** HTTP speech can outrun the device. Wait for each write instead of dropping frames. */
  async writeAudio(payload: string): Promise<void> {
    const outgoing = this.prepare({ type: "audio", payload }, true);
    if (!outgoing) return this.replaying;
    if (this.ws.readyState === this.ws.OPEN) await this.write(this.ws, outgoing);
  }

  private write(ws: WebSocket, outgoing: LiveVoiceCallMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      ws.send(JSON.stringify(outgoing), (error) => {
        if (error && (!this.resumable || (ws === this.ws && ws.readyState === ws.OPEN)))
          reject(error);
        else resolve();
      });
    });
  }

  private prepare(message: LiveVoiceCallMessage, awaited: boolean) {
    if (this.ended) return;
    // Don't let transient captions evict audio or final words from the reconnect buffer.
    if (message.type === "caption") {
      if (!this.returning && !this.replaying && this.ws.bufferedAmount <= MAX_CLIENT_BUFFERED_BYTES)
        return message;
      return;
    }
    if (!this.resumable) return message;
    if (message.type === "speech_started") {
      this.unconfirmed = this.unconfirmed.filter(({ message: { type } }) => type !== "audio");
    }
    this.sent += 1;
    const numbered = { ...message, seq: this.sent };
    this.unconfirmed.push({ message: numbered, awaited });
    if (this.unconfirmed.length > MAX_UNCONFIRMED) this.unconfirmed.shift();
    if (!this.returning && !this.replaying) return numbered;
  }

  accepts(token: unknown): boolean {
    if (this.ended || !this.ready || !this.resumable || typeof token !== "string") return false;
    const given = Buffer.from(token, "base64url");
    return given.length === this.token.length && timingSafeEqual(given, this.token);
  }

  /** The device is back on another connection; it has every message up to `received`. */
  takeBack(ws: WebSocket, received: unknown): void {
    const lost = this.ws;
    this.ws = ws;
    this.replaying = undefined;
    lost.terminate();
    this.leave();
    this.listen(ws);
    // What the device recorded meanwhile comes all at once, and some of it maybe again.
    this.audioBudget = (HOLD_MS / 1000) * INBOUND_AUDIO_BYTES_PER_SEC;
    this.messageAt = Date.now();
    this.confirm(received);
    this.returning = true;
    this.transmit({ type: "returned", received: this.received });
  }

  /** Runs at once, or after the rest of a sentence the connection broke off in the middle of. */
  whenHeardOut(run: () => void): void {
    const cutOff = this.resumable && this.endedLoud && Date.now() - this.messageAt >= CUT_OFF_MS;
    if (cutOff || this.returning || Date.now() < this.heardOutAt) this.heardOutWaiters.push(run);
    else run();
  }

  close(reason: { error?: string; farewell?: string }): void {
    if (this.ended) return;
    this.stop();
    if (this.ws.readyState !== this.ws.OPEN) return;
    this.transmit({ type: "closed", ...reason });
    this.ws.close(1000);
  }

  /** Takes nothing more from the device, which can still be told why with `close`. */
  private stop(): void {
    this.ended = true;
    clearInterval(this.beatTimer);
  }

  private listen(ws: WebSocket): void {
    ws.on("message", (data, isBinary) => {
      if (!isBinary && this.ws === ws && this.ready && !this.ended) this.take(data);
    });
    // A close always follows.
    ws.on("error", () => undefined);
    ws.on("close", (code) => {
      if (this.ws !== ws || this.ended) return;
      if (this.resumable && this.ready && !HANG_UP_CODES.has(code)) this.leave();
      else this.host.hungUp();
    });
  }

  private take(data: RawData): void {
    const bytes = Array.isArray(data)
      ? data.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      : data.byteLength;
    // Charge the rate budget before UTF-8 decoding or JSON parsing so floods cannot burn CPU.
    if (!this.allow(bytes)) return;
    const message = parseClientMessage(data.toString());
    if (!message) return;
    this.messageAt = Date.now();
    if (message.type === "end") {
      this.host.hungUp();
      return;
    }
    if (message.type === "audio") this.hear(message);
    else if (message.type === "alive") this.confirm(message.received);
    else {
      this.host.other?.(message);
      return;
    }
    if (this.returning) {
      if (message.type === "alive") this.finishReturn();
    } else if (this.away) {
      // The same connection goes on, so nothing was lost; it was only late.
      this.back({ catchUpMs: HEARD_MS, missedMs: 0, replayMs: 0 });
    } else {
      this.letHeardOut();
    }
  }

  private hear(message: { payload: unknown; seq?: unknown }): void {
    const { payload } = message;
    if (typeof payload !== "string" || !payload.length) return;
    if (message.seq !== undefined) {
      const seq = messageNumber(message.seq);
      if (seq <= this.received) return;
      this.received = seq;
    }
    if (this.resumable) {
      this.endedLoud = this.loudness.isSpeech(Buffer.from(payload, "base64"));
      if (this.endedLoud) {
        const now = Date.now();
        this.hearsUntil = Math.max(this.hearsUntil, now) + audioMs(payload);
        if (this.hearsUntil - now > CUT_OFF_MS) this.heardOutAt = this.hearsUntil + HEARD_MS;
      }
    }
    this.host.audio(payload);
  }

  private beat(): void {
    const now = Date.now();
    const silentMs = now - this.messageAt;
    if (silentMs > HOLD_MS) {
      this.host.hungUp();
    } else if (silentMs > LIVE_VOICE_SILENT_MS) {
      // It gets no sign of life either, so a device that only fails to be heard notices too.
      this.leave();
    } else if (now - this.aliveAt >= LIVE_VOICE_ALIVE_EVERY_MS) {
      this.aliveAt = now;
      this.transmit({ type: "alive", received: this.received });
    }
  }

  private leave(): void {
    if (this.away) return;
    this.away = true;
    this.host.away();
  }

  /**
   * Everything the device recorded is in. A caller who was silent hears what they missed; after
   * sound that may have been words, the model has to hear it first.
   */
  private finishReturn(): void {
    this.returning = false;
    const spokenMs = this.hearsUntil - Date.now();
    const maybeSpoke = spokenMs >= MIN_SPOKEN_MS;
    const missedMs = this.unconfirmed.reduce(
      (sum, { message }) => sum + (message.type === "audio" ? audioMs(message.payload) : 0),
      0,
    );
    // A transcription-only server cannot summarize missing speech. Replay the original PCM.
    const replay = !maybeSpoke && (this.streaming || missedMs <= MAX_REPLAY_MS);
    const lines = (missed: Unconfirmed[]) =>
      missed
        .flatMap(({ message }) =>
          message.type === "transcript" && message.speaker === "bot" ? [message.text] : [],
        )
        .join(" ");
    const tell = !replay && missedMs >= MIN_MISSED_MS;
    const unheard = tell ? lines(this.unconfirmed) : undefined;
    const asked = tell ? this.unconfirmed.filter(({ awaited }) => awaited) : [];
    if (this.streaming && replay && missedMs) {
      this.replaying = this.replaySpeech(this.ws);
    } else {
      for (const { message } of this.unconfirmed) {
        if (replay || message.type !== "audio") this.transmit(message);
      }
    }
    if (!replay) {
      this.unconfirmed = this.unconfirmed.filter(({ message }) => message.type !== "audio");
    }
    this.back({
      catchUpMs: maybeSpoke ? spokenMs + HEARD_MS : 0,
      missedMs,
      replayMs: replay ? missedMs : 0,
      ...(unheard === undefined ? {} : { unheard }),
      ...(asked.length ? { awaited: lines(asked) } : {}),
    });
  }

  /** Keep live writes behind replay. Confirmations and interruptions can remove frames mid-write. */
  private async replaySpeech(ws: WebSocket): Promise<void> {
    let sent = 0;
    try {
      while (!this.ended && ws === this.ws && ws.readyState === ws.OPEN) {
        const next = this.unconfirmed.find(({ message }) => message.seq > sent);
        if (!next) break;
        sent = next.message.seq;
        await this.write(ws, next.message);
      }
    } catch {
      // The next connection can resume at the last message the device confirmed.
      ws.terminate();
    } finally {
      if (ws === this.ws) this.replaying = undefined;
    }
  }

  private back(missed: LiveVoiceReturn): void {
    this.away = false;
    this.heardOutAt = Math.max(this.heardOutAt, Date.now() + missed.catchUpMs);
    this.host.back(missed);
  }

  private letHeardOut(): void {
    if (this.ended || Date.now() < this.heardOutAt) return;
    for (const run of this.heardOutWaiters.splice(0)) run();
  }

  private confirm(received: unknown): void {
    const last = messageNumber(received);
    this.unconfirmed = this.unconfirmed.filter(({ message: { seq } }) => seq > last);
  }

  private transmit(message: LiveVoiceServerMessage): void {
    const { ws } = this;
    if (ws.readyState !== ws.OPEN) return;
    if (message.type === "audio" && ws.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) return;
    ws.send(JSON.stringify(message));
  }

  private allow(bytes: number): boolean {
    const now = Date.now();
    const refill = ((now - this.budgetAt) / 1000) * INBOUND_AUDIO_BYTES_PER_SEC;
    // A returned device is let over the burst limit once, and then works the surplus off.
    this.audioBudget = Math.max(
      this.audioBudget,
      Math.min(INBOUND_AUDIO_BURST_BYTES, this.audioBudget + refill),
    );
    this.budgetAt = now;
    if (bytes > this.audioBudget) return false;
    this.audioBudget -= bytes;
    return true;
  }
}
