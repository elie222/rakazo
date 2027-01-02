import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { endPart, shareProcess } from "./process-parts.js";

let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

it("exits at once when the process holds a single part", () => {
  endPart("worker");
  expect(process.exit).toHaveBeenCalledOnce();
});

it("waits for the other part to finish stopping", () => {
  shareProcess(["api", "worker"]);
  endPart("api");
  expect(process.exit).not.toHaveBeenCalled();
  endPart("worker");
  expect(process.exit).toHaveBeenCalledOnce();
});

it("stops the other part and keeps the failure code when one fails", () => {
  const stop = vi.fn();
  process.once("SIGTERM", stop);
  shareProcess(["api", "worker"]);
  endPart("worker", 1);
  expect(stop).toHaveBeenCalledOnce();
  expect(process.exit).not.toHaveBeenCalled();
  endPart("api");
  expect(process.exit).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});
