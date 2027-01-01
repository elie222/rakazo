import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";

const mobile = path.join(import.meta.dirname, "..");

// Only a Mac with Xcode can run Swift.
it.skipIf(process.platform !== "darwin").each([
  [
    "keeps a live call through a lost connection",
    "6",
    "ios-watch/WatchCallLink.swift",
    "watch-call-link",
  ],
  [
    "turns the bot up and down in a watch call",
    "5",
    "ios-watch/WatchCallVolume.swift",
    "watch-call-volume",
    "modules/rakazo-live-audio/ios/LiveSpeechPlayer.swift",
  ],
  [
    "lowers queued iOS speech during an interruption",
    "5",
    "modules/rakazo-live-audio/ios/LiveSpeechPlayer.swift",
    "voice-overlap",
  ],
  [
    "plays live speech without gaps of its own",
    "5",
    "modules/rakazo-live-audio/ios/LiveSpeechPlayer.swift",
    "speech-gaps",
  ],
])(
  "%s",
  (_name, version, source, fixture, ...more) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${fixture}-`));
    try {
      const binary = path.join(directory, "test");
      const sources = [source, ...more, `native/${fixture}/main.swift`];
      execFileSync("xcrun", ["swiftc", "-swift-version", version, ...sources, "-o", binary], {
        cwd: mobile,
      });
      execFileSync(binary, { encoding: "utf8" });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
