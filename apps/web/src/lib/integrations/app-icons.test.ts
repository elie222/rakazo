import { describe, expect, it } from "vitest";
import { appIconForEndpoint } from "./app-icons";

describe("appIconForEndpoint", () => {
  it("returns the bundled mark for a known app's server", () => {
    expect(appIconForEndpoint("https://sheetsmcp.googleapis.com/mcp/v1")).toBe(
      "/app-icons/googlesheets.svg",
    );
    expect(appIconForEndpoint("https://gmailmcp.googleapis.com/mcp/v1")).toBe(
      "/app-icons/gmail.svg",
    );
  });

  it("returns null for unknown hosts, invalid URLs and no endpoint", () => {
    expect(appIconForEndpoint("https://example.com/mcp")).toBeNull();
    expect(appIconForEndpoint("not a url")).toBeNull();
    expect(appIconForEndpoint(null)).toBeNull();
  });
});
