import { expect, it } from "vitest";
import { mcpAppLogo } from "./mcp-app-logos.js";

it("finds distinct bundled SVGs for the six supported Google apps", () => {
  const apps = ["gmail", "drive", "docs", "sheets", "slides", "calendar"];
  const logos = apps.map((app) => mcpAppLogo(`https://${app}mcp.googleapis.com/mcp/v1`));
  expect(new Set(logos).size).toBe(apps.length);
  for (const logo of logos) {
    expect(logo).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(atob(logo?.split(",")[1] ?? "")).toMatch(/^<svg .*<path .*<\/svg>$/);
  }
});

it.each([
  null,
  "invalid",
  "https://constructor/mcp",
  "https://gmailmcp.googleapis.com.example.test/mcp",
  "http://gmailmcp.googleapis.com/mcp/v1",
])("keeps the fallback for %s", (endpoint) => {
  expect(mcpAppLogo(endpoint)).toBeNull();
});
