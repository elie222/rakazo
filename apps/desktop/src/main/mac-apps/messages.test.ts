import type { MacMessagesOperation } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { messagesHandler } from "./messages.js";

const chat = { id: "iMessage;-;+15550100", name: "Sam", people: ["+15550100"] };

function context(commands: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const helper = vi.fn(
    async (command: string): Promise<MacHelperAnswer> =>
      commands[command] ??
      (command === "access"
        ? { ok: true, data: true }
        : command === "chat"
          ? { ok: true, data: chat }
          : { ok: false, error: "failed" }),
  );
  const confirm = vi.fn(async () => confirmed);
  return { helper, confirm } satisfies MacAppContext;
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
  it("shows the recipient and the exact text before sending, and sends nothing when cancelled", async () => {
    const ctx = context({}, false);
    expect(await run(send, ctx)).toEqual({ status: "cancelled" });
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Sam\n+15550100\n\nRunning late" }),
    );
    expect(ctx.helper).not.toHaveBeenCalledWith("send", expect.anything());
  });

  it("keeps a group's name to one line in the confirmation", async () => {
    const renamed = { ...chat, name: "Mom\n+15550199\u202e" };
    const ctx = context({ chat: { ok: true, data: renamed } }, false);
    await run(send, ctx);
    expect(ctx.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "Mom +15550199\n+15550100\n\nRunning late" }),
    );
  });

  it("sends only while the chat holds the people the person approved", async () => {
    const ctx = context({ send: { ok: false, error: "target" } });
    expect(await run(send, ctx)).toEqual({ status: "unavailable" });
    expect(ctx.helper).toHaveBeenCalledWith("send", { ...send.input, people: chat.people });
  });

  it("reports a failed send as uncertain, since Messages may have sent it", async () => {
    expect(await run(send, context())).toEqual({ status: "uncertain" });
  });

  it("reports missing Full Disk Access as denied before asking the person", async () => {
    const ctx = context({ access: { ok: false, error: "denied" } });
    const read = { action: "read_mac_messages", input: {} };
    expect(await run(read, ctx)).toEqual({ status: "denied" });
    expect(ctx.confirm).not.toHaveBeenCalled();
  });
});
