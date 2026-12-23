import type { ImapFlow } from "imapflow";
import { describe, expect, it, vi } from "vitest";
import type { ImapDeps } from "./imap-accounts.js";
import { loadImapAccount } from "./imap-accounts.js";
import type { MailLogin } from "./imap-connection.js";
import { publicMailAddress } from "./imap-connection.js";
import { ImapMailProvider } from "./imap-mail-provider.js";
import { imapMessageId, parseImapMessageId } from "./imap-message.js";

const actor = { userId: "owner", spaceId: "space" };
const account = {
  id: "imap-account",
  address: "test@example.test",
  host: "imap.example.test",
  smtpHost: null,
  username: "test@example.test",
  password: "fake-password",
};

function fixture() {
  const row = {
    uid: 7,
    seq: 1,
    envelope: {
      subject: "Invoice",
      messageId: "<test@example.test>",
      from: [{ address: "sender@example.test", name: "Sender" }],
      to: [{ address: account.address }],
    },
    flags: new Set<string>(),
    internalDate: new Date("2026-01-01T12:00:00Z"),
    source: Buffer.from(
      "From: sender@example.test\r\nTo: test@example.test\r\nSubject: Invoice\r\n\r\nTest body",
    ),
  };
  const mailboxOpen = vi.fn(async (path: string) => ({ path, uidValidity: 123n, exists: 1 }));
  const client = {
    mailboxOpen,
    list: async () => [
      { path: "Sent Items", specialUse: "\\Sent", flags: new Set() },
      { path: "Archive", specialUse: "\\Archive", flags: new Set() },
    ],
    search: vi.fn(async () => [7]),
    fetchAll: vi.fn(async () => [row]),
    fetchOne: vi.fn(async () => row),
    messageFlagsAdd: vi.fn(async () => true),
    messageFlagsRemove: vi.fn(async () => true),
    messageMove: vi.fn(async () => ({ uidMap: new Map() })),
    capabilities: new Map([["MOVE", true]]),
  };
  const connect = async <T>(_login: MailLogin, fn: (connection: ImapFlow) => Promise<T>) =>
    fn(client as unknown as ImapFlow);
  const provider = new ImapMailProvider({} as ImapDeps, connect, async () => account);
  return { provider, client };
}

describe("external mail boundary", () => {
  it("rejects blocked host names before lookup and refuses mixed DNS answers", async () => {
    const resolver = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    await expect(publicMailAddress("localhost", resolver)).rejects.toThrow("public mail server");
    expect(resolver).not.toHaveBeenCalled();
    await expect(publicMailAddress("imap.example.test", resolver)).rejects.toThrow(
      "public mail server",
    );
    await expect(
      publicMailAddress("imap.example.test", async () => [
        { address: "::ffff:169.254.169.254", family: 6 },
      ]),
    ).rejects.toThrow();
    expect(
      await publicMailAddress("imap.example.test", async () => [{ address: "8.8.8.8", family: 4 }]),
    ).toBe("8.8.8.8");
  });

  it("rejects mailbox IDs from a different member before opening a credential", async () => {
    const findFirst = vi.fn(async () => null);
    const load = vi.fn();
    const deps = {
      prisma: { externalMailAccount: { findFirst } },
      secrets: { load },
    } as unknown as ImapDeps;
    await expect(loadImapAccount(deps, actor, "imap-not-mine")).rejects.toThrow(
      "Mailbox not found",
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { ...actor, id: "imap-not-mine" },
      include: { credential: true },
    });
    expect(load).not.toHaveBeenCalled();
  });

  it("binds read and mutation to folder and UIDVALIDITY, never an arbitrary mailbox path", async () => {
    const { provider, client } = fixture();
    await expect(provider.getThread(actor, account.id, "inbox:122:7")).rejects.toThrow(
      "mailbox has changed",
    );
    expect(client.fetchOne).not.toHaveBeenCalled();
    expect(() => parseImapMessageId("Private:123:7")).toThrow("Invalid message ID");
    expect(() => parseImapMessageId("inbox:123:4294967296")).toThrow("Invalid message ID");
    const id = imapMessageId("inbox", 123n, 7);
    const list = await provider.listThreads(actor, { mailboxId: account.id, folder: "inbox" });
    expect(list).toMatchObject([{ id, subject: "Invoice", unread: true }]);
    const detail = await provider.getThread(actor, account.id, id);
    expect(detail?.messages[0]).toMatchObject({ id, text: "Test body", verified: false });
    expect(client.fetchOne).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ source: { start: 0, maxLength: 5 * 1024 * 1024 } }),
      { uid: true },
    );
    await provider.setThreadState(actor, { mailboxId: account.id, threadId: id, read: true });
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(7, ["\\Seen"], { uid: true });
    await provider.setThreadState(actor, { mailboxId: account.id, threadId: id, archived: true });
    expect(client.messageMove).toHaveBeenCalledWith(7, "Archive", { uid: true });
    client.capabilities.clear();
    await expect(
      provider.setThreadState(actor, { mailboxId: account.id, threadId: id, archived: true }),
    ).rejects.toThrow("does not support");
    expect(client.messageMove).toHaveBeenCalledTimes(1);
  });

  it("does not show unfiltered messages when IMAP search returns no results", async () => {
    const { provider, client } = fixture();
    client.search.mockResolvedValueOnce([]);
    expect(
      await provider.listThreads(actor, {
        mailboxId: account.id,
        folder: "inbox",
        search: "missing",
      }),
    ).toEqual([]);
    expect(client.fetchAll).not.toHaveBeenCalled();
    await expect(
      provider.send(actor, { mailboxId: account.id, to: ["a@example.test"], text: "hello" }),
    ).rejects.toThrow("SMTP");
  });
});
