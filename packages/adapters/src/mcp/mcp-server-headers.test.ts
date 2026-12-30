import { describe, expect, it } from "vitest";
import { mcpEndpointHeaders } from "./mcp-server-headers.js";

describe("MCP endpoint headers", () => {
  it("leaves other servers' headers as they are", () => {
    const headers = { Authorization: "Bearer token" };
    expect(mcpEndpointHeaders("https://mcp.weather.example/mcp", headers)).toBe(headers);
    expect(mcpEndpointHeaders("https://notgithubcopilot.com/mcp", headers)).toBe(headers);
  });

  it("asks GitHub's remote server not to defer write tools to a form", () => {
    expect(mcpEndpointHeaders("https://api.githubcopilot.com/mcp/", {})).toEqual({
      "X-MCP-Features": "mcp_apps_disable_form_deferral",
    });
    expect(mcpEndpointHeaders("https://api.enterprise.githubcopilot.com/mcp/", undefined)).toEqual({
      "X-MCP-Features": "mcp_apps_disable_form_deferral",
    });
  });

  it("adds the flag to features the person already set, once", () => {
    const headers = { authorization: "Bearer token", "x-mcp-features": "other_flag" };
    expect(mcpEndpointHeaders("https://api.githubcopilot.com/mcp/", headers)).toEqual({
      authorization: "Bearer token",
      "x-mcp-features": "other_flag,mcp_apps_disable_form_deferral",
    });
    const already = { ...headers, "x-mcp-features": "mcp_apps_disable_form_deferral,other_flag" };
    expect(mcpEndpointHeaders("https://api.githubcopilot.com/mcp/", already)).toBe(already);
  });
});
