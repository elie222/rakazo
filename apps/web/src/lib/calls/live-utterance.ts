// The capture path supplies ~21 ms frames at 16 kHz. Keep the consonants before
// the first voiced frame, and never send part of an overlong command.
export function liveUtterance() {
  const frames: Uint8Array[] = [];
  let bytes = 0;
  let voiced = 0;
  let quiet = 0;
  let noise = 0.002;
  let overflow = false;
  function reset() {
    frames.length = bytes = voiced = quiet = 0;
    overflow = false;
  }
  function push(input: Float32Array, pcm: Uint8Array) {
    let energy = 0;
    for (const sample of input) energy += sample * sample;
    const rms = Math.sqrt(energy / input.length);
    const speech = rms > Math.max(0.009, noise * 3);
    if (!voiced && !speech) noise = 0.95 * noise + 0.05 * rms;
    if (!overflow) {
      frames.push(pcm);
      bytes += pcm.byteLength;
      if (bytes > 960_000) overflow = true;
    }
    if (speech) {
      voiced += pcm.byteLength;
      quiet = 0;
      return;
    }
    if (!voiced) {
      while (bytes > 6400) bytes -= frames.shift()!.byteLength;
      return;
    }
    quiet += pcm.byteLength;
    if (quiet < 12_800) return;
    const result = !overflow && voiced >= 3200 ? new Uint8Array(bytes) : undefined;
    if (result) {
      let offset = 0;
      for (const frame of frames) {
        result.set(frame, offset);
        offset += frame.byteLength;
      }
    }
    reset();
    return result;
  }
  return { push, reset };
}
