import { t } from "../i18n.js";

export function miniChatLabels() {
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
    more: t("Show more"),
  };
}

export function miniChatError({
  nonce,
  requestId,
}: {
  nonce?: string;
  requestId?: string;
}): string {
  if (requestId) return t("Could not submit this answer");
  return nonce ? t("Could not send the message") : t("Couldn't load conversation");
}
