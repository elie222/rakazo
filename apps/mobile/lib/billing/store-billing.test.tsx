// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getInstallSource = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({ getInstallSource }),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
});
afterEach(() => vi.unstubAllGlobals());

async function purchasesAllowed() {
  const { usePurchasesAllowed } = await import("./store-billing");
  let allowed: boolean | undefined;
  function Probe() {
    allowed = usePurchasesAllowed();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return allowed;
}

it.each([
  ["play", false],
  [null, false],
  ["apk", true],
])("allows purchases on an Android install from %s: %s", async (source, allowed) => {
  getInstallSource.mockResolvedValueOnce(source);
  expect(await purchasesAllowed()).toBe(allowed);
});
