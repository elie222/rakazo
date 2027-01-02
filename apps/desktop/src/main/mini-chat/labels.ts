import { attachmentSizeLabel } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { MiniAttachments } from "./protocol.js";

export function miniChatLabels({ maxBytes, maxCount }: MiniAttachments) {
  const name = "{name}";
  return {
    expand: t("Expand"),
    empty: t("No messages yet"),
    reply: t("Reply"),
    send: t("Send"),
    loading: t("Loading…"),
    older: t("Load more"),
    open: t("Open Rakazo"),
    retry: t("Retry"),
    unread: t("Unread"),
    typing: t("Working…"),
    attach: t("Attach file"),
    remove: t("Remove"),
    sendAsFile: t("Send as file"),
    skipped: t("Skipped {items}", { items: "{items}" }),
    tooLarge: t("{name} (over {limit})", { name, limit: attachmentSizeLabel(maxBytes) }),
    tooMany: t("{name} (max {count} attachments)", { name, count: maxCount }),
  };
}

export function miniChatError(sending: boolean, imageRefused = false): string {
  if (imageRefused) return t("This model cannot read images. Choose a model that supports images.");
  return sending ? t("Could not send the message") : t("Couldn't load conversation");
}
