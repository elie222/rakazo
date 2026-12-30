import { execFile } from "node:child_process";
import path from "node:path";
import { app } from "electron";
import { isLanguageTag } from "../i18n.js";

// A single utterance of 16 kHz mono PCM. No file paths or audio on the command line.
export function transcribeLive(language: unknown, audio: unknown): Promise<string | null> {
  if (
    !isLanguageTag(language) ||
    !(audio instanceof Uint8Array) ||
    !audio.length ||
    audio.length % 2 ||
    audio.length > 960_000
  )
    return Promise.resolve(null);
  const helper = path.join(
    app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "build"),
    "speech",
    "rakazo-speech",
  );
  return new Promise((resolve) => {
    const child = execFile(
      helper,
      ["--live", language],
      { timeout: 5000, maxBuffer: 16_384 },
      (error, text) => {
        resolve(error ? null : text.trim());
      },
    );
    child.stdin?.on("error", () => resolve(null));
    child.stdin?.end(audio);
  });
}
