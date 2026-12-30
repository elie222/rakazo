import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { MacAppContext } from "./mac-apps.js";
import type { MacHelperAnswer } from "./mac-helper.js";
import { createMailHandler } from "./mail.js";
import { MAIL_SCRIPT } from "./mail-script.js";

const message = {
  messageId: "<example@example.test>",
  mailbox: "inbox",
  account: "Work",
  from: "Example Sender <sender@example.test>",
  subject: "Quarterly plan",
  receivedAt: "2026-12-01T12:00:00.000Z",
};

function setup(answers: Record<string, MacHelperAnswer> = {}) {
  const run = vi.fn(
    async ({ action }: { action: string }): Promise<MacHelperAnswer> =>
      answers[action] ?? {
        ok: true,
        data: action === "summary" ? { ...message, localId: 1, accountId: "primary" } : true,
      },
  );
  const context = { helper: vi.fn(), confirmSend: async () => true } satisfies MacAppContext;
  return { run, context, handler: createMailHandler(run) };
}

describe("mail handler", () => {
  it("reads the message from the inbox", async () => {
    const read = { ...message, to: ["owner@example.test"], cc: [], text: "Draft attached." };
    const { handler, context, run } = setup({ read_mac_mail: { ok: true, data: read } });
    const prepared = await handler.prepare(
      { action: "read_mac_mail", input: { messageId: message.messageId } },
      context,
    );
    if (!("perform" in prepared)) throw new Error("expected a prepared read");
    expect(await prepared.perform()).toEqual({ status: "ok", data: read });
    expect(run).toHaveBeenCalledWith({
      action: "read_mac_mail",
      input: expect.objectContaining({
        messageId: message.messageId,
        mailbox: "inbox",
        localId: 1,
        accountId: "primary",
      }),
    });
  });

  it.each(["inbox", "sent"] as const)("searches the requested %s mailbox", async (mailbox) => {
    const { handler, context, run } = setup({
      search_mac_mail: { ok: true, data: { messages: [] } },
    });
    const query = "Plan\nSent\u202eX";
    const prepared = await handler.prepare(
      { action: "search_mac_mail", input: { mailbox, query } },
      context,
    );
    if (!("perform" in prepared)) throw new Error("expected a search");
    await prepared.perform();
    expect(run).toHaveBeenCalledWith({
      action: "search_mac_mail",
      input: expect.objectContaining({ mailbox, query }),
    });
  });

  it("fills the search limit from readable messages when the newest lacks an ID", () => {
    const copies = ["", message.messageId].map((id, index) => ({
      id: () => index,
      messageId: () => id,
      dateReceived: () => new Date(Date.parse(message.receivedAt) - index * 1000),
      mailbox: () => ({ account: () => ({ id: () => "primary", name: () => message.account }) }),
      sender: () => message.from,
      subject: () => message.subject,
    }));
    const answer = vm.runInNewContext(`${MAIL_SCRIPT}\nanswer`, {
      ObjC: { import: () => {} },
      Application: () => ({
        inbox: {
          messages: {
            whose: () =>
              Object.assign(() => copies, {
                dateReceived: () => copies.map((item) => item.dateReceived()),
              }),
          },
        },
      }),
    });
    expect(answer("search_mac_mail", { query: "Plan", limit: 1 })).toMatchObject({
      messages: [{ messageId: message.messageId }],
      truncated: true,
    });
  });

  it("does not switch to another copy of the same message after confirmation", async () => {
    const account = "a".repeat(512);
    const content = vi.fn(() => "Private");
    function copy(localId: number, accountId: string) {
      return {
        id: () => localId,
        mailbox: () => ({ account: () => ({ id: () => accountId, name: () => account }) }),
        messageId: () => message.messageId,
        subject: () => message.subject,
        sender: () => message.from,
        dateReceived: () => new Date(message.receivedAt),
        content,
        toRecipients: { address: () => [] },
        ccRecipients: { address: () => [] },
      };
    }
    const copies = [copy(1, "primary"), copy(1, "secondary")];
    const answer = vm.runInNewContext(`${MAIL_SCRIPT}\nanswer`, {
      ObjC: { import: () => {} },
      Application: () => ({ inbox: { messages: { whose: () => () => copies } } }),
    });
    const handler = createMailHandler(async ({ action, input }) => {
      try {
        return { ok: true, data: answer(action, input) };
      } catch (error) {
        if ((error as Error).message !== "missing") throw error;
        return { ok: false, error: "missing" };
      }
    });
    const read = { action: "read_mac_mail", input: { messageId: message.messageId, account } };
    const { context } = setup();
    expect(await handler.prepare(read, context)).toEqual({ status: "unavailable" });
    const prepared = await handler.prepare(
      { ...read, input: { ...read.input, copyId: "1:primary" } },
      context,
    );
    if (!("perform" in prepared)) throw new Error("expected a prepared read");
    copies.splice(0, 1, copy(2, "primary"));
    expect(await prepared.perform()).toEqual({ status: "unavailable" });
    expect(content).not.toHaveBeenCalled();
  });

  it("reads a failed draft save as uncertain, since Mail may already have saved it", async () => {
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

it("sorts a single Mail selection and clips a read before a split emoji", () => {
  function item(id: number) {
    return {
      id: () => id,
      messageId: () => String(id),
      mailbox: () => ({ account: () => ({ name: () => "Work", id: () => "primary" }) }),
      dateReceived: () => new Date(id * 1000),
      sender: () => message.from,
      subject: () => message.subject,
      content: () => "a💬",
      toRecipients: { address: () => [] },
      ccRecipients: { address: () => [] },
    };
  }
  const older = item(1);
  const olderDate = vi.spyOn(older, "dateReceived");
  const found = Object.assign(
    vi.fn(() => [older, item(2)]),
    { dateReceived: () => [new Date(1000), new Date(2000)] },
  );
  const answer = vm.runInNewContext(`${MAIL_SCRIPT}\nanswer`, {
    ObjC: { import: () => {} },
    Application: () => ({ inbox: { messages: { whose: () => found } } }),
  });
  const result = answer("search_mac_mail", { query: "plan", limit: 1 });
  expect(olderDate).not.toHaveBeenCalled();
  expect(result.messages[0].messageId).toBe("2");
  expect(answer("read_mac_mail", { localId: 2, accountId: "primary", max: 2 })).toMatchObject({
    text: "a",
    truncated: true,
  });
});

it("keeps a partial Mail draft hidden when a recipient cannot be added", () => {
  const draft = {
    visible: false,
    toRecipients: [] as string[],
    ccRecipients: {
      push() {
        throw new Error("refused");
      },
    },
    save: vi.fn(),
  };
  const answer = vm.runInNewContext(`${MAIL_SCRIPT}\nanswer`, {
    ObjC: { import: () => {} },
    Application: () => ({
      OutgoingMessage: (props: object) => Object.assign(draft, props),
      outgoingMessages: [],
      ToRecipient: ({ address }: { address: string }) => address,
      CcRecipient: () => ({}),
    }),
  });
  expect(() =>
    answer("draft_mac_mail", { to: ["one@example.test"], cc: ["two@example.test"] }),
  ).toThrow("refused");
  expect(draft.toRecipients).toEqual(["one@example.test"]);
  expect(draft.visible).toBe(false);
  expect(draft.save).not.toHaveBeenCalled();
});
