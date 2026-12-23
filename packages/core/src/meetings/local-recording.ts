import type { Bot } from "@rakazo/contracts";
import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import { AiConsentBlocked } from "../account/ai-consent.js";
import { wavHeader } from "../calls/pcm-wav.js";
import { VOICE_RESPONSE_TIMEOUT_MS } from "../calls/voice-response.js";
import { requestDeadline, withAbort } from "../primitives/async.js";
import { ClientError } from "../primitives/client-error.js";
import { newClientId } from "../primitives/client-id.js";

const format = { sampleRate: VOICE_LIVE_SAMPLE_RATE, channels: 1 };
const second = format.sampleRate * 2;
const batch = 10;

export function meetingDestination(
  bot: Pick<Bot, "id" | "spaceId" | "threadId" | "name"> & {
    conversationMode?: Bot["conversationMode"];
  },
  shownThreadId?: string,
) {
  const threadId = shownThreadId || bot.threadId;
  return {
    ...bot,
    threadId,
    conversationMode: threadId === bot.threadId ? bot.conversationMode : undefined,
  };
}

export type Recording = {
  botId: string;
  botName: string;
  spaceId: string;
  id: string;
  threadId: string;
  started: number;
  // Caption keys are block offsets. Existing recordings start with a ten-second batch.
  firstCaptionSeconds?: 5;
};
export type RecordingStore = {
  close?(): void;
  claim?(id: string): Promise<() => void>;
  list(): Promise<Recording[]>;
  create(record: Recording): Promise<void>;
  sizes(id: string): Promise<number[]>;
  append(id: string, index: number, pcm: Uint8Array, signal: AbortSignal): Promise<void>;
  read(id: string, index: number): Promise<Uint8Array>;
  text(id: string, index: number): Promise<string | undefined>;
  saveText(id: string, index: number, text: string): Promise<void>;
  remove(id: string): Promise<void>;
};
type RecordingState = {
  savedMs: number;
  quiet: boolean;
  text: string;
  transcribing: boolean;
  paused: boolean;
  transcriptionError?: unknown;
  captionStorageFailed: boolean;
  consentRequired: boolean;
  complete: boolean;
  storageFailed: boolean;
};

export function newRecording(bot: {
  id: string;
  name: string;
  spaceId: string;
  threadId: string;
}): Recording {
  return {
    id: newClientId(),
    started: Date.now(),
    firstCaptionSeconds: 5,
    threadId: bot.threadId,
    botId: bot.id,
    botName: bot.name,
    spaceId: bot.spaceId,
  };
}

export const emptyRecording: RecordingState = {
  savedMs: 0,
  quiet: false,
  text: "",
  transcribing: false,
  paused: false,
  captionStorageFailed: false,
  consentRequired: false,
  complete: false,
  storageFailed: false,
};

/** Audio commits never wait for recognition. Each caption belongs to a fixed range of
 * committed blocks so a restart can replay only unfinished work, including the tail. */
export class LocalRecording {
  private buffer = new Uint8Array(second);
  private used = 0;
  private quietBlocks = 0;
  private writes = Promise.resolve();
  private pendingBlocks = 0;
  private writeFailed = false;
  private stopNative?: () => Promise<void>;
  private sizes: number[] = [];
  private cursor = 0;
  private ended = false;
  private finalized = false;
  private closed = false;
  private controller = new AbortController();
  private state = emptyRecording;

  constructor(
    readonly record: Recording,
    private store: RecordingStore,
    private transcribe: (wav: Uint8Array, signal: AbortSignal) => Promise<string>,
    private changed: (state: RecordingState) => void,
  ) {}

  private update(patch: Partial<RecordingState>) {
    this.state = { ...this.state, ...patch };
    if (!this.closed) this.changed(this.state);
  }

  async recover() {
    this.finalized = true;
    this.ended = true;
    await this.readSizes();
    await this.drain(false);
  }

  private async readSizes() {
    this.sizes = await this.store.sizes(this.record.id);
    const bytes = this.sizes.reduce((sum, size) => sum + size, 0);
    this.update({ savedMs: (bytes * 1000) / second });
  }

  /** A native recorder writes even when JavaScript is suspended. Stop waits for its
   * last partial block, then reconciles disk before allowing a transcript to send. */
  attachNative(stop: () => Promise<void>) {
    this.stopNative = stop;
  }

  nativeBlock(index: number) {
    if (this.closed || this.ended) return;
    this.writes = this.writes
      .then(async () => {
        if (this.state.storageFailed || index < this.sizes.length) return;
        const pcm = await this.store.read(this.record.id, index);
        if (pcm.length !== second) throw new Error("Incomplete audio block");
        // Events may be coalesced during sleep. Native publishes only contiguous full blocks.
        while (this.sizes.length < index) this.sizes.push(second);
        this.committed(pcm);
      })
      .catch(() => this.update({ storageFailed: true }));
  }

  push(pcm: Uint8Array) {
    if (this.ended || this.closed || this.state.storageFailed) return;
    for (let offset = 0; offset < pcm.length; ) {
      const count = Math.min(second - this.used, pcm.length - offset);
      this.buffer.set(pcm.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === second) this.flush();
      if (this.state.storageFailed) return;
    }
  }

  private flush() {
    if (!this.used) return;
    const block = this.buffer.slice(0, this.used);
    this.used = 0;
    // Stop capture before slow storage can leave a meeting queued in memory.
    if (this.pendingBlocks >= 5) return this.update({ storageFailed: true });
    this.pendingBlocks++;
    this.writes = this.writes.then(async () => {
      if (this.writeFailed) return;
      const deadline = requestDeadline(10_000, "Audio write timed out");
      try {
        await withAbort(
          this.store.append(this.record.id, this.sizes.length, block, deadline.signal),
          deadline.signal,
        );
        this.committed(block);
      } catch {
        this.writeFailed = true;
        this.update({ storageFailed: true });
      } finally {
        deadline.dispose();
        this.pendingBlocks--;
      }
    });
  }

  private get captionBlocks() {
    return this.cursor === 0 && this.record.firstCaptionSeconds === 5 ? 5 : batch;
  }

  private committed(block: Uint8Array) {
    this.sizes.push(block.length);
    // The stream can keep delivering frames even when the microphone is muted.
    const samples = new Int16Array(block.buffer, block.byteOffset, block.byteLength / 2);
    this.quietBlocks = samples.some((sample) => Math.abs(sample) > 64) ? 0 : this.quietBlocks + 1;
    this.update({
      savedMs: (this.sizes.length - 1) * 1000 + (block.length * 1000) / second,
      quiet: this.quietBlocks >= 5,
    });
    if (!this.ended && this.sizes.length - this.cursor >= this.captionBlocks) void this.drain(true);
  }

  private stopWriting() {
    if (this.ended) return this.writes;
    this.ended = true;
    this.flush();
    if (this.stopNative) {
      const stopped = this.stopNative().catch(() => this.update({ storageFailed: true }));
      this.writes = Promise.all([this.writes, stopped])
        .then(() => this.readSizes())
        .catch(() => this.update({ storageFailed: true }));
    }
    return this.writes;
  }

  async finish() {
    await this.stopWriting();
    this.finalized = true;
    if (!this.state.storageFailed) void this.drain(true);
  }

  close() {
    this.closed = true;
    this.controller.abort();
    return this.stopWriting();
  }

  retry() {
    this.update({
      paused: false,
      transcriptionError: undefined,
      captionStorageFailed: false,
      consentRequired: false,
    });
    return this.drain(true);
  }

  private async drain(allowRequest: boolean) {
    if (this.closed || this.state.transcribing || this.state.paused) return;
    let requesting = false;
    this.update({ transcribing: true });
    try {
      const id = this.record.id;
      while (!this.closed && this.cursor < this.sizes.length) {
        if (!this.finalized && (this.ended || this.sizes.length - this.cursor < this.captionBlocks))
          break;
        const end = Math.min(this.cursor + this.captionBlocks, this.sizes.length);
        let result = await this.store.text(id, this.cursor);
        if (this.closed) return;
        if (result === undefined) {
          if (!allowRequest) break;
          const length = this.sizes.slice(this.cursor, end).reduce((sum, n) => sum + n, 0);
          const wav = new Uint8Array(44 + length);
          wav.set(wavHeader(length, format));
          let offset = 44;
          for (let i = this.cursor; i < end; i++) {
            const block = await this.store.read(id, i);
            if (this.closed) return;
            if (block.length !== this.sizes[i]) throw new Error("Incomplete recording");
            wav.set(block, offset);
            offset += block.length;
          }
          const deadline = requestDeadline(
            VOICE_RESPONSE_TIMEOUT_MS,
            "Transcription timed out",
            this.controller.signal,
          );
          requesting = true;
          try {
            // Never ask a model to guess words from digital silence.
            result = wav.subarray(44).some((byte) => byte !== 0)
              ? (await withAbort(this.transcribe(wav, deadline.signal), deadline.signal)).trim()
              : "";
          } finally {
            deadline.dispose();
          }
          requesting = false;
          if (this.closed) return;
          await this.store.saveText(id, this.cursor, result);
        }
        this.cursor = end;
        this.update({ text: [this.state.text, result].filter(Boolean).join(" ") });
      }
    } catch (error) {
      this.update({
        paused: true,
        transcriptionError: requesting ? error : undefined,
        captionStorageFailed: !requesting,
        consentRequired:
          (error instanceof ClientError && error.code === "AI_CONSENT_REQUIRED") ||
          (error instanceof AiConsentBlocked && error.message === AI_CONSENT_REQUIRED),
      });
    } finally {
      this.update({
        transcribing: false,
        complete: this.finalized && this.cursor === this.sizes.length && !this.state.storageFailed,
      });
    }
  }

  async *audio() {
    yield wavHeader(
      this.sizes.reduce((sum, size) => sum + size, 0),
      format,
    );
    for (const [index, size] of this.sizes.entries()) {
      const data = await this.store.read(this.record.id, index);
      if (data.length !== size) throw new Error("Incomplete recording");
      yield data;
    }
  }
}
