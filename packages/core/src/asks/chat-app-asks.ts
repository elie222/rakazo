import type { MessageBlock } from "@rakazo/contracts";
import { TAKEOVER_COMPUTER_PENDING_STATE } from "../threads/thread-message-updates.js";
import { isQuestionAskBlock } from "./ask-replies.js";
import { askTextWithOptions } from "./question-card.js";

/** What a chat app adds to a pending question it cannot show as a card. */
export const CHAT_APP_ASK_NOTE = "(Answer in the app.)";

/**
 * How a still-pending question reads in a 1:1 chat app, which cannot show cards: the question,
 * its detail, and its options numbered in order, then where to answer it. Any other request, such
 * as an approval, a secret or an instruction change, keeps to its title: only its card can answer
 * it, and its detail can hold a command, a diff or tool input. An answered one adds nothing. With
 * `appUrl`, the bot's chat in the app, the note ends with that link so chat apps make it tappable.
 */
export function chatAppAskText(block: MessageBlock, appUrl?: string): string | undefined {
  if (block.kind !== "ask" || block.status === "answered") return undefined;
  const draft = block.outgoingDraft;
  if (draft) {
    const recipient = draft.values.kind === "post" ? undefined : `To: ${draft.values.to}`;
    const note = appUrl ? `Answer in the app: ${appUrl}` : CHAT_APP_ASK_NOTE;
    return [`${draft.source} draft`, recipient, draft.values.body.trim(), note]
      .filter(Boolean)
      .join("\n\n");
  }
  const lines = isQuestionAskBlock(block)
    ? [
        block.detail?.trim(),
        ...(block.actions ?? []).map((action, index) => `${index + 1}. ${action.label}`),
      ]
    : [];
  const note = appUrl ? `Answer in the app: ${appUrl}` : CHAT_APP_ASK_NOTE;
  return [askTextWithOptions(block).trim(), ...lines, note].filter(Boolean).join("\n");
}

/** What a chat app adds to a request to take over the bot's computer screen. */
export const CHAT_APP_TAKEOVER_NOTE = "(Take over the screen in the app.)";

/**
 * A pending takeover request in a 1:1 chat app. The screen can only be used in the app, so the
 * line says what is asked and where to do it.
 */
export function chatAppTakeoverText(block: {
  kind: string;
  state?: string;
  text?: string;
}): string | undefined {
  if (block.kind !== "computer" || block.state !== TAKEOVER_COMPUTER_PENDING_STATE)
    return undefined;
  return [block.text?.trim(), CHAT_APP_TAKEOVER_NOTE].filter(Boolean).join("\n");
}

/**
 * A connected app's card in a 1:1 chat app, which cannot show it. The card can hold an action,
 * such as an approval, that only works in the app, so the line says where to open it. It leaves
 * out the app's name: a plugin's configuration sets that name, and a chat app would render any
 * markup in it next to the real link. With `appUrl`, the bot's chat in the app, the line ends
 * with that link.
 */
export function chatAppCardText(appUrl?: string): string {
  return `A connected app sent a card. ${appUrl ? `Open it in the app: ${appUrl}` : "(Open it in the app.)"}`;
}

/**
 * A pending request to connect an app or approve a tool server in a 1:1 chat app. Like
 * `chatAppCardText`, it leaves out the name, which a bot can set.
 */
export function chatAppConnectText(appUrl?: string): string {
  return `Review the connection request in the app${appUrl ? `: ${appUrl}` : "."}`;
}
