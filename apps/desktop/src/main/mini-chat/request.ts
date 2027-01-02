import { toUSVString } from "node:util";
import type { MessageBlock } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import {
  isApprovalAccepted,
  isApprovalAskBlock,
  isQuestionAskBlock,
  isSecretAskBlock,
  plainTextFromMarkdown,
  resolveAskChoice,
  settledApprovalTitle,
} from "@rakazo/core";
import { t } from "../i18n.js";
import type { MiniRequest } from "./protocol.js";

type Ask = Extract<MessageBlock, { kind: "ask" }>;
/** An ask and its run change in separate events. Between them it is neither open nor over. */
export type AskState = "open" | "between" | "closed";

/** Requests with their own editor, receipt or comparison are only shown whole in the full chat. */
function isPlainApproval(block: Ask) {
  return (
    isApprovalAskBlock(block) &&
    !block.outgoingDraft &&
    !block.emailEnvelope &&
    !block.routineUpdate &&
    !block.receipt &&
    !block.instructionUpdate &&
    // Any other wording means approving does more than let this one action run.
    block.actions?.find((action) => action.id === "allow")?.label === "Allow once"
  );
}

const plain = (text: string) =>
  toUSVString(plainTextFromMarkdown(text, { maxSource: text.length }));

/** What an ask without a card says. A question without options is answered from the reply field. */
export function askText(block: Ask): string | undefined {
  if (isSecretAskBlock(block)) return;
  if (!isQuestionAskBlock(block)) return plain(block.text);
  return [block.text, block.detail].filter(Boolean).join("\n\n");
}

/** The card of a question with options or of an approval that can be answered in the panel. */
export function miniRequest(
  block: Ask,
  messageId: string,
  state: AskState,
): MiniRequest | undefined {
  const id = block.approvalEffectId ?? messageId;
  const settled = block.status === "answered" || block.expired || state !== "open";
  const inactive = state === "between" && !block.expired ? "" : t("No longer active");
  if (isQuestionAskBlock(block)) {
    // The importer is a screen of the full app, not an answer.
    const actions = block.actions?.filter((action) => action.id !== AGENT_IMPORT_ASK_ACTION_ID);
    if (!actions?.length) return;
    const chosen = block.selectedIds
      ? actions.filter((action) => block.selectedIds!.includes(action.id))
      : [resolveAskChoice(block.answer ?? "", actions)].filter((action) => !!action);
    const typed = chosen.length || block.answerMessageId ? undefined : block.answer;
    const answers = [...chosen.map((action) => action.label), block.otherAnswer ?? typed];
    return {
      id,
      title: plain(block.text),
      ...(block.detail && {
        detail: block.detailMarkdown ? plain(block.detail) : toUSVString(block.detail),
      }),
      ...(settled
        ? {
            outcome: {
              text:
                block.status === "answered"
                  ? toUSVString(answers.filter(Boolean).join(", "))
                  : inactive,
              accepted: block.status === "answered",
            },
          }
        : {
            options: actions.map(({ id, label }) => ({ id, label: toUSVString(label) })),
            ...(block.multiple && { multiple: true as const }),
          }),
    };
  }
  if (settled) {
    if (!isApprovalAskBlock(block)) return;
    const answered = block.status === "answered" && !block.expired;
    const accepted = answered && isApprovalAccepted(block, block.answer);
    return {
      id,
      title: toUSVString(settledApprovalTitle(block.text)),
      outcome: {
        text: !answered ? inactive : accepted ? t("Approved") : t("Denied"),
        accepted,
      },
    };
  }
  if (!isPlainApproval(block)) return;
  return {
    id,
    approval: true,
    title: plain(block.text),
    ...(block.detail && { detail: toUSVString(block.detail) }),
    ...(block.detailFormat !== "text" && { code: true as const }),
    options: [
      { id: "deny", label: t("Deny") },
      { id: "allow", label: t("Allow once") },
    ],
  };
}
