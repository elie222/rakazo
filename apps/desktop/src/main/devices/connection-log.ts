import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { createLogger } from "@rakazo/logging";

const MAX_BYTES = 1024 * 1024;

export function createDeviceConnectionLog(dir: string, maxBytes = MAX_BYTES) {
  const file = path.join(dir, "device-connection.log");
  return createLogger({
    service: "desktop",
    sinks: [
      {
        write(event) {
          mkdirSync(dir, { recursive: true });
          const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
          if (size >= maxBytes) renameSync(file, `${file}.1`);
          appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
        },
      },
    ],
  });
}
