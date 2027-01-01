import type { LocalTranscriptionEngine } from "@rakazo/core";
import {
  localTranscriptionPreference,
  localTranscriptionPromptedPreference,
  resolveTinyAsrTarget,
} from "@rakazo/core";
import { createStoredPreference } from "../preferences/stored-preference";
import { cachedTinyAsrPackFiles, clearTinyAsrCache, downloadTinyAsrPack } from "./tinyasr-cache";
import { tinyAsrSupported } from "./tinyasr-speech";

export const localTranscriptionModel = createStoredPreference(localTranscriptionPreference);
export const localTranscriptionPrompted = createStoredPreference(
  localTranscriptionPromptedPreference,
);

/** Default downloadable on-device speech engine (currently backed by TinyASR). */
export const defaultLocalTranscriptionEngine: LocalTranscriptionEngine = {
  id: "tinyasr",
  isSupported: tinyAsrSupported,
  estimateDownloadMb(locale) {
    const target = resolveTinyAsrTarget(locale);
    return target ? target.pack.mb : null;
  },
  async downloadForLocale(locale, onProgress, signal) {
    const target = resolveTinyAsrTarget(locale);
    if (!target) throw new Error("This language is not supported by the offline speech model yet.");
    await downloadTinyAsrPack(target.pack.file, onProgress, signal);
  },
  async cachedPackCount() {
    return (await cachedTinyAsrPackFiles()).length;
  },
  clearCache: clearTinyAsrCache,
};
