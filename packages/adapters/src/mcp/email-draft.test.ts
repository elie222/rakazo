import { describe, expect, it } from "vitest";
import { confirmationHash, emailOutgoingDraft, withFreshNylasHash } from "./email-draft.js";

describe("emailOutgoingDraft", () => {
  it("recognizes Nylas and Gmail sends and ignores other servers", () => {
    expect(emailOutgoingDraft("send_message", "https://mcp.eu.nylas.com")?.envelope).toBe(
      "message_request",
    );
    expect(
      emailOutgoingDraft("send_message", "https://gmailmcp.googleapis.com/mcp/v1")?.source,
    ).toBe("Gmail");
    expect(emailOutgoingDraft("reply", "https://outlook.office.com/mcp")?.source).toBe("Outlook");
    expect(emailOutgoingDraft("send_mail", "https://graph.microsoft.com/mcp")?.source).toBe(
      "Outlook",
    );
    expect(emailOutgoingDraft("list_messages", "https://mcp.eu.nylas.com")).toBeUndefined();
    expect(emailOutgoingDraft("send_message", "https://mcp.example.test")).toBeUndefined();
    expect(emailOutgoingDraft("send_message", "https://nylas.com.evil.test")).toBeUndefined();
  });
});

describe("withFreshNylasHash", () => {
  it("confirms the edited message and keeps the returned hash", async () => {
    const args = {
      grant_id: "grant-1",
      confirmation_hash: "old",
      message_request: { to: [{ email: "sam@example.test" }], subject: "Hi", body: "Hello" },
    };
    const next = await withFreshNylasHash(
      async () => ({ structuredContent: { confirmation_hash: "fresh" } }),
      "https://mcp.eu.nylas.com",
      "send_message",
      args,
    );
    expect(next.confirmation_hash).toBe("fresh");
    expect(next.message_request).toBe(args.message_request);
  });

  it("reads a hash nested in a text block and leaves other tools alone", async () => {
    expect(
      confirmationHash({
        content: [{ type: "text", text: JSON.stringify({ confirmation_hash: "from-text" }) }],
      }),
    ).toBe("from-text");
    const args = { message_request: { body: "Hi" } };
    expect(
      await withFreshNylasHash(async () => ({}), "https://mcp.eu.nylas.com", "list_messages", args),
    ).toBe(args);
  });
});
