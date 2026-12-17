import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";

const mobile = path.join(import.meta.dirname, "..");

// The watch's own copy of the live call protocol. Only a Mac with Xcode can run Swift.
it.skipIf(process.platform !== "darwin")(
  "keeps a live call through a lost connection",
  () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "watch-call-link-"));
    try {
      const binary = path.join(directory, "test");
      const sources = ["ios-watch/WatchCallLink.swift", "native/watch-call-link/main.swift"];
      execFileSync("xcrun", ["swiftc", "-swift-version", "6", ...sources, "-o", binary], {
        cwd: mobile,
      });
      execFileSync(binary, { encoding: "utf8" });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
