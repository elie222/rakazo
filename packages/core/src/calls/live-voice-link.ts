import type {
  LiveVoiceClientMessage,
  LiveVoiceResume,
  LiveVoiceServerMessage,
} from "@rakazo/contracts/voice-live";
import {
  LIVE_VOICE_ALIVE_EVERY_MS,
  LIVE_VOICE_LOST_CLOSE_CODE,
  LIVE_VOICE_SILENT_MS,
  LIVE_VOICE_UPLOAD_BURST_BYTES,
  LIVE_VOICE_UPLOAD_BYTES_PER_SECOND,
} from "@rakazo/contracts/voice-live";

const BEAT_MS = 250;
/** A device that stood still this long, as in sleep, cannot tell how the connection is. */
const STALLED_MS = 1_000;
const RETRY_EVERY_MS = 1_000;
/** A lost first packet is sent again after seconds, so a new attempt is faster than waiting. */
const FIRST_ATTEMPT_MS = 2_000;
const LONGEST_ATTEMPT_MS = 5_000;
const MAX_UPLOAD_BUFFERED_BYTES = 256 * 1024;
const OPEN = 1;
/** Half a minute of speech as Base64: what the caller may be ahead of the server. */
const MAX_BACKLOG_BYTES = 30 * 64_000;
/**
 * A backlog stays below what the server drops, counting what the connection may hold up and
 * deliver together.
 */
const BACKLOG_BURST_BYTES = LIVE_VOICE_UPLOAD_BURST_BYTES - 16 * 1024;
const BACKLOG_BYTES_PER_MS = (LIVE_VOICE_UPLOAD_BYTES_PER_SECOND - 8 * 1024) / 1000;
const MAX_BACKLOG_IN_FLIGHT_BYTES = 120 * 1024;
/** The JSON around a payload. */
const ENVELOPE_BYTES = 64;

/** The part of a WebSocket that browsers and React Native share. */
export interface LiveVoiceSocket {
  readonly readyState: number;
  /** React Native declares this property but can leave it unset. */
  readonly bufferedAmount?: number;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

/** What the link passes on; the rest keeps the connection. */
export type LiveVoiceLinkMessage = Exclude<LiveVoiceServerMessage, { type: "alive" | "returned" }>;

interface LiveVoiceLinkHost {
  /** Opens a socket to this call with `buildLiveVoiceWsUrl`. */
  open(resume: LiveVoiceResume): LiveVoiceSocket;
  onAudioSent?(): void;
  onMessage(message: LiveVoiceLinkMessage): void;
  /** The connection is gone and the link is getting the call back. */
  onAway(): void;
  onBack(): void;
  /** The connection is gone for good; not called after a `closed` message or `end`. */
  onLost(): void;
}

/**
 * The client's end of a live call. Notices a lost connection within about two seconds and takes
 * the call back on a new one, with what the caller said meanwhile. Against a server that does
 * not offer that, the call ends with its connection.
 *
 * The caller may speak before the call is ready. That is kept in memory, and goes to the server only
 * once it accepted the call, and with it checked who calls and what they agreed to share.
 */
export class LiveVoiceLink {
  private socket: LiveVoiceSocket | null = null;
  private timer: ReturnType<typeof setInterval>;
  private over = false;
  private canPlay = false;
  private resume: { token: string; holdMs: number } | undefined;
  private away = false;
  /** When the server was last heard, and when this side last said it is there. */
  private heardAt = Date.now();
  private aliveAt = 0;
  private beatAt = Date.now();
  private attempts = 0;
  private attemptAt = 0;
  /** The last numbered message that arrived, and the last audio chunk that was numbered. */
  private received = 0;
  private sent = 0;
  private unconfirmed: { seq: number; payload: string }[] = [];
  private uploadLimit = MAX_UPLOAD_BUFFERED_BYTES;
  private ready = false;
  /** Goes out before anything newer, as fast as the server takes it. */
  private backlog: string[] = [];
  private backlogBytes = 0;
  private backlogAllowance = BACKLOG_BURST_BYTES;
  private backlogAt = Date.now();

  constructor(private readonly host: LiveVoiceLinkHost) {
    this.connect("offer");
    this.timer = setInterval(() => this.beat(), BEAT_MS);
  }

  playbackReady(): void {
    this.canPlay = true;
    this.send({ type: "playback_ready" });
  }

  /** Sends a chunk of the caller's audio, or keeps it until the call is ready or back. */
  sendAudio(payload: string): boolean {
    if (this.over) return false;
    if (!this.ready || this.backlog.length) return this.keep(payload);
    const { socket } = this;
    const open = socket?.readyState === OPEN;
    const bufferedAmount = socket?.bufferedAmount ?? 0;
    if (!this.resume) {
      if (open && bufferedAmount <= MAX_UPLOAD_BUFFERED_BYTES) {
        this.send({ type: "audio", payload });
        return true;
      }
      return false;
    }
    if (open) {
      if (bufferedAmount <= MAX_UPLOAD_BUFFERED_BYTES) this.uploadLimit = MAX_UPLOAD_BUFFERED_BYTES;
      if (bufferedAmount > this.uploadLimit) return false;
    }
    const chunk = this.number(payload);
    if (open) this.send({ type: "audio", ...chunk });
    return true;
  }

  /**
   * Keeps the connection going. It has its own timer; call it from the audio callback too, which
   * still runs where timers are slowed down, as in a hidden tab.
   */
  beat(): void {
    if (this.over) return;
    if (!this.resume) {
      this.catchUp();
      return;
    }
    const now = Date.now();
    const stoodStill = now - this.beatAt > STALLED_MS;
    this.beatAt = now;
    if (this.away) {
      if (now - this.heardAt > this.resume.holdMs) this.lost();
      else this.tryReturn(now);
      return;
    }
    // After a standstill, what arrived meanwhile is yet to be read.
    if (stoodStill) this.heardAt = now;
    if (now - this.heardAt > LIVE_VOICE_SILENT_MS) {
      this.leave();
      return;
    }
    if (now - this.aliveAt >= LIVE_VOICE_ALIVE_EVERY_MS) this.sayAlive(now);
    this.catchUp();
  }

  /** Ends the call from this side. */
  end(): void {
    if (this.over) return;
    this.finish();
    const { socket } = this;
    this.socket = null;
    if (!socket) return;
    if (socket.readyState === OPEN) socket.send(JSON.stringify({ type: "end" }));
    socket.close(1000);
  }

  private keep(payload: string): boolean {
    if (this.backlogBytes + payload.length > MAX_BACKLOG_BYTES) {
      // The connection cannot carry the call; going on would lose words without a sign.
      this.lost();
      return false;
    }
    this.backlog.push(payload);
    this.backlogBytes += payload.length;
    return true;
  }

  private catchUp(): void {
    const { socket } = this;
    if (!this.ready || !this.backlog.length || socket?.readyState !== OPEN) return;
    const now = Date.now();
    this.backlogAllowance = Math.min(
      BACKLOG_BURST_BYTES,
      this.backlogAllowance + (now - this.backlogAt) * BACKLOG_BYTES_PER_MS,
    );
    this.backlogAt = now;
    let inFlight = Math.max(
      socket.bufferedAmount ?? 0,
      this.unconfirmed.reduce((sum, { payload }) => sum + payload.length + ENVELOPE_BYTES, 0),
    );
    let sent = 0;
    for (const payload of this.backlog) {
      const bytes = payload.length + ENVELOPE_BYTES;
      if (bytes > this.backlogAllowance || inFlight + bytes > MAX_BACKLOG_IN_FLIGHT_BYTES) break;
      this.backlogAllowance -= bytes;
      this.backlogBytes -= payload.length;
      inFlight += bytes;
      sent += 1;
      this.send({ type: "audio", ...(this.resume ? this.number(payload) : { payload }) });
    }
    this.backlog.splice(0, sent);
  }

  private number(payload: string): { seq: number; payload: string } {
    this.sent += 1;
    const chunk = { seq: this.sent, payload };
    this.unconfirmed.push(chunk);
    return chunk;
  }

  private dropBacklog(): void {
    this.backlog = [];
    this.backlogBytes = 0;
  }

  private sayAlive(now: number): void {
    this.aliveAt = now;
    this.send({ type: "alive", received: this.received });
  }

  /** Sends a message that is worth nothing later, so it is not kept for a lost connection. */
  send(message: LiveVoiceClientMessage): void {
    if (this.over || this.socket?.readyState !== OPEN) return;
    this.socket.send(JSON.stringify(message));
    if (message.type === "audio") this.host.onAudioSent?.();
  }

  private connect(resume: LiveVoiceResume): void {
    const socket = this.host.open(resume);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket || !this.away || !this.resume) return;
      const { token } = this.resume;
      this.send({ type: "return", token, received: this.received });
      for (const chunk of this.unconfirmed) this.send({ type: "audio", ...chunk });
      this.sayAlive(Date.now());
      this.uploadLimit = MAX_UPLOAD_BUFFERED_BYTES + (socket.bufferedAmount ?? 0);
    };
    socket.onmessage = ({ data }: { data: unknown }) => {
      if (this.socket !== socket || this.over || typeof data !== "string") return;
      let message: LiveVoiceServerMessage;
      try {
        message = JSON.parse(data) as LiveVoiceServerMessage;
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || typeof message.type !== "string") return;
      this.take(message);
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (this.socket !== socket || this.over) return;
      this.socket = null;
      if (this.away) return;
      if (this.resume) this.leave();
      else this.lost();
    };
  }

  private take(message: LiveVoiceServerMessage): void {
    if (!this.away) this.heardAt = Date.now();
    switch (message.type) {
      case "alive":
        this.confirm(message.received);
        return;
      case "returned":
        this.away = false;
        this.heardAt = Date.now();
        this.attempts = 0;
        this.confirm(message.received);
        if (this.canPlay) this.playbackReady();
        this.host.onBack();
        return;
      case "ready":
        this.ready = true;
        this.resume = message.resume;
        this.host.onMessage(message);
        this.catchUp();
        return;
      case "closed":
        this.finish();
        break;
      default:
        if ("seq" in message && message.seq !== undefined) this.received = message.seq;
    }
    this.host.onMessage(message);
  }

  private confirm(received: number): void {
    this.unconfirmed = this.unconfirmed.filter(({ seq }) => seq > received);
  }

  private leave(): void {
    this.drop();
    this.away = true;
    // A returned call may send all it has at once.
    for (const payload of this.backlog) this.number(payload);
    this.dropBacklog();
    this.host.onAway();
    this.tryReturn(Date.now());
  }

  private tryReturn(now: number): void {
    if (this.over) return;
    const waited = now - this.attemptAt;
    if (this.attempts) {
      const patience = Math.min(FIRST_ATTEMPT_MS + (this.attempts - 1) * 1_000, LONGEST_ATTEMPT_MS);
      if (waited < (this.socket ? patience : RETRY_EVERY_MS)) return;
    }
    this.drop();
    this.attempts += 1;
    this.attemptAt = now;
    this.connect("return");
  }

  /** Gives up on a socket without ending the call. */
  private drop(): void {
    const { socket } = this;
    this.socket = null;
    socket?.close(LIVE_VOICE_LOST_CLOSE_CODE);
  }

  private lost(): void {
    this.drop();
    this.finish();
    this.host.onLost();
  }

  private finish(): void {
    this.over = true;
    clearInterval(this.timer);
    this.dropBacklog();
    this.unconfirmed = [];
  }
}
