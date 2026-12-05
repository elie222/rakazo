const targetRate = 16000;
const frameSamples = 320;

class Pcm16Capture extends AudioWorkletProcessor {
  inputSamplesPerOutput = sampleRate / targetRate;
  samplesRemaining = this.inputSamplesPerOutput;
  sum = 0;
  frame = new DataView(new ArrayBuffer(frameSamples * 2));
  frameIndex = 0;

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;

    for (const sample of mono) {
      // Average over each target sample's interval, including fractional boundaries.
      let inputRemaining = 1;
      while (inputRemaining > 0) {
        const weight = Math.min(inputRemaining, this.samplesRemaining);
        this.sum += sample * weight;
        inputRemaining -= weight;
        this.samplesRemaining -= weight;
        if (this.samplesRemaining > 1e-9) continue;

        const value = Math.max(-1, Math.min(1, this.sum / this.inputSamplesPerOutput));
        this.frame.setInt16(this.frameIndex * 2, value * (value < 0 ? 32768 : 32767), true);
        this.frameIndex += 1;
        if (this.frameIndex === frameSamples) {
          this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
          this.frame = new DataView(new ArrayBuffer(frameSamples * 2));
          this.frameIndex = 0;
        }

        this.sum = 0;
        this.samplesRemaining = this.inputSamplesPerOutput;
      }
    }
    return true;
  }
}

registerProcessor("pcm16-capture", Pcm16Capture);
