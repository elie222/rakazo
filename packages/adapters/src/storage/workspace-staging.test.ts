import { expect, it } from "vitest";
import { workspaceStaging } from "./workspace-staging.js";

it("protects the reserve as other writers fill the volume, including during a large file", async () => {
  const reserve = 2 * 1024 ** 3;
  const interval = 256 * 1024 ** 2;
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
