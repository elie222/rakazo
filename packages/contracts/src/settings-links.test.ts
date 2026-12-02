import { describe, expect, it } from "vitest";
import { settingsLinkTarget } from "./settings-links.js";

describe("settingsLinkTarget", () => {
  it("reads a page and one of its controls", () => {
    expect(settingsLinkTarget("settings:computers/this-computer")).toEqual({
      page: "computers",
      control: "this-computer",
    });
    expect(settingsLinkTarget("settings:vault")).toEqual({ page: "vault" });
  });

  it("opens the page when the control is unknown or belongs to another page", () => {
    expect(settingsLinkTarget("settings:general/retired-toggle")).toEqual({ page: "general" });
    expect(settingsLinkTarget("settings:vault/this-computer")).toEqual({ page: "vault" });
  });

  it("opens General for a page it does not know", () => {
    expect(settingsLinkTarget("settings:constructor")).toEqual({ page: "general" });
  });

  it("ignores links that are not settings links", () => {
    expect(settingsLinkTarget("page:abc")).toBeUndefined();
    expect(settingsLinkTarget("https://example.com/settings:vault")).toBeUndefined();
    expect(settingsLinkTarget(undefined)).toBeUndefined();
  });
});
