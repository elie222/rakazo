import { bestEffort } from "@rakazo/logging/best-effort";
import endSound from "../../assets/sounds/warm-end.m4a";

/** Same silent clip the speech player uses to unlock audio from a tap. */
const SILENT_CLIP =
  "data:audio/wav;base64,UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let cue: HTMLAudioElement | null = null;

function element(): HTMLAudioElement | null {
  if (typeof Audio !== "function") return null;
  if (!cue) cue = new Audio();
  return cue;
}

/** Safari allows later playback only on an element a user gesture already started. */
export function unlockCallEndSound(): void {
  const audio = element();
  if (!audio) return;
  try {
    audio.src = SILENT_CLIP;
    void bestEffort("unlock the call end sound", Promise.resolve(audio.play()));
  } catch {
    // Missing media, or a test environment without playback.
  }
}

/** Soft end-of-call cue. Playback failure is ignored: the ended label still shows. */
export function playCallEndSound(): void {
  stopCallEndSound();
  const audio = element();
  if (!audio) return;
  try {
    audio.src = endSound;
    void bestEffort("play the call end sound", Promise.resolve(audio.play()));
  } catch {
    // Autoplay, missing media, or a test environment without playback.
  }
}

/** A new call or a sign-out should not keep the previous end cue playing. */
export function stopCallEndSound(): void {
  cue?.pause();
}
