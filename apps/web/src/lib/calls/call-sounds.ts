import { bestEffort } from "@rakazo/logging/best-effort";
import endSound from "../../assets/sounds/warm-end.m4a";

let playing: HTMLAudioElement | null = null;

/** Soft end-of-call cue. Playback failure is ignored: the ended label still shows. */
export function playCallEndSound(): void {
  stopCallEndSound();
  if (typeof Audio !== "function") return;
  try {
    const audio = new Audio(endSound);
    playing = audio;
    void bestEffort("play the call end sound", Promise.resolve(audio.play()));
  } catch {
    // Autoplay, missing media, or a test environment without playback.
  }
}

/** A new call or a sign-out should not keep the previous end cue playing. */
export function stopCallEndSound(): void {
  playing?.pause();
  playing = null;
}
