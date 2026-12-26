import endSound from "../../assets/sounds/warm-end.m4a";

/** Soft end-of-call cue. Playback failure is ignored: the ended label still shows. */
export function playCallEndSound(): void {
  if (typeof Audio !== "function") return;
  try {
    const audio = new Audio(endSound);
    void audio.play()?.catch(() => undefined);
  } catch {
    // Autoplay, missing media, or a test environment without playback.
  }
}
