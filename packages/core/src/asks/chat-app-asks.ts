import type { MessageBlock, ToolQuestion } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import { isApprovalAskBlock } from "../runs/action-approval.js";
import { TAKEOVER_COMPUTER_PENDING_STATE } from "../threads/thread-message-updates.js";
import { isQuestionAskBlock } from "./ask-replies.js";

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
  const lines = isQuestionAskBlock(block)
    ? [
        block.detail?.trim(),
        ...(block.actions ?? []).map((action, index) => `${index + 1}. ${action.label}`),
      ]
    : [];
  const note = appUrl ? `Answer in the app: ${appUrl}` : CHAT_APP_ASK_NOTE;
  return [block.text.trim(), ...lines, note].filter(Boolean).join("\n");
}

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** One button a chat app shows under a request; clicking it gives the answer `id` names. */
type ChatAppButton = { id: string; label: string; style?: "primary" | "danger" };

/**
 * The answers a chat app's buttons give an approval. Always allow stays in the app, whose card
 * shows which connector and actions the standing rule covers.
 */
const CHAT_APP_APPROVAL_ANSWERS: readonly string[] = ["allow", "deny"];

/** Most options a question shows as buttons; one with more stays a numbered list. */
const CHAT_APP_BUTTONS_MAX = 5;

/**
 * A pending request a chat app with buttons can answer in the chat, where one click is a whole
 * answer: an approval (Allow once or Deny), or the bot's question with a few options. A card
 * whose content is the decision (a draft to edit, a receipt, an instruction, settings or routine
 * change) stays in the app, where that content is shown.
 */
export function chatAppButtonAsk(block: MessageBlock): AskBlock | undefined {
  if (
    block.kind !== "ask" ||
    block.status === "answered" ||
    block.outgoingDraft ||
    block.receipt ||
    block.instructionUpdate ||
    block.settingsUpdate ||
    block.routineUpdate
  )
    return undefined;
  if (isApprovalAskBlock(block)) return block;
  const options = block.actions ?? [];
  return isQuestionAskBlock(block) &&
    options.length > 0 &&
    options.length <= CHAT_APP_BUTTONS_MAX &&
    // That option opens a picker only the app has.
    !options.some((action) => action.id === AGENT_IMPORT_ASK_ACTION_ID)
    ? block
    : undefined;
}

/** The buttons a chat app shows under a request `chatAppButtonAsk` returned. */
export function chatAppAskButtons(block: AskBlock): ChatAppButton[] {
  if (!isApprovalAskBlock(block))
    return (block.actions ?? []).map(({ id, label }) => ({ id, label }));
  return (block.actions ?? [])
    .filter(({ id }) => CHAT_APP_APPROVAL_ANSWERS.includes(id))
    .map(({ id, label }) => ({
      id,
      label,
      ...(id === "allow" ? { style: "primary" as const } : {}),
      ...(id === "deny" ? { style: "danger" as const } : {}),
    }));
}

/**
 * The request as a chat app with buttons posts it. A question shows its detail. An approval shows
 * its title, where to see it in full, then its detail (a command, a diff, tool input or the change
 * it makes), so the answer is never given blind; the link comes first, so a chat app that cuts a
 * long detail short still shows it.
 */
export function chatAppButtonAskText(block: AskBlock, appUrl?: string): string {
  const detail = block.detail?.trim();
  if (!isApprovalAskBlock(block)) return [block.text.trim(), detail].filter(Boolean).join("\n");
  return [
    block.text.trim(),
    appUrl && `Details: ${appUrl}`,
    detail &&
      (block.detailFormat === "code"
        ? // A fence inside the detail would end the block early and show the rest as formatting.
          `\`\`\`\n${detail.replace(/`{3,}/g, (run) => [...run].join("\u200b"))}\n\`\`\``
        : detail),
  ]
    .filter(Boolean)
    .join("\n");
}

/** A button under a tool's question and the answer it sends. */
type ToolQuestionButton = ChatAppButton & {
  answer: { action: "accept"; values: Record<string, string | boolean> } | { action: "decline" };
};

/**
 * The buttons that answer a tool's question in one click, or undefined when it needs a form: a
 * plain confirmation (no fields) is accepted or declined, one yes/no field answered Yes or No, and
 * one single-choice field with a few options answered by an option, as the server labels it.
 */
export function toolQuestionButtons(question: ToolQuestion): ToolQuestionButton[] | undefined {
  const [field, ...rest] = question.fields;
  if (!field)
    return [
      { id: "accept", label: "Accept", style: "primary", answer: { action: "accept", values: {} } },
      { id: "decline", label: "Decline", answer: { action: "decline" } },
    ];
  if (rest.length > 0) return undefined;
  const accept = (value: string | boolean) => ({
    action: "accept" as const,
    values: { [field.name]: value },
  });
  if (field.type === "boolean")
    return [
      { id: "yes", label: "Yes", answer: accept(true) },
      { id: "no", label: "No", answer: accept(false) },
    ];
  if (
    field.type !== "choice" ||
    field.options.length > CHAT_APP_BUTTONS_MAX ||
    // An empty value reads as no answer, so only the form can send it.
    field.options.some((option) => option.value === "")
  )
    return undefined;
  return field.options.map((option, index) => ({
    id: `option-${index}`,
    label: option.label,
    answer: accept(option.value),
  }));
}

/**
 * A tool's question as a chat app with buttons posts it: who asks, what, and the one field it
 * asks about. All of it is the server's own text.
 */
export function toolQuestionChatText(question: ToolQuestion): string {
  const field = question.fields[0];
  return [
    question.source && `${question.source} asks:`,
    question.message,
    field && [field.label, field.description].filter(Boolean).join(": "),
  ]
    .filter(Boolean)
    .join("\n");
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
