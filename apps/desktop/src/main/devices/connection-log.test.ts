import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeviceConnectionLog, createDeviceConnectionLogs } from "./connection-log.js";

describe("device connection log", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "connection-log-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("keeps appending when the older file cannot be replaced", async () => {
    const log = createDeviceConnectionLog(dir, 1);
    const file = path.join(dir, "device-connection.log");
    await mkdir(`${file}.1`);
    await writeFile(path.join(`${file}.1`, "held"), "");
    log.info("first");
    log.info("second");
    expect(await readFile(file, "utf8")).toContain("second");
  });

  it("numbers each connection", async () => {
    const next = createDeviceConnectionLogs(dir);
    next().info("first");
    next().info("second");
    const text = await readFile(path.join(dir, "device-connection.log"), "utf8");
    const lines = text.trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).connection)).toEqual([1, 2]);
  });

  it("appends lines and keeps one older file once full", async () => {
    const log = createDeviceConnectionLog(path.join(dir, "logs"), 1);
    log.info("first");
    log.info("second");
    const file = path.join(dir, "logs", "device-connection.log");
    expect(JSON.parse(await readFile(`${file}.1`, "utf8")).message).toBe("first");
    expect(JSON.parse(await readFile(file, "utf8")).message).toBe("second");
  });
});
