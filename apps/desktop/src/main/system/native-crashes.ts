import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ClientOperation } from "@rakazo/logging/monitoring";
import { app, crashReporter, webContents } from "electron";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import { createRendererMemoryHistory } from "../windows/renderer-memory.js";
import { readMinidumpMetadata } from "./minidump-metadata.js";

type Capture = (error: Error, operation: ClientOperation, tags: Record<string, string>) => void;
let installed = false;
let capture: Capture | undefined;
let writes: Promise<void> = Promise.resolve();
let epoch = 0;
const memory = createRendererMemoryHistory();

/** Main-process only: one metrics read a minute, no renderer work. */
function sampleRendererMemory(): void {
  if (!capture) return;
  const metrics = new Map(app.getAppMetrics().map((metric) => [metric.pid, metric]));
  const live = new Set<number>();
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed() || contents.isCrashed()) continue;
    const metric = metrics.get(contents.getOSProcessId());
    if (!metric) continue;
    live.add(contents.id);
    const high = memory.record(contents.id, {
      pid: metric.pid,
      creationTime: metric.creationTime,
      memoryMb: metric.memory.workingSetSize / 1024,
    });
    if (high)
      capture(
        new Error("Renderer memory high"),
        "desktop.renderer",
        memory.tags(contents.id, contents.getURL(), Date.now()),
      );
  }
  memory.retain(live);
}

/** Collect locally only; only exception code and faulting module offset are read, never process memory. */
export function configureNativeCrashReporting(base: string, next: Capture): void {
  const current = ++epoch;
  capture = next;
  if (!installed) {
    crashReporter.start({ uploadToServer: false });
    installed = true;
    const unexpected = new Set([
      "crashed",
      "oom",
      "abnormal-exit",
      "integrity-failure",
      "launch-failed",
    ]);
    app.on("render-process-gone", (_event, contents, details) => {
      if (unexpected.has(details.reason))
        capture?.(new Error(`Renderer stopped (${details.reason})`), "desktop.renderer", {
          ...memory.tags(contents.id, contents.getURL(), Date.now()),
          "native.crash": "true",
        });
      memory.forget(contents.id);
    });
    setInterval(sampleRendererMemory, 60_000).unref();
    app.on("child-process-gone", (_event, details) => {
      if (unexpected.has(details.reason))
        capture?.(
          new Error(`Child process stopped (${details.type}, ${details.reason})`),
          "desktop.child",
          {
            "native.crash": "true",
            "process.name": details.name ?? details.serviceName ?? details.type,
            "process.exit_code": String(details.exitCode),
          },
        );
    });
  }
  // A cached main-process dump belongs only to the connection active when it was created.
  const connection = createHash("sha256").update(base).digest("hex");
  const file = path.join(app.getPath("userData"), "native-crash-checkpoint.json");
  writes = writes
    .then(async () => {
      const saved = JSON.parse((await readPrivateFile(file, 1024)) ?? "null") as {
        connection?: string;
        checkedAt?: number;
        enabled?: boolean;
      } | null;
      if (current !== epoch) return;
      if (
        saved?.enabled &&
        saved.connection === connection &&
        typeof saved.checkedAt === "number"
      ) {
        const latest = await latestCrashDump();
        if (current !== epoch) return;
        if (latest && latest.mtimeMs > saved.checkedAt) {
          const metadata = await readMinidumpMetadata(latest.path);
          if (current !== epoch) return;
          const message = metadata?.location
            ? `Desktop native process crashed (${metadata.code} at ${metadata.location})`
            : metadata
              ? `Desktop native process crashed (${metadata.code})`
              : "Desktop native process crashed during the previous session";
          next(new Error(message), "desktop.startup", {
            "native.crash": "true",
            ...(metadata ? { "crash.code": metadata.code } : {}),
            ...(metadata?.location ? { "crash.location": metadata.location } : {}),
          });
        }
      }
      await writePrivateFile(
        file,
        JSON.stringify({ connection, checkedAt: Date.now(), enabled: true }),
      );
    })
    .catch(() => undefined);
}

export function disableNativeCrashReporting(): void {
  epoch++;
  capture = undefined;
  memory.clear();
  const file = path.join(app.getPath("userData"), "native-crash-checkpoint.json");
  writes = writes
    .then(() => writePrivateFile(file, JSON.stringify({ checkedAt: Date.now(), enabled: false })))
    .catch(() => undefined);
}

async function latestCrashDump(): Promise<{ path: string; mtimeMs: number } | null> {
  let latest: { path: string; mtimeMs: number } | null = null;
  for (const directory of [
    app.getPath("crashDumps"),
    path.join(app.getPath("crashDumps"), "pending"),
    path.join(app.getPath("crashDumps"), "completed"),
  ]) {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith(".dmp")) continue;
      const fullPath = path.join(directory, entry.name);
      const metadata = await stat(fullPath).catch(() => undefined);
      const mtimeMs = metadata?.mtimeMs ?? 0;
      if (mtimeMs > (latest?.mtimeMs ?? 0)) latest = { path: fullPath, mtimeMs };
    }
  }
  return latest;
}
