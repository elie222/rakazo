import type { McpServer } from "@rakazo/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { emptyMcpServerDraft, McpHeaderFields, mcpServerConfig } from "./McpServerForm";

const draft = { headerName: "Authorization", headerValue: "" };
const update = () => {};

describe("McpHeaderFields", () => {
  it("marks a stored header value as stored without putting it in the input", () => {
    const html = renderToStaticMarkup(
      <McpHeaderFields draft={draft} update={update} hasStoredValue />,
    );
    expect(html).toContain("Stored encrypted");
    expect(html).toContain('value=""');
  });

  it("keeps the ordinary placeholder when no value is stored for the header", () => {
    expect(renderToStaticMarkup(<McpHeaderFields draft={draft} update={update} />)).toContain(
      "Optional header value",
    );
  });
});

const editing: McpServer = {
  id: "srv-1",
  spaceId: "space-1",
  slug: "x",
  name: "x",
  description: "",
  transport: "streamable_http",
  endpoint: "https://mcp.example.test",
  command: null,
  hasArgs: false,
  envKeys: [],
  fileKeys: [],
  headerKeys: [],
  hasSecret: true,
  oauthStatus: "none",
  oauthClientId: null,
  health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
  enabled: true,
  verbatimResults: false,
  revision: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

describe("mcpServerConfig", () => {
  it("does not send a whitespace-only secret when editing", () => {
    expect(
      mcpServerConfig(
        {
          ...emptyMcpServerDraft("streamable_http"),
          name: "x",
          endpoint: "https://mcp.example.test",
          secret: "   ",
        },
        editing,
      ).secret,
    ).toBeUndefined();
    expect(
      mcpServerConfig(
        {
          ...emptyMcpServerDraft("stdio"),
          name: "x",
          command: "/bin/mcp",
          secret: "\t\n  ",
        },
        editing,
      ).secret,
    ).toBeUndefined();
  });
});
