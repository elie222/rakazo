import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { cacheFirstAccountAvailability } from "./first-account-link.js";

afterEach(() => vi.restoreAllMocks());

it("shares a public availability read until its cache expires", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  const pending = deferred<boolean>();
  const load = vi.fn(() => pending.promise);
  const availability = cacheFirstAccountAvailability(load);
  const first = availability.read();
  const concurrent = availability.read();
  expect(load).toHaveBeenCalledOnce();
  pending.resolve(true);
  expect(await Promise.all([first, concurrent])).toEqual([true, true]);
  expect(await availability.read()).toBe(true);
  expect(load).toHaveBeenCalledOnce();

  now.mockReturnValue(2_001);
  expect(await availability.read()).toBe(true);
  expect(load).toHaveBeenCalledTimes(2);
});

it("does not report setup open after a claim completes during a read", async () => {
  const pending = deferred<boolean>();
  const availability = cacheFirstAccountAvailability(() => pending.promise);
  const read = availability.read();
  availability.close();
  pending.resolve(true);
  expect(await read).toBe(false);
  expect(await availability.read()).toBe(false);
});

it("retries immediately after a failed availability read", async () => {
  vi.spyOn(Date, "now").mockReturnValue(0);
  const load = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce(true);
  const availability = cacheFirstAccountAvailability(load);
  await expect(availability.read()).rejects.toThrow("db down");
  expect(await availability.read()).toBe(true);
  expect(load).toHaveBeenCalledTimes(2);
});
