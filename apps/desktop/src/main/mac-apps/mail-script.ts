import { SCRIPT_TEXT } from "./mac-helper.js";

/**
 * Runs in `osascript -l JavaScript` through `runMacHelper`, so it answers as the Swift helper does:
 * the command as an argument, the input as JSON on stdin, and one JSON line back. Nothing a bot
 * writes becomes script source or shows in the process list. It only reads mail and saves drafts:
 * nothing here sends.
 */
export const MAIL_SCRIPT = `
ObjC.import("Foundation");
function run(argv) {
  const stdin = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const input = JSON.parse($.NSString.alloc.initWithDataEncoding(stdin, $.NSUTF8StringEncoding).js);
  try {
    return JSON.stringify({ ok: answer(argv[1], input || {}) });
  } catch (error) {
    // macOS errors: -1743 is a refused Automation permission, -1728 an object that isn't there.
    if (error.errorNumber === -1743) return JSON.stringify({ error: "denied" });
    if (error.errorNumber === -1728 || error.message === "missing")
      return JSON.stringify({ error: "missing" });
    return JSON.stringify({ error: error.errorNumber ? "failed " + error.errorNumber : "failed" });
  }
}

function answer(command, input) {
  const Mail = Application("Mail");
  const box = input.mailbox === "sent" ? "sent" : "inbox";
  const mailbox = () => (box === "sent" ? Mail.sentMailbox : Mail.inbox);
  ${SCRIPT_TEXT}
  const row = (messageId, account, from, subject, date) =>
    typeof messageId === "string" && messageId.trim() && messageId.length <= 998 && date
      ? {
          messageId,
          mailbox: box,
          account: short(account),
          from: short(from),
          subject: short(subject),
          receivedAt: date.toISOString(),
        }
      : undefined;
  const copyId = (message) => String(message.id()) + ":" + message.mailbox().account().id();
  const find = () => {
    // Internet Message-IDs can repeat. Bind the read to the exact Mail copy shown for consent.
    const matches = mailbox().messages.whose({ messageId: input.messageId })();
    if (command === "summary") {
      const candidates = matches.filter((each) =>
        (!input.account || short(each.mailbox().account().name()) === input.account) &&
        (!input.copyId || copyId(each) === input.copyId));
      if (candidates.length !== 1) throw new Error("missing");
      return candidates[0];
    }
    const approved = matches.filter((each) =>
      each.id() === input.localId && each.mailbox().account().id() === input.accountId);
    if (approved.length !== 1) throw new Error("missing");
    return approved[0];
  };
  const summary = (message) => row(
    message.messageId(),
    message.mailbox().account().name(),
    message.sender(),
    message.subject(),
    message.dateReceived(),
  );
  const requiredSummary = (message) => {
    const found = summary(message);
    if (!found) throw new Error("missing");
    return found;
  };
  switch (command) {
    case "access":
      Mail.accounts.name();
      return true;
    case "summary": {
      const message = find();
      return { ...requiredSummary(message), localId: message.id(), accountId: message.mailbox().account().id() };
    }
    case "search_mac_mail": {
      const query = input.query;
      const found = mailbox().messages.whose({
        _or: [{ subject: { _contains: query } }, { sender: { _contains: query } }],
      });
      // One Apple event for dates, then read only the selected summaries. A sync can
      // reorder the selection between calls, so check each selected date again.
      const dates = found.dateReceived();
      const matches = found();
      if (dates.length !== matches.length) throw new Error("missing");
      const newest = dates
        .map((date, index) => ({ message: matches[index], date }))
        .filter(({ date }) => date)
        .sort((a, b) => b.date - a.date);
      const rows = [];
      for (const { message, date } of newest) {
        if (rows.length === input.limit) break;
        const item = summary(message);
        if (item && item.receivedAt !== date.toISOString()) throw new Error("missing");
        if (item) rows.push({ ...item, copyId: copyId(message) });
      }
      return { messages: rows, truncated: newest.length > rows.length };
    }
    case "read_mac_mail": {
      const message = find();
      const text = String(message.content() || "");
      const to = message.toRecipients.address().map(short);
      const cc = message.ccRecipients.address().map(short);
      return {
        ...requiredSummary(message),
        copyId: copyId(message),
        to: to.slice(0, 100),
        cc: cc.slice(0, 100),
        text: clip(text, input.max),
        truncated: text.length > input.max || to.length > 100 || cc.length > 100,
      };
    }
    case "draft_mac_mail": {
      const draft = Mail.OutgoingMessage({
        subject: input.subject,
        content: input.text,
        visible: false,
      });
      Mail.outgoingMessages.push(draft);
      for (const address of input.to) draft.toRecipients.push(Mail.ToRecipient({ address }));
      for (const address of input.cc || []) draft.ccRecipients.push(Mail.CcRecipient({ address }));
      draft.save();
      draft.visible = true;
      return { subject: short(draft.subject()) };
    }
  }
  throw new Error("unsupported");
}
`;
