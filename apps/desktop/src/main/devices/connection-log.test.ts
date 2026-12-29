import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeviceConnectionLog } from "./connection-log.js";

describe("device connection log", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "connection-log-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("appends lines and keeps one older file once full", async () => {
    const log = createDeviceConnectionLog(path.join(dir, "logs"), 1);
    log.info("first");
    log.info("second");
    const file = path.join(dir, "logs", "device-connection.log");
    expect(JSON.parse(await readFile(`${file}.1`, "utf8")).message).toBe("first");
    expect(JSON.parse(await readFile(file, "utf8")).message).toBe("second");
  });
});
