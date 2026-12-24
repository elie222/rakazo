import type { MailFolder, MailThreadSummary } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { FetchMessageObject, ListResponse, MessageAddressObject } from "imapflow";

export type ImapFolder = Exclude<MailFolder, "unread">;

export function imapFolderPath(folders: ListResponse[], folder: ImapFolder) {
  if (folder === "inbox") return "INBOX";
  const special = folder === "sent" ? "\\Sent" : "\\Archive";
  return folders.find((row) => row.specialUse === special && !row.flags.has("\\Noselect"))?.path;
}

export function imapMessageId(folder: ImapFolder, validity: bigint, uid: number) {
  return `${folder}:${validity}:${uid}`;
}

export function parseImapMessageId(id: string) {
  const match = /^(inbox|sent|archived):([1-9]\d{0,19}):([1-9]\d{0,9})$/.exec(id);
  if (!match || Number(match[3]) > 4294967295)
    throw new ClientError("BAD_REQUEST", "Invalid message ID.");
  return { folder: match[1] as ImapFolder, validity: BigInt(match[2]!), uid: Number(match[3]) };
}

export function addresses(value?: MessageAddressObject[]) {
  return (value ?? []).flatMap((entry) => (entry.address ? [entry.address] : []));
}

export function imapSummary(
  mailboxId: string,
  folder: ImapFolder,
  validity: bigint,
  row: FetchMessageObject,
): MailThreadSummary {
  const id = imapMessageId(folder, validity, row.uid);
  const from = row.envelope?.from?.[0];
  const date = new Date(row.internalDate ?? 0);
  return {
    id,
    mailboxId,
    subject: row.envelope?.subject ?? "",
    snippet: "",
    fromAddress: from?.address ?? "",
    fromName: from?.name ?? "",
    participants: [...addresses(row.envelope?.from), ...addresses(row.envelope?.to)],
    lastMessageId: id,
    lastMessageAt: Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString(),
    messageCount: 1,
    unread: !row.flags?.has("\\Seen"),
    archived: folder === "archived",
    hasSent: folder === "sent",
    hasAttachments: hasAttachments(row.bodyStructure),
    labelIds: [],
  };
}

function hasAttachments(body?: FetchMessageObject["bodyStructure"]): boolean {
  return Boolean(
    body &&
      (body.disposition === "attachment" ||
        body.dispositionParameters?.filename ||
        body.childNodes?.some(hasAttachments)),
  );
}
