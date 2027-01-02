import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import type { App } from "electron";
import { writePrivateFile } from "../setup/setup-store.js";

const GPU_FALLBACK_FILE = "gpu-fallback.json";
const GPU_CRASH_LOOP_COUNT = 3;
export const GPU_CRASH_LOOP_WINDOW_MS = 15_000;

const UNEXPECTED_REASONS = new Set([
  "crashed",
  "oom",
  "abnormal-exit",
  "integrity-failure",
  "launch-failed",
]);

interface GpuFallbackRecord {
  version?: unknown;
  osRelease?: unknown;
}

export function gpuFallbackPath(userDataDir: string): string {
  return path.join(userDataDir, GPU_FALLBACK_FILE);
}

/** Reads synchronously before Electron is ready; resets automatically after an app or OS update. */
export function shouldDisableHardwareAcceleration(
  userDataDir: string,
  version: string,
  osRelease: string,
): boolean {
  try {
    const raw = readFileSync(gpuFallbackPath(userDataDir), "utf8");
    const saved = JSON.parse(raw) as GpuFallbackRecord | null;
    return saved?.version === version && saved?.osRelease === osRelease;
  } catch {
    return false;
  }
}

export function installGpuCrashFallback(
  app: Pick<App, "disableHardwareAcceleration" | "getPath" | "getVersion" | "on">,
  options: {
    userDataDir?: string;
    version?: string;
    osRelease?: string;
    now?: () => number;
    write?: (file: string, content: string) => Promise<void>;
  } = {},
): boolean {
  const userDataDir = options.userDataDir ?? app.getPath("userData");
  const version = options.version ?? app.getVersion();
  const osRelease = options.osRelease ?? os.release();
  if (shouldDisableHardwareAcceleration(userDataDir, version, osRelease)) {
    app.disableHardwareAcceleration();
    return true;
  }
  const now = options.now ?? Date.now;
  const write = options.write ?? writePrivateFile;
  const recent: number[] = [];
  let persisted = false;

  app.on("child-process-gone", (_event, details) => {
    if (persisted || details.type !== "GPU" || !UNEXPECTED_REASONS.has(details.reason)) return;
    const timestamp = now();
    recent.push(timestamp);
    while (recent.length > 0 && timestamp - recent[0]! > GPU_CRASH_LOOP_WINDOW_MS) recent.shift();
    if (recent.length < GPU_CRASH_LOOP_COUNT) return;
    persisted = true;
    void bestEffort(
      "record GPU hardware acceleration fallback",
      write(gpuFallbackPath(userDataDir), JSON.stringify({ version, osRelease })),
    );
  });
  return false;
}
