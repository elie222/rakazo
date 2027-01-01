import { beforeEach, expect, it, vi } from "vitest";
import { openExternalUrl, openProviderPage, openSignInUrl } from "./open-url";

const mocks = vi.hoisted(() => ({
  openURL: vi.fn(),
  openBrowserAsync: vi.fn(),
  platform: { OS: "ios" },
}));
vi.mock("react-native", () => ({ Linking: { openURL: mocks.openURL }, Platform: mocks.platform }));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: mocks.openBrowserAsync }));

beforeEach(() => {
  mocks.platform.OS = "ios";
  mocks.openURL.mockReset().mockResolvedValue(true);
  mocks.openBrowserAsync.mockReset().mockResolvedValue({ type: "opened" });
});

it("opens a link through the system", async () => {
  await openExternalUrl("https://example.test/terms/");
  expect(mocks.openURL).toHaveBeenCalledWith("https://example.test/terms/");
  expect(mocks.openBrowserAsync).not.toHaveBeenCalled();
});

it("opens a web page the system refuses in the in-app browser", async () => {
  mocks.openURL.mockRejectedValue(new Error("Unable to open URL: https://example.test/terms/"));
  await openExternalUrl("https://example.test/terms/");
  expect(mocks.openBrowserAsync).toHaveBeenCalledWith("https://example.test/terms/");
});

it("falls back when the system opener throws instead of rejecting", async () => {
  mocks.openURL.mockImplementation(() => {
    throw new Error("Could not open URL");
  });
  await openExternalUrl("https://example.test/terms/");
  expect(mocks.openBrowserAsync).toHaveBeenCalledWith("https://example.test/terms/");
});

it("never hands another scheme to the system opener", async () => {
  await openExternalUrl("javascript:alert(1)");
  await openExternalUrl("file:///etc/passwd");
  await openExternalUrl("rakazo://auth/callback?token=secret");
  expect(mocks.openURL).not.toHaveBeenCalled();
  expect(mocks.openBrowserAsync).not.toHaveBeenCalled();
});

it("settles without a browser fallback when nothing can open the link", async () => {
  mocks.openURL.mockRejectedValue(new Error("No Activity found to handle Intent"));
  await expect(openExternalUrl("example")).resolves.toBeUndefined();
  expect(mocks.openBrowserAsync).not.toHaveBeenCalled();
  mocks.openBrowserAsync.mockRejectedValue(new Error("no browser"));
  await expect(openExternalUrl("https://example.test/")).resolves.toBeUndefined();
});

it("tells a sign-in when its page could not open", async () => {
  mocks.openURL.mockRejectedValue(new Error("No Activity found to handle Intent"));
  await expect(openSignInUrl("https://example.test/")).resolves.toBeUndefined();
  mocks.openBrowserAsync.mockRejectedValue(new Error("no browser"));
  await expect(openSignInUrl("https://example.test/")).rejects.toThrow("Could not open");
  await expect(openSignInUrl("rakazo://auth/callback")).rejects.toThrow("Could not open");
});

it("opens provider pages in a browser tab on Android, where the provider's app would take them", async () => {
  await openProviderPage("https://chatgpt.com/#settings/Security");
  expect(mocks.openURL).toHaveBeenCalledWith("https://chatgpt.com/#settings/Security");
  mocks.platform.OS = "android";
  mocks.openURL.mockClear();
  await openProviderPage("https://chatgpt.com/#settings/Security");
  expect(mocks.openURL).not.toHaveBeenCalled();
  expect(mocks.openBrowserAsync).toHaveBeenCalledWith("https://chatgpt.com/#settings/Security");
});
