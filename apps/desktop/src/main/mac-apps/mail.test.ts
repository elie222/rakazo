import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { createMailHandler } from "./mail.js";

const message = {
  messageId: "<example@example.test>",
  mailbox: "inbox",
  account: "Work",
  from: "Example Sender <sender@example.test>",
  subject: "Quarterly plan",
  receivedAt: "2026-12-01T12:00:00.000Z",
};

function setup(answers: Record<string, MacHelperAnswer> = {}, confirmed = true) {
  const run = vi.fn(
    async ({ action }: { action: string }): Promise<MacHelperAnswer> =>
      answers[action] ?? { ok: true, data: action === "summary" ? message : true },
  );
  const context = {
    helper: vi.fn(),
    confirm: vi.fn(async () => confirmed),
  } satisfies MacAppContext;
  return { run, context, handler: createMailHandler(run) };
}

describe("mail handler", () => {
  it("names the message in the read confirmation and reads it from the inbox", async () => {
    const read = { ...message, to: ["owner@example.test"], cc: [], text: "Draft attached." };
    const { handler, context, run } = setup({ read_mac_mail: { ok: true, data: read } });
    const prepared = await handler.prepare(
      { action: "read_mac_mail", input: { messageId: message.messageId } },
      context,
    );
    expect(context.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: `${message.subject}\n${message.from}` }),
    );
    if (!("perform" in prepared)) throw new Error("expected a confirmed read");
    expect(await prepared.perform()).toEqual({ status: "ok", data: read });
    expect(run).toHaveBeenCalledWith({
      action: "read_mac_mail",
      input: expect.objectContaining({ messageId: message.messageId, mailbox: "inbox" }),
    });
  });

  it("shows the recipients before a draft and saves nothing when cancelled", async () => {
    const { handler, context, run } = setup({}, false);
    const draft = {
      action: "draft_mac_mail",
      input: {
        to: ["one@example.test"],
        cc: ["two@example.test"],
        subject: "Plan",
        text: "Hi",
      },
    };
    expect(await handler.prepare(draft, context)).toEqual({ status: "cancelled" });
    expect(context.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: "one@example.test, two@example.test\n\nPlan\n\nHi" }),
    );
    expect(run).not.toHaveBeenCalledWith(expect.objectContaining({ action: "draft_mac_mail" }));
  });

  it("reads a failed draft save as uncertain, since the compose window opens first", async () => {
    const { handler, context } = setup({ draft_mac_mail: { ok: false, error: "missing" } });
    const prepared = await handler.prepare(
      {
        action: "draft_mac_mail",
        input: { to: ["one@example.test"], subject: "Plan", text: "Hi" },
      },
      context,
    );
    if (!("perform" in prepared)) throw new Error("expected a confirmed draft");
    expect(await prepared.perform()).toEqual({ status: "uncertain" });
  });
});
