const PCM16_24K_BYTES_PER_MS = 48;

/** How long a chunk of PCM16 at 24 kHz plays, in milliseconds. */
export function pcmMs(pcm: Buffer): number {
  return pcm.length / PCM16_24K_BYTES_PER_MS;
}

/** The same for a base64 chunk, without decoding it. */
export function audioMs(payload: string): number {
  return Buffer.byteLength(payload, "base64") / PCM16_24K_BYTES_PER_MS;
}
