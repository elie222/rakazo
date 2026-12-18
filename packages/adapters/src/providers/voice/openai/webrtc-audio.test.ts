import { deferred } from "@rakazo/core/test-async";
import { expect, it } from "vitest";
import { RTCPeerConnection, useOPUS } from "werift";
import { isLoud } from "../../../voice/pcm-loudness.js";
import { FrameQueue, openWebRtcAudio } from "./webrtc-audio.js";

const FRAME = 960;
const tone = (frames: number) => {
  const pcm = Buffer.alloc(FRAME * frames);
  for (let i = 0; i < pcm.length / 2; i++) {
    pcm.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000)), i * 2);
  }
  return pcm;
};
const loudness = (queue: FrameQueue, frames: number) =>
  Array.from({ length: frames }, () => (isLoud(queue.next()) ? "x" : ".")).join("");

it("waits for a little of the caller's audio, so a late chunk leaves no hole", () => {
  const queue = new FrameQueue();
  queue.push(tone(5));
  const before = loudness(queue, 7);
  queue.push(tone(2));
  expect(before + loudness(queue, 4)).toBe("...xxxxxxx.");
});

it("catches up on a backlog in the caller's pauses, without cutting speech", () => {
  const queue = new FrameQueue();
  queue.push(Buffer.concat([tone(4), Buffer.alloc(FRAME * 30), tone(4)]));
  // After the first words, the pause shrinks to what still holds the backlog at its limit.
  expect(loudness(queue, 19)).toBe("...xxxx.......xxxx.");
});

it("catches up in the caller's pauses when there is noise around them too", () => {
  const queue = new FrameQueue();
  const noise = Buffer.alloc(FRAME * 1_000);
  for (let i = 0; i < noise.length / 2; i++) noise.writeInt16LE(i % 2 ? 400 : -400, i * 2);
  queue.push(Buffer.concat([noise, tone(5)]));
  const heard = Array.from({ length: 80 }, () => queue.next());
  expect(heard.some((frame) => frame.readInt16LE(FRAME / 4) > 1_000)).toBe(true);
});

it("loses nothing of a long stretch of speech that arrives at once", () => {
  const queue = new FrameQueue();
  queue.push(tone(1_500));
  expect(loudness(queue, 1_600).replaceAll(".", "")).toHaveLength(1_500);
});

it("carries audio both ways through a real WebRTC connection", async () => {
  // The other end sends back every packet it gets, as a public service would.
  const service = new RTCPeerConnection({
    codecs: { audio: [useOPUS({ payloadType: 111 })], video: [] },
    iceServers: [],
    iceAdditionalHostAddresses: ["127.0.0.1"],
  });
  const echo = service.addTransceiver("audio", { direction: "sendrecv" });
  service.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((packet) => void echo.sender.sendRtp(packet));
  });

  const cameBack = deferred();
  const ready = deferred();
  const audio = await openWebRtcAudio({
    onAudio: (pcm) => {
      if (pcm.length === FRAME * 5 && isLoud(pcm)) cameBack.resolve();
    },
    onConnected: () => ready.resolve(),
    onLost: () => undefined,
  });
  try {
    // This server's own addresses stay out of what it sends to the service.
    expect(audio.offer).not.toContain("a=candidate");
    await service.setRemoteDescription({ type: "offer", sdp: audio.offer });
    await service.setLocalDescription(await service.createAnswer());
    await audio.accept(service.localDescription!.sdp);
    await ready.promise;
    audio.send(tone(25));
    await cameBack.promise;
  } finally {
    await audio.close();
    await service.close();
  }
});
