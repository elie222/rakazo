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
  };
}

export function miniChatError(sending: boolean): string {
  return sending ? t("Could not send the message") : t("Couldn't load conversation");
}

export function miniLinkPrompt(site: string | undefined) {
  return {
    title: t("Open external link?"),
    open: t("Open"),
    ...(site && { always: t("Always open {site}", { site }) }),
  };
}
