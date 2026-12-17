import type { RtpPacket } from "werift";
import { CallerLoudness } from "../../../voice/pcm-loudness.js";

const SAMPLE_RATE = 24_000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1_000;
const FRAME_BYTES = FRAME_SAMPLES * 2;
/** Opus always counts time at 48 kHz on the wire. */
const FRAME_TICKS = 960;
const OPUS_PAYLOAD_TYPE = 111;

/** Head start of the caller's audio after a gap, so a chunk that arrives late leaves no hole. */
const LEAD_FRAMES = 3;
/** Beyond this the caller is heard late, so quiet frames are skipped until it catches up. */
const BEHIND_FRAMES = 10;
/** All that a caller can say while their connection is gone comes at once, up to 40 s of it. */
const MAX_QUEUED_FRAMES = 2_000;
/** A stalled process skips the time it missed rather than sending it in one burst. */
const MAX_CATCH_UP_MS = 200;
/** Lost packets to fill in; a longer gap is silence the listener hears anyway. */
const MAX_CONCEALED = 5;
/** The received audio is handed on in chunks of 100 ms. */
const CHUNK_BYTES = FRAME_BYTES * 5;

/** The caller's audio, cut into frames for a clock that never pauses. */
export class FrameQueue {
  private frames: { pcm: Buffer; speech: boolean }[] = [];
  private readonly loudness = new CallerLoudness();
  /** The start of a frame that is yet to be filled. */
  private rest: Buffer = Buffer.alloc(0);
  private waited = 0;

  push(pcm: Buffer): void {
    const joined = Buffer.concat([this.rest, pcm]);
    const whole = joined.length - (joined.length % FRAME_BYTES);
    for (let start = 0; start < whole; start += FRAME_BYTES) {
      const pcm = joined.subarray(start, start + FRAME_BYTES);
      this.frames.push({ pcm, speech: this.loudness.isSpeech(pcm) });
    }
    this.rest = joined.subarray(whole);
    if (this.frames.length > MAX_QUEUED_FRAMES) this.frames = this.frames.slice(-MAX_QUEUED_FRAMES);
  }

  /** The next frame to send, silence when there is nothing to say. */
  next(): Buffer {
    if (!this.frames.length) this.waited = 0;
    else if (this.waited < LEAD_FRAMES) this.waited += 1;
    else {
      while (this.frames.length > BEHIND_FRAMES && !this.frames[0]!.speech) this.frames.shift();
      return this.frames.shift()!.pcm;
    }
    return Buffer.alloc(FRAME_BYTES);
  }
}

/** Two-way PCM16 24 kHz mono audio over WebRTC. */
export interface WebRtcAudio {
  readonly offer: string;
  accept(answer: string): Promise<void>;
  send(pcm: Buffer): void;
  close(): Promise<void>;
}

/** Prepares the server's end of a WebRTC call with one audio track. */
export async function openWebRtcAudio(handlers: {
  onAudio: (pcm: Buffer) => void;
  onConnected: () => void;
  /** The connection could not be made, or broke; not called after `close`. */
  onLost: () => void;
}): Promise<WebRtcAudio> {
  // Loaded by the first call that needs them, not by every server.
  const [opus, webrtc] = await Promise.all([import("libopus-wasm"), import("werift")]);
  const codec = { channels: 1, sampleRate: SAMPLE_RATE } as const;
  const [encoder, decoder] = await Promise.all([
    opus.createEncoder({ ...codec, application: opus.Application.Voip, frameSize: FRAME_SAMPLES }),
    opus.createDecoder(codec),
  ]);
  const peer = new webrtc.RTCPeerConnection({
    codecs: { audio: [webrtc.useOPUS({ payloadType: OPUS_PAYLOAD_TYPE })], video: [] },
    // The service has a public address, so no third server has to help find a way to it.
    iceServers: [],
  });
  const { sender } = peer.addTransceiver("audio", { direction: "sendrecv" });

  let closing: Promise<void> | undefined;
  const outgoing = new FrameQueue();
  let sequenceNumber = 0;
  let timestamp = 0;
  let nextFrameAt = 0;
  let clock: ReturnType<typeof setInterval> | undefined;
  const sendDue = () => {
    const now = performance.now();
    const missed = Math.floor((now - nextFrameAt - MAX_CATCH_UP_MS) / FRAME_MS);
    if (missed > 0) {
      nextFrameAt += missed * FRAME_MS;
      timestamp = (timestamp + missed * FRAME_TICKS) >>> 0;
    }
    for (; nextFrameAt <= now; nextFrameAt += FRAME_MS) {
      const payload = encoder.encode(outgoing.next());
      const header = new webrtc.RtpHeader({
        payloadType: OPUS_PAYLOAD_TYPE,
        sequenceNumber,
        timestamp,
        marker: sequenceNumber === 0,
      });
      sequenceNumber = (sequenceNumber + 1) & 0xffff;
      timestamp = (timestamp + FRAME_TICKS) >>> 0;
      void sender.sendRtp(new webrtc.RtpPacket(header, Buffer.from(payload)));
    }
  };

  let received: Buffer[] = [];
  let receivedBytes = 0;
  let lastSequenceNumber: number | undefined;
  const take = (samples: Int16Array) => {
    received.push(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    receivedBytes += samples.byteLength;
    if (receivedBytes < CHUNK_BYTES) return;
    const chunk = Buffer.concat(received);
    received = [];
    receivedBytes = 0;
    handlers.onAudio(chunk);
  };
  const receive = ({ header, payload }: RtpPacket) => {
    const step =
      lastSequenceNumber === undefined ? 1 : (header.sequenceNumber - lastSequenceNumber) & 0xffff;
    // Repeated, or too late to be played in its place.
    if (step === 0 || step > 0x8000) return;
    lastSequenceNumber = header.sequenceNumber;
    const lost = step - 1;
    if (lost <= MAX_CONCEALED) {
      for (let i = 0; i < lost; i++) take(decoder.decodePacketLoss(FRAME_SAMPLES));
    }
    take(decoder.decode(payload));
  };
  peer.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((packet) => {
      if (!closing) receive(packet);
    });
  });

  peer.connectionStateChange.subscribe((state) => {
    if (closing) return;
    if (state === "connected" && !clock) {
      nextFrameAt = performance.now();
      clock = setInterval(sendDue, FRAME_MS / 2);
      handlers.onConnected();
    } else if (state === "failed" || state === "closed") {
      handlers.onLost();
    }
  });

  await peer.setLocalDescription(await peer.createOffer());
  return {
    // The service waits for this server to reach it and needs none of its addresses.
    offer: peer.localDescription!.sdp.replace(/^a=(candidate:|end-of-candidates).*\r?\n/gm, ""),
    accept: (answer) => peer.setRemoteDescription({ type: "answer", sdp: answer }),
    send: (pcm) => outgoing.push(pcm),
    close: () => {
      closing ??= (async () => {
        clearInterval(clock);
        await peer.close();
        encoder.free();
        decoder.free();
      })();
      return closing;
    },
  };
}
