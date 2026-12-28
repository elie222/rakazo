import type { MacMessagesOperation } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { messagesHandler } from "./messages.js";

const chat = { id: "iMessage;-;+15550100", name: "Sam", people: ["+15550100"] };

function context(commands: Record<string, MacHelperAnswer> = {}, approve = true) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ??
      (command === "access"
        ? { ok: true, data: true }
        : command === "chat"
          ? { ok: true, data: chat }
          : { ok: false, error: "failed" }),
  );
  const confirmSend = vi.fn(async () => approve);
  return { helper, confirmSend } satisfies MacAppContext;
}

const send: MacMessagesOperation = {
  action: "send_mac_message",
  input: { chat: chat.id, text: "Running late" },
};

async function run(operation: unknown, ctx: MacAppContext) {
  const prepared = await messagesHandler.prepare(operation, ctx);
  return "perform" in prepared ? prepared.perform() : prepared;
}

describe("messagesHandler", () => {
  it("declines group sends because membership can change", async () => {
    const ctx = context({
      chat: { ok: true, data: { ...chat, people: [...chat.people, "+15550199"] } },
    });
    expect(await run(send, ctx)).toEqual({ status: "unavailable" });
    expect(ctx.helper).not.toHaveBeenCalledWith("send", expect.anything());
  });

  it.each(["\u202e", "\u2067", "\u200e", "\u061c", "\u200b", "\0"])(
    "refuses hidden formatting %j in the outgoing text",
    async (control) => {
      const ctx = context();
      expect(
        await run({ ...send, input: { ...send.input, text: `Pay ${control}123` } }, ctx),
      ).toEqual({ status: "unavailable" });
      expect(ctx.helper).not.toHaveBeenCalledWith("send", expect.anything());
    },
  );

  it("preserves emoji and multiline text addressed to a direct participant", async () => {
    const ctx = context({ send: { ok: true, data: true } });
    const text = "  👩‍💻\nRunning late ↵ \\u{a}  ";
    expect(await run({ ...send, input: { ...send.input, text } }, ctx)).toEqual({
      status: "ok",
      data: { chat: chat.id },
    });
    expect(ctx.helper).toHaveBeenCalledWith("send", {
      chat: chat.id,
      text,
      recipient: chat.people[0],
    });
  });

  it("sends nothing unless the person confirms this text to this recipient", async () => {
    const ctx = context({ send: { ok: true, data: true } }, false);
    expect(await run(send, ctx)).toEqual({ status: "cancelled" });
    expect(ctx.confirmSend).toHaveBeenCalledWith(chat.people[0], send.input.text);
    expect(ctx.helper).not.toHaveBeenCalledWith("send", expect.anything());
  });

  it("refuses a text too long to show in full in the Send confirm", async () => {
    const ctx = context({ send: { ok: true, data: true } });
    for (const text of ["a".repeat(1001), "line\n".repeat(20)])
      expect(await run({ ...send, input: { ...send.input, text } }, ctx)).toEqual({
        status: "unavailable",
      });
    expect(ctx.confirmSend).not.toHaveBeenCalled();
  });

  it("sends only while the chat holds the expected participant", async () => {
    const ctx = context({ send: { ok: false, error: "target" } });
    expect(await run(send, ctx)).toEqual({ status: "unavailable" });
    expect(ctx.helper).toHaveBeenCalledWith("send", { ...send.input, recipient: chat.people[0] });
  });

  it("reports a failed send as uncertain, since Messages may have sent it", async () => {
    expect(await run(send, context())).toEqual({ status: "uncertain" });
  });

  it("declines a selected conversation when the helper rejects the roster", async () => {
    const ctx = context({ recent: { ok: false, error: "target" } });
    expect(await run({ action: "read_mac_messages", input: { chat: chat.id } }, ctx)).toEqual({
      status: "unavailable",
    });
    expect(ctx.helper).toHaveBeenCalledWith(
      "recent",
      expect.objectContaining({ chat: chat.id, people: chat.people }),
    );
  });

  it("reports missing Full Disk Access as denied", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    const read = { action: "read_mac_messages", input: {} };
    expect(await run(read, ctx)).toEqual({ status: "denied" });
  });
});
