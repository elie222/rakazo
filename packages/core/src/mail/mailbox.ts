import type { Bot, MailMailboxDto } from "@rakazo/contracts";

export function botsForMailboxClaim(bots: readonly Bot[], userId: string | null | undefined) {
  return bots.filter((bot) => !bot.archivedAt && (!bot.ownerId || bot.ownerId === userId));
}

export function selectedMailbox(mailboxes: readonly MailMailboxDto[], selectedId: string | null) {
  return mailboxes.find((mailbox) => mailbox.id === selectedId) ?? mailboxes[0];
}

export function formatMailTimestamp(
  iso: string,
  locale: string,
  style: "compact" | "standard" = "standard",
) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(style === "standard" && date.getFullYear() !== now.getFullYear()
      ? { year: "numeric" }
      : {}),
  });
}
