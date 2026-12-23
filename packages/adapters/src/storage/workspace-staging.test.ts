import { expect, it } from "vitest";
import { workspaceStaging } from "./workspace-staging.js";

it("protects the reserve as other writers fill the volume, including during a large file", async () => {
  const reserve = 2 * 1024 ** 3;
  const interval = 16 * 1024 ** 2;
  let free = reserve + interval * 2;
  const staging = await workspaceStaging("staging", async () => free);
  expect(staging.available).toBe(interval * 2);
  expect(await staging.fits(interval)).toBe(true);
  free = reserve + 4096;
  expect(await staging.fits()).toBe(true);
  free = reserve;
  expect(await staging.fits(1)).toBe(false);
  expect(await staging.fits()).toBe(false);
});

it("refuses an oversized first write before it can consume the reserve", async () => {
  const staging = await workspaceStaging("staging", async () => 2 * 1024 ** 3 + 100);
  expect(await staging.fits(101)).toBe(false);
});

it("leaves room for another writer's outstanding batch before it hits the disk", async () => {
  const reserve = 2 * 1024 ** 3;
  const batch = 16 * 1024 ** 2;
  const free = async () => reserve + batch + 4096;
  const first = await workspaceStaging("volume", free);
  const second = await workspaceStaging("volume", free, async () => 1);
  expect(await first.fits(batch)).toBe(true);
  expect(second.available).toBe(4096);
  expect(await second.fits(4097)).toBe(false);
});
