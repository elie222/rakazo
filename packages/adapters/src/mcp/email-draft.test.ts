import { getLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { confirmationHash, mailOutgoingDraft, prepareMailSend } from "./mail-draft.js";

describe("mailOutgoingDraft", () => {
  it("recognizes Nylas and Gmail sends and ignores other servers", () => {
    expect(mailOutgoingDraft("send_message", "https://mcp.eu.nylas.com")?.envelope).toBe(
      "message_request",
    );
    expect(
      mailOutgoingDraft("send_message", "https://gmailmcp.googleapis.com/mcp/v1")?.source,
    ).toBe("Gmail");
    expect(mailOutgoingDraft("reply", "https://outlook.office.com/mcp")?.source).toBe("Outlook");
    expect(mailOutgoingDraft("send_mail", "https://graph.microsoft.com/mcp")?.source).toBe(
      "Outlook",
    );
    expect(mailOutgoingDraft("list_messages", "https://mcp.eu.nylas.com")).toBeUndefined();
    expect(mailOutgoingDraft("send_message", "https://mcp.example.test")).toBeUndefined();
    expect(mailOutgoingDraft("send_message", "https://nylas.com.evil.test")).toBeUndefined();
  });
});

describe("prepareMailSend", () => {
  const args = {
    grant_id: "grant-1",
    confirmation_hash: "old",
    message_request: { to: [{ email: "sam@example.test" }], subject: "Hi", body: "Hello" },
  };

  it("confirms an edited message and keeps the returned hash", async () => {
    const next = await prepareMailSend(
      async () => ({ structuredContent: { confirmation_hash: "fresh" } }),
      "https://mcp.eu.nylas.com",
      "send_message",
      args,
      true,
    );
    expect(next.confirmation_hash).toBe("fresh");
    expect(next.message_request).toBe(args.message_request);
  });

  it("leaves an unedited send and other tools on their own confirmation", async () => {
    const confirm = vi.fn(async () => ({ confirmation_hash: "fresh" }));
    expect(
      await prepareMailSend(confirm, "https://mcp.eu.nylas.com", "send_message", args, false),
    ).toBe(args);
    expect(confirm).not.toHaveBeenCalled();
    expect(
      await prepareMailSend(confirm, "https://mcp.eu.nylas.com", "list_messages", args, true),
    ).toBe(args);
  });

  it("reads a hash nested in a text block", () => {
    expect(
      confirmationHash({
        content: [{ type: "text", text: JSON.stringify({ confirmation_hash: "from-text" }) }],
      }),
    ).toBe("from-text");
  });

  it("stops when confirmation fails", async () => {
    const error = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    await expect(
      prepareMailSend(async () => ({}), "https://mcp.eu.nylas.com", "send_message", args, true),
    ).rejects.toThrow("could not confirm the edited message");
    await expect(
      prepareMailSend(
        async () => {
          throw new Error("down");
        },
        "https://mcp.eu.nylas.com",
        "send_message",
        args,
        true,
      ),
    ).rejects.toThrow("could not confirm the edited message");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("stops when confirmation reports an error", async () => {
    const error = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    await expect(
      prepareMailSend(
        async () => ({ isError: true, structuredContent: { confirmation_hash: "fresh" } }),
        "https://mcp.eu.nylas.com",
        "send_message",
        args,
        true,
      ),
    ).rejects.toThrow("could not confirm the edited message");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
