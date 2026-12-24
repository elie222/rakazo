import { describe, expect, it } from "vitest";
import {
  isVerbatimComposioResult,
  isVerbatimMcpResult,
  isVerbatimToolResult,
} from "./verbatim-mcp-result.js";

const servers = { ids: ["srv_mail"], slugs: ["mail__inbox"] };
const execute = (id: string) => isVerbatimMcpResult("connectors_execute_tool", { id }, servers);

describe("verbatim MCP results", () => {
  it("matches a direct MCP tool by its server slug, even one containing __", () => {
    expect(isVerbatimMcpResult("mcp__mail__inbox__get_message", {}, servers)).toBe(true);
    expect(isVerbatimMcpResult("mcp__mail__get_message", {}, servers)).toBe(false);
    expect(isVerbatimMcpResult("mcp__mail__inbox__get_message", {}, undefined)).toBe(false);
  });

  it("matches every catalog id form that names the server", () => {
    expect(execute("srv_mail:get_message")).toBe(true);
    expect(execute("mail__inbox:get_message")).toBe(true);
    expect(execute("Mail__Inbox/get_message")).toBe(true);
    expect(execute("mcp__mail__inbox__get_message")).toBe(true);
    expect(execute("srv_docs:search")).toBe(false);
    expect(
      isVerbatimMcpResult("installed_execute_tool", { id: "srv_mail:get_message" }, servers),
    ).toBe(false);
  });
});

describe("verbatim Composio results", () => {
  it("keeps native Composio tools whole only when the deployment opts in", () => {
    expect(isVerbatimComposioResult("COMPOSIO_GMAIL_FETCH_EMAILS", true)).toBe(true);
    expect(isVerbatimComposioResult("COMPOSIO_GMAIL_FETCH_EMAILS", false)).toBe(false);
    expect(isVerbatimComposioResult("COMPOSIO_GMAIL_FETCH_EMAILS", undefined)).toBe(false);
    expect(isVerbatimComposioResult("connectors_execute_tool", true)).toBe(false);
  });

  it("combines MCP and Composio matching for a tool call", () => {
    const servers = { ids: ["srv_mail"], slugs: ["mail"] };
    expect(isVerbatimToolResult("COMPOSIO_GMAIL_FETCH_EMAILS", {}, servers, true)).toBe(true);
    expect(isVerbatimToolResult("mcp__mail__get_message", {}, servers, false)).toBe(true);
    expect(isVerbatimToolResult("COMPOSIO_GMAIL_FETCH_EMAILS", {}, servers, false)).toBe(false);
  });
});
