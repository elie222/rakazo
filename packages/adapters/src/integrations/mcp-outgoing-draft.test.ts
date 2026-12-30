import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { mcpToolFields } from "./mcp-tool-metadata.js";

function tool(
  name: string,
  properties: Record<string, Record<string, unknown>>,
  annotations?: Tool["annotations"],
): Tool {
  return {
    name,
    inputSchema: { type: "object", properties },
    ...(annotations ? { annotations } : {}),
  };
}

describe("mcpOutgoingDraft via mcpToolFields", () => {
  it("recognizes Google Gmail MCP send_message", () => {
    const fields = mcpToolFields(
      tool("send_message", {
        to: { type: "array", items: { type: "string" } },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
        htmlBody: { type: "string" },
        attachments: { type: "array", items: { type: "object" } },
        replyThreadId: { type: "string" },
        replyToMessageId: { type: "string" },
        includeSignature: { type: "boolean" },
        draftId: { type: "string" },
      }),
      "https://gmailmcp.googleapis.com/mcp/v1",
    );

    expect(fields.outgoingDraft).toEqual({
      kind: "email",
      source: "Gmail",
      keys: { to: "to", cc: "cc", bcc: "bcc", subject: "subject", body: "body" },
      defaults: { attachments: [] },
      preservedKeys: ["replyThreadId", "replyToMessageId", "includeSignature"],
    });
  });

  it("recognizes self-hosted / stdio email MCP tools and Resend MCP", () => {
    const stdioGmail = mcpToolFields(
      tool("send_email", {
        to: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
        threadId: { type: "string" },
      }),
      undefined,
      { serverName: "Gmail" },
    );
    expect(stdioGmail.outgoingDraft).toEqual({
      kind: "email",
      source: "Gmail",
      keys: { to: "to", subject: "subject", body: "body" },
      preservedKeys: ["threadId"],
    });

    const resend = mcpToolFields(
      tool("send-email", {
        to: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        subject: { type: "string" },
        text: { type: "string" },
      }),
      "https://mcp.resend.com/mcp",
      { serverName: "Resend" },
    );
    expect(resend.outgoingDraft).toEqual({
      kind: "email",
      source: "Resend",
      keys: { to: "to", subject: "subject", body: "text" },
    });

    const pipedreamOutlook = mcpToolFields(
      tool("microsoft_outlook-send-email", {
        recipients: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        content: { type: "string" },
      }),
      "https://remote.mcp.pipedream.net/v3",
    );
    expect(pipedreamOutlook.outgoingDraft).toEqual({
      kind: "email",
      source: "Outlook",
      keys: { to: "recipients", subject: "subject", body: "content" },
    });
  });

  it("recognizes Slack MCP slack_send_message", () => {
    const fields = mcpToolFields(
      tool("slack_send_message", {
        channel_id: { type: "string" },
        text: { type: "string" },
        thread_ts: { type: "string" },
      }),
      "https://mcp.slack.com/mcp",
    );

    expect(fields.outgoingDraft).toEqual({
      kind: "message",
      source: "Slack",
      keys: { to: "channel_id", body: "text" },
      preservedKeys: ["thread_ts"],
    });
  });

  it("skips read-only tools and unrelated send tools", () => {
    expect(
      mcpToolFields(
        tool(
          "send_email",
          { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
          { readOnlyHint: true },
        ),
      ).outgoingDraft,
    ).toBeUndefined();

    expect(
      mcpToolFields(
        tool("send_message", {
          to: { type: "string" },
          body: { type: "string" },
        }),
        "https://mcp.example.test/mcp",
      ).outgoingDraft,
    ).toBeUndefined();
  });
});
