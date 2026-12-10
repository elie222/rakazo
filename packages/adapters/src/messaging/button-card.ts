import type { MessagingButton } from "@rakazo/adapter-kit";
import type { PostableCard } from "chat";
import { Actions, Button, Card, CardText } from "chat";

/** A message with buttons under it; the text alone is what clients without cards show. */
export function buttonCard(body: string, buttons: readonly MessagingButton[]): PostableCard {
  const text = CardText(body);
  const actions = buttons.map(({ id, label, value, style }) =>
    Button({ id, label, value, ...(style ? { style } : {}) }),
  );
  return {
    card: Card({ children: actions.length ? [text, Actions(actions)] : [text] }),
    fallbackText: body,
  };
}
