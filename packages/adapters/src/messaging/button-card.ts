import type { MessagingButton } from "@rakazo/adapter-kit";
import type { PostableCard } from "chat";
import { Actions, Button, Card, CardText } from "chat";

/**
 * A message with buttons under it; the text alone is what clients without cards show. Card text
 * reaches Slack, the one chat app with buttons, as raw mrkdwn, where `<...>` is a mention or a
 * link, so it is escaped: a card can carry a connected server's own words.
 */
export function buttonCard(body: string, buttons: readonly MessagingButton[]): PostableCard {
  const escaped = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const text = CardText(escaped);
  const actions = buttons.map(({ id, label, value, style }) =>
    Button({ id, label, value, ...(style ? { style } : {}) }),
  );
  return {
    card: Card({ children: actions.length ? [text, Actions(actions)] : [text] }),
    fallbackText: escaped,
  };
}
