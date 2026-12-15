import { deferred } from "@rakazo/core/test-async";
import { expect, it } from "vitest";
import { ComputerPreparation } from "./computer-preparation.js";

it("does not let a late completion publish or remove a newer preparation for the same id", async () => {
  const preparations = new ComputerPreparation("test machine");
  const old = deferred<void>();
  const next = deferred<void>();
  const first = preparations.prepare("machine", () => old.promise);
  await Promise.resolve();
  preparations.forget("machine");
  const second = preparations.prepare("machine", () => next.promise);
  old.resolve();
  await expect(first).rejects.toThrow("invalidated");
  expect(preparations.isReady("machine")).toBe(false);
  next.resolve();
  await second;
  expect(preparations.isReady("machine")).toBe(true);
});

it("retries failed setup and preserves completed setup through a pause", async () => {
  const preparations = new ComputerPreparation("test machine");
  const failed = preparations.prepare("machine", async () => {
    throw new Error("setup failed");
  });
  await expect(failed).rejects.toThrow("setup failed");
  await preparations.prepare("machine", async () => {});
  preparations.cancelPending("machine");
  expect(preparations.isReady("machine")).toBe(true);
});

it("honors teardown initiated by setup itself", async () => {
  const preparations = new ComputerPreparation("test machine");
  const first = preparations.prepare("machine", async () => preparations.forget("machine"));
  await expect(first).rejects.toThrow("invalidated");
  expect(preparations.isReady("machine")).toBe(false);
});
