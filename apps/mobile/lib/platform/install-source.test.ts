import { expect, it, vi } from "vitest";
import { sellsPlans } from "./install-source";

const getInstallSource = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({ getInstallSource }),
}));

it.each([
  ["play", false],
  [null, false],
  ["apk", true],
])("sells plans on an Android install from %s: %s", async (source, sells) => {
  getInstallSource.mockResolvedValueOnce(source);
  expect(await sellsPlans("android")).toBe(sells);
});

it("sells plans on iOS without reading an install source", async () => {
  expect(await sellsPlans("ios")).toBe(true);
  expect(getInstallSource).not.toHaveBeenCalled();
});
