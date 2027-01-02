import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { App } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GPU_CRASH_LOOP_WINDOW_MS,
  gpuFallbackPath,
  installGpuCrashFallback,
  shouldDisableHardwareAcceleration,
} from "./gpu-fallback.js";

describe("GPU crash fallback", () => {
  const tempDirs: string[] = [];

  function tempDir() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rakazo-gpu-fallback-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("disables hardware acceleration only for the app and OS version that hit a crash loop", () => {
    const userDataDir = tempDir();
    writeFileSync(
      gpuFallbackPath(userDataDir),
      JSON.stringify({ version: "0.46.0", osRelease: "10.0.22631" }),
    );
    expect(shouldDisableHardwareAcceleration(userDataDir, "0.46.0", "10.0.22631")).toBe(true);
    expect(shouldDisableHardwareAcceleration(userDataDir, "0.47.0", "10.0.22631")).toBe(false);
    expect(shouldDisableHardwareAcceleration(userDataDir, "0.46.0", "10.0.26100")).toBe(false);

    const disableHardwareAcceleration = vi.fn();
    const app = Object.assign(new EventEmitter(), {
      disableHardwareAcceleration,
      getPath: () => userDataDir,
      getVersion: () => "0.46.0",
    }) as unknown as Pick<App, "disableHardwareAcceleration" | "getPath" | "getVersion" | "on">;

    expect(
      installGpuCrashFallback(app, {
        userDataDir,
        version: "0.46.0",
        osRelease: "10.0.22631",
      }),
    ).toBe(true);
    expect(disableHardwareAcceleration).toHaveBeenCalledOnce();
  });

  it("persists the fallback once after three rapid unexpected GPU crashes", () => {
    const userDataDir = tempDir();
    const disableHardwareAcceleration = vi.fn();
    const write = vi.fn(async () => {});
    const emitter = new EventEmitter();
    const app = Object.assign(emitter, {
      disableHardwareAcceleration,
      getPath: () => userDataDir,
      getVersion: () => "0.46.0",
    }) as unknown as Pick<App, "disableHardwareAcceleration" | "getPath" | "getVersion" | "on">;

    let clock = 1_000;
    expect(
      installGpuCrashFallback(app, {
        userDataDir,
        version: "0.46.0",
        osRelease: "10.0.22631",
        now: () => clock,
        write,
      }),
    ).toBe(false);
    expect(disableHardwareAcceleration).not.toHaveBeenCalled();

    // Non-GPU processes and clean exits do not count.
    emitter.emit("child-process-gone", {}, { type: "Utility", reason: "crashed" });
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "clean-exit" });

    // An old GPU crash outside the sliding window ages out.
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed" });
    clock += GPU_CRASH_LOOP_WINDOW_MS + 1;
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed" });
    clock += 1_000;
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed" });
    expect(write).not.toHaveBeenCalled();

    // Third crash within the window persists the fallback once.
    clock += 1_000;
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed" });
    emitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed" });
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(
      gpuFallbackPath(userDataDir),
      JSON.stringify({ version: "0.46.0", osRelease: "10.0.22631" }),
    );
  });
});
