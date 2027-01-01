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

const editing = {
  headerKeys: [],
  oauthClientId: null,
  oauthAuthorizationServer: null,
} as unknown as McpServer;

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
