import { MEETING_MEDIA_PATH } from "@rakazo/adapters/meeting-media";
import { MEETING_SAMPLE_RATE } from "./meeting-audio.js";

const rakazoWordmark = `<svg class="wordmark" xmlns="http://www.w3.org/2000/svg" viewBox="56 -700 2837 706" fill="currentColor" role="img" aria-label="Rakazo"><path d="M56 0H165V-257C165 -336 195 -411 292 -411H339V-512H314C228 -512 188 -477 162 -435L151 -512H56ZM541.0 6C625.0 6 678.0 -30 710.0 -80V-78C710.0 -31 737.0 0 804.0 0H861.0V-94H839.0C816.0 -94 806.0 -101 806.0 -127V-332C806.0 -453 728.0 -518 592.0 -518C463.0 -518 377.0 -456 366.0 -356H472.0C480.0 -402 521.0 -431 587.0 -431C658.0 -431 699.0 -398 699.0 -339V-308H570.0C427.0 -308 351.0 -249 351.0 -144C351.0 -49 429.0 6 541.0 6ZM556.0 -78C497.0 -78 461.0 -105 461.0 -152C461.0 -203 498.0 -228 565.0 -228H699.0V-210C699.0 -131 646.0 -78 556.0 -78ZM903.0 0H1012.0V-130L1102.0 -224L1255.0 0H1382.0L1177.0 -305L1370.0 -512H1243.0L1012.0 -264V-700H903.0ZM1571.0 6C1655.0 6 1708.0 -30 1740.0 -80V-78C1740.0 -31 1767.0 0 1834.0 0H1891.0V-94H1869.0C1846.0 -94 1836.0 -101 1836.0 -127V-332C1836.0 -453 1758.0 -518 1622.0 -518C1493.0 -518 1407.0 -456 1396.0 -356H1502.0C1510.0 -402 1551.0 -431 1617.0 -431C1688.0 -431 1729.0 -398 1729.0 -339V-308H1600.0C1457.0 -308 1381.0 -249 1381.0 -144C1381.0 -49 1459.0 6 1571.0 6ZM1586.0 -78C1527.0 -78 1491.0 -105 1491.0 -152C1491.0 -203 1528.0 -228 1595.0 -228H1729.0V-210C1729.0 -131 1676.0 -78 1586.0 -78ZM1913.0 0H2357.0V-95H2058.0L2350.0 -435V-512H1919.0V-417H2205.0L1913.0 -77ZM2632.0 6C2788.0 6 2893.0 -99 2893.0 -256C2893.0 -412 2788.0 -518 2632.0 -518C2476.0 -518 2371.0 -412 2371.0 -256C2371.0 -99 2476.0 6 2632.0 6ZM2632.0 -86C2541.0 -86 2482.0 -157 2482.0 -256C2482.0 -355 2541.0 -426 2632.0 -426C2723.0 -426 2783.0 -355 2783.0 -256C2783.0 -157 2723.0 -86 2632.0 -86Z"/></svg>`;

export const meetingPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rakazo</title>
<link rel="stylesheet" href="${MEETING_MEDIA_PATH}/tile.css">
<script src="${MEETING_MEDIA_PATH}/bridge.js" defer></script>
</head>
<body>
<img class="bg" src="${MEETING_MEDIA_PATH}/mark.webp" alt="">
<main>
  ${rakazoWordmark}
  <h1></h1>
</main>
</body>
</html>`;

export const meetingTileStyles = `
@font-face {
  font-family: "Aeonik";
  src: url("${MEETING_MEDIA_PATH}/font.woff") format("woff");
  font-weight: 500;
  font-style: normal;
  font-display: swap;
}
* { box-sizing: border-box; }
:root { color-scheme: dark; font: 500 1rem "Aeonik", system-ui, -apple-system, sans-serif; }
body { margin: 0; height: 100dvh; position: relative; overflow: hidden; background: #000; color: #fff; }
.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 72% center; display: block; }
main { position: relative; z-index: 1; height: 100%; width: min(56vw, 40rem); padding: 0 8.5vw; display: flex; flex-direction: column; justify-content: center; align-items: flex-start; gap: clamp(0.65rem, 1.8vw, 1.35rem); background: linear-gradient(90deg, rgba(0, 0, 0, 0.82) 0%, rgba(0, 0, 0, 0.35) 68%, rgba(0, 0, 0, 0) 100%); }
.wordmark { height: clamp(1rem, 2.8vw, 2.25rem); width: auto; color: rgba(255, 255, 255, 0.62); }
h1 { margin: 0; font-size: clamp(1.75rem, 7.6vw, 5.5rem); font-weight: 500; line-height: 1.02; letter-spacing: -0.03em; overflow-wrap: anywhere; }
h1:empty { display: none; }
`;

/**
 * AudioWorklet processes audio off the camera page's rendering thread. The context runs at the
 * browser's own rate, since bot browsers can refuse a fixed one, so it averages down to ours.
 */
export const meetingAudioWorklet = `
class MeetingInput extends AudioWorkletProcessor {
  frames = new Float32Array(1024);
  offset = 0;
  phase = 0;
  sum = 0;
  count = 0;

  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.sum += sample;
      this.count++;
      this.phase += ${MEETING_SAMPLE_RATE};
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.frames[this.offset++] = this.sum / this.count;
      this.sum = 0;
      this.count = 0;
      if (this.offset === this.frames.length) {
        this.port.postMessage(this.frames, [this.frames.buffer]);
        this.frames = new Float32Array(1024);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("meeting-input", MeetingInput);
`;

export const meetingBridgeScript = `
const base = ${JSON.stringify(MEETING_MEDIA_PATH)};
// Keep the signed grant through reloads. The fragment is never sent in HTTP requests.
const grant = location.hash.slice(1);
const headers = { Authorization: "Bearer " + grant };
const noiseThreshold = 0.025;
const preRollLimit = 5;
const maxTurnFrames = 200;
const silenceFrames = 8;

let audio, microphone, processor, playback, pending;
let queued;
let preRoll = [];
let utterance = [];
let voiced = 0;
let quiet = 0;
let closed = false;
let context;
let step;

function interruptPlayback() {
  const interrupted = playback;
  playback = undefined;
  interrupted?.stop();
}

async function respond(frames) {
  const request = new AbortController();
  pending = request;
  try {
    const samples = new DataView(new ArrayBuffer(frames.length * frames[0].length * 2));
    let offset = 0;
    for (const frame of frames) {
      for (const sample of frame) {
        samples.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 32767, true);
        offset += 2;
      }
    }

    const response = await fetch(base + "/turn", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/octet-stream",
        ...(context ? { "X-Meeting-Context": context } : {}),
      },
      body: samples.buffer,
      signal: request.signal,
      credentials: "omit",
    });
    if (response.status === 401 || response.status === 403) close();
    if (!response.ok || request.signal.aborted) return;
    context = response.headers.get("X-Meeting-Context") ?? context;
    if (response.status === 204 || queued || utterance.length > 0) return;
    const spokenContext = response.headers.get("X-Meeting-Spoken-Context");
    const clip = await audio.decodeAudioData(await response.arrayBuffer());
    if (request.signal.aborted || queued || utterance.length > 0) return;

    const source = audio.createBufferSource();
    source.buffer = clip;
    source.connect(audio.destination);
    source.onended = () => {
      if (playback !== source) return;
      playback = undefined;
      context = spokenContext ?? context;
    };
    playback = source;
    source.start();
  } catch {
    if (!request.signal.aborted) console.warn("Meeting reply playback failed");
  } finally {
    pending = undefined;
    const next = queued;
    queued = undefined;
    if (next && !closed) void respond(next);
  }
}

function frame({ data: samples }) {
  const energy = samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length;
  const speaking = energy >= noiseThreshold * noiseThreshold;
  if (utterance.length === 0) {
    preRoll.push(samples);
    if (preRoll.length > preRollLimit) preRoll.shift();
    voiced = speaking ? voiced + 1 : 0;
    if (voiced < 3) return;
    interruptPlayback();
    utterance = preRoll;
    preRoll = [];
    quiet = 0;
    return;
  }

  utterance.push(samples);
  quiet = speaking ? 0 : quiet + 1;
  if (quiet < silenceFrames && utterance.length < maxTurnFrames) return;
  const frames = utterance;
  utterance = [];
  voiced = 0;
  if (pending) queued = [...(queued ?? []), ...frames].slice(-maxTurnFrames);
  else void respond(frames);
}

function close() {
  closed = true;
  pending?.abort();
  queued = undefined;
  interruptPlayback();
  processor?.disconnect();
  processor?.port.close();
  microphone?.getTracks().forEach((track) => track.stop());
  if (audio && audio.state !== "closed") void audio.close().catch(() => {
    console.warn("Meeting audio could not close");
  });
}

async function start() {
  if (!grant) return;
  const response = await fetch(base + "/session", { headers, credentials: "omit" });
  if (!response.ok || closed) return;
  const session = await response.json();
  document.querySelector("h1").textContent = session.botName;
  if (!session.voice) return;

  step = "microphone";
  microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
  if (closed) {
    close();
    return;
  }
  step = "audio";
  audio = new AudioContext();
  await audio.audioWorklet.addModule(base + "/audio-worklet.js");
  await audio.resume();
  processor = new AudioWorkletNode(audio, "meeting-input", {
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: "explicit",
  });
  processor.port.onmessage = frame;
  audio.createMediaStreamSource(microphone).connect(processor);
}

window.addEventListener("pagehide", close, { once: true });
// A cached document has released its microphone and must authenticate again when restored.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
void start().catch((error) => {
  close();
  console.warn("Meeting audio could not start");
  if (!step) return;
  void fetch(base + "/status", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ step, error: error?.name ?? "Error" }),
    credentials: "omit",
  }).catch(() => console.warn("Meeting audio status could not be sent"));
});
`;
