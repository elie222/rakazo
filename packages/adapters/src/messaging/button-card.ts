import type { MessagingButton, MessagingOutboundAttachment } from "@rakazo/adapter-kit";
import type { PostableCard } from "chat";
import { Actions, Button, Card, CardText } from "chat";

/**
 * A message with buttons under it; the text alone is what clients without cards show.
 * `cardText` writes the body as the platform reads it, for the card and that text alike.
 */
export function buttonCard(
  body: string,
  buttons: readonly MessagingButton[],
  cardText: (text: string) => string = (text) => text,
): PostableCard {
  const text = CardText(cardText(body));
  const actions = buttons.map(({ id, label, value, style }) =>
    Button({ id, label, value, ...(style ? { style } : {}) }),
  );
  return {
    card: Card({ children: actions.length ? [text, Actions(actions)] : [text] }),
    fallbackText: cardText(body),
  };
}

/** Posts files in the same message as a card's buttons; `threadId` is the adapter's own. */
export type PostFilesCard = (
  threadId: string,
  card: PostableCard,
  files: readonly MessagingOutboundAttachment[],
) => Promise<{ id: string }>;
