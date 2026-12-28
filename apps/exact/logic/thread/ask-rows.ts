import type { AskReceipt, MessageBlock } from "@rakazo/contracts";
import {
  ALWAYS_ALLOW_BATCH_LABEL,
  NATIVE_RECEIPT_LABELS,
  receiptItems,
} from "@rakazo/core/action-approval";
import {
  askOptionLetter,
  isApprovalAskBlock,
  isSecretAskBlock,
  resolveAskChoice,
} from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";
import {
  DISMISS,
  SUBMIT,
  secretDestination,
  secretFields,
  secretOutcome,
  secretSubmitLabel,
} from "./ask-forms.ts";

type Row = Result<"thread">["rows"][number];
type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type ChoiceBlock = Extract<MessageBlock, { kind: "choice" }>;
type AskAction = NonNullable<AskBlock["actions"]>[number];

/** The parts of an ask row the block decides; the caller adds its id and time. */
type AskRow = Pick<
  Row,
  "text" | "detail" | "code" | "note" | "state" | "options" | "fields" | "receipt"
>;

function paymentReceipt(receipt: AskReceipt): NonNullable<AskRow["receipt"]> {
  return {
    items: receiptItems(receipt.items, [
      NATIVE_RECEIPT_LABELS.total,
      NATIVE_RECEIPT_LABELS.buttonAmount,
    ]),
    more: receipt.more ? `${receipt.more.count}${receipt.more.atLeast ? "+" : ""} more` : "",
    total: receipt.total ?? "",
    amount: receipt.amount ?? "",
    amountLabel:
      receipt.amountSource === "button"
        ? NATIVE_RECEIPT_LABELS.buttonAmount
        : NATIVE_RECEIPT_LABELS.total,
    source: receipt.button
      ? `Button “${receipt.button}” · ${NATIVE_RECEIPT_LABELS.source}`
      : NATIVE_RECEIPT_LABELS.source,
  };
}

/** What the onboarding question stores as its answer when it was closed without one. */
export const DISMISSED_CHOICE = "_dismissed";
/** The option that opens the agent import without answering the question. */
const AGENT_IMPORT_ACTION = "agent-import";
const ALLOW_IN_SPACE = new Set(["Allow in this space", "Allow for this chat"]);

function approvalLabel(action: AskAction, site: string | undefined): string {
  if (action.outcome === "created") return "Create space";
  if (action.outcome === "cancelled") return "Cancel";
  if (action.id === "allow" && ALLOW_IN_SPACE.has(action.label)) return "Allow in this space";
  if (action.id === "allow" && action.label === "Apply now") return "Apply now";
  if (action.id === "allow") return "Allow once";
  if (action.id === "always") {
    if (site) return `Always allow ${site}`;
    if (action.label === ALWAYS_ALLOW_BATCH_LABEL) return action.label;
    return "Always allow this tool";
  }
  if (action.id === "deny") return "Deny";
  return action.label;
}

function approvalOutcome(answer: string, actions: readonly AskAction[]): string {
  const outcome = actions.find((action) => action.id === answer)?.outcome;
  if (outcome === "created") return "Created";
  if (outcome === "cancelled") return "Cancelled";
  if (answer === "allow" && actions.some((a) => a.id === "allow" && a.label === "Apply now"))
    return "Approved";
  if (answer === "allow")
    return actions.some((action) => ALLOW_IN_SPACE.has(action.label))
      ? "Allowed in this space"
      : "Allowed once";
  if (answer === "always") return "Always allowed";
  if (answer === "deny") return "Denied";
  return "Answered";
}

/**
 * A request for something protected: a code, a key, a login, a card or an address. It is typed
 * into the card itself and goes only to the run's own user; another person sees it without fields.
 */
function secretRow(block: AskBlock, answerable: boolean, dismissable: boolean): AskRow {
  const base = { text: block.text, code: false, options: [], fields: [], receipt: null };
  if (block.status === "answered")
    return { ...base, detail: secretDestination(block, false), ...secretOutcome(block) };
  if (!answerable)
    return {
      ...base,
      detail: secretDestination(block, false),
      state: "closed",
      note: "No longer active",
    };
  const ownerOnly = Boolean(block.credential || block.oneTimeCode) && !dismissable;
  if (ownerOnly)
    return { ...base, detail: secretDestination(block, false), state: "closed", note: "" };
  return {
    ...base,
    detail: secretDestination(block, true),
    state: "open",
    note: "",
    fields: secretFields(block),
    options: [
      ...(dismissable ? [{ id: DISMISS, letter: "", label: "Dismiss", chosen: false }] : []),
      { id: SUBMIT, letter: "", label: secretSubmitLabel(block), chosen: false },
    ],
  };
}

/**
 * A question, an approval or a request for something typed. `answerable` is whether its run still
 * waits for this person, `dismissable` whether they may turn down a request for something protected,
 * and `answerShown` whether the answer already reads as their own message.
 */
export function askRow(
  block: AskBlock,
  answerable: boolean,
  dismissable: boolean,
  answerShown: boolean,
): AskRow {
  const answered = block.status === "answered";
  const actions = (block.actions ?? []).filter(
    (action) => action.id !== AGENT_IMPORT_ACTION || !answered,
  );
  const base = {
    text: block.instructionUpdate ? "Update instructions?" : block.text,
    detail: block.receipt ? "" : (block.detail ?? ""),
    receipt: block.receipt ? paymentReceipt(block.receipt) : null,
    code: block.detailFormat !== "text",
    note: "",
    options: [],
    fields: [],
  };
  if (block.expired) return { ...base, state: "closed", note: "Expired" };
  if (isSecretAskBlock(block)) return secretRow(block, answerable, dismissable);
  if (isApprovalAskBlock(block) || block.instructionUpdate) {
    if (answered) {
      const answer = block.answer ?? "";
      const refused =
        answer === "deny" ||
        actions.find((action) => action.id === answer)?.outcome === "cancelled";
      return {
        ...base,
        state: refused ? "closed" : "approved",
        note: approvalOutcome(answer, actions),
      };
    }
    if (!answerable) return { ...base, state: "closed", note: "No longer active" };
    return {
      ...base,
      state: "open",
      options: actions.map((action) => ({
        id: action.id,
        letter: "",
        label: approvalLabel(action, block.site),
        chosen: false,
      })),
    };
  }
  if (actions.length > 0) {
    const chosen = answered && block.answer ? resolveAskChoice(block.answer, actions) : undefined;
    return {
      ...base,
      state: answered ? "chosen" : answerable ? "open" : "closed",
      note: answered || answerable ? "" : "No longer active",
      options: actions.map((action, index) => ({
        id: action.id,
        letter: askOptionLetter(index),
        label: action.label,
        chosen: chosen?.id === action.id,
      })),
    };
  }
  if (answered) {
    const typed = block.answer && block.answer !== "approved" ? block.answer : "";
    return typed
      ? { ...base, state: "replied", note: answerShown ? "" : typed }
      : { ...base, state: "approved", note: block.answer === "approved" ? "Sent" : "Answered" };
  }
  // A question with no options is answered from the composer.
  return answerable
    ? { ...base, state: "open" }
    : { ...base, state: "closed", note: "No longer active" };
}

/** The first bot's opening question, or null once it was closed without an answer. */
export function choiceRow(block: ChoiceBlock): AskRow | null {
  if (block.answerId === DISMISSED_CHOICE) return null;
  return {
    text: block.question,
    detail: block.subtitle ?? "",
    receipt: null,
    code: false,
    note: "",
    fields: [],
    state: block.answerId ? "chosen" : "open",
    options: [
      ...block.options.map((option) => ({
        id: option.id,
        letter: option.letter,
        label: option.label,
        chosen: block.answerId === option.id,
      })),
      // The card's close button, drawn apart from its choices.
      ...(block.answerId
        ? []
        : [{ id: DISMISSED_CHOICE, letter: "", label: "Dismiss", chosen: false }]),
    ],
  };
}
