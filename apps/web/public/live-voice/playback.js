const outputRate = 24000;
const preloadSeconds = 0.035;
const playbackLimitSeconds = 1.2;
const playbackSourceLimit = 128;
const burstGapSeconds = 0.25;

export class Playback {
  cursor = 0;
  discardUntil = 0;
  sources = new Set();

  constructor(context, setSpeaking, reportOverload) {
    this.context = context;
    this.setSpeaking = setSpeaking;
    this.reportOverload = reportOverload;
  }

  play(pcm) {
    if (pcm.byteLength === 0 || pcm.byteLength % 2 !== 0) return;

    const { currentTime } = this.context;
    if (currentTime < this.discardUntil) {
      this.discardUntil = currentTime + burstGapSeconds;
      return;
    }

    const frames = pcm.byteLength / 2;
    const start = this.cursor > currentTime ? this.cursor : currentTime + preloadSeconds;
    if (
      start - currentTime + frames / outputRate > playbackLimitSeconds ||
      this.sources.size === playbackSourceLimit
    ) {
      // Play the buffered prefix intact and discard the rest of an overloaded burst.
      this.discardUntil = currentTime + burstGapSeconds;
      this.reportOverload();
      return;
    }

    const audio = this.context.createBuffer(1, frames, outputRate);
    const samples = audio.getChannelData(0);
    const data = new DataView(pcm);
    for (let index = 0; index < frames; index += 1) {
      samples[index] = data.getInt16(index * 2, true) / 32768;
    }

    const source = this.context.createBufferSource();
    source.buffer = audio;
    source.connect(this.context.destination);
    source.onended = () => {
      source.disconnect();
      if (this.sources.delete(source) && this.sources.size === 0) this.setSpeaking(false);
    };
    this.sources.add(source);
    this.cursor = start + audio.duration;
    source.start(start);
    this.setSpeaking(true);
  }

  clear() {
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.cursor = 0;
    this.discardUntil = 0;
    this.setSpeaking(false);
  }
}
